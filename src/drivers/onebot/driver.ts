import { randomUUID } from "node:crypto";
import { validateRequestPayload, validateResponsePayload, type QqBackendStatus, type QqRequestPayloads, type QqCapabilitySnapshot, type QqInboundMessageV1, type QqDriverNotice } from "../../contract";
import type { DriverEvents, QfcaEvent } from "../../core/event/bus";
import { UnsupportedDriverOperationError, type Driver, type DriverOperation, type DriverStatus } from "../../core/driver/types";
import type { CapabilityDescriptor } from "../../core/capability/types";
import { QqOneBotSession, TEXT_CAPABILITIES, type QqDriverSessionOptions } from "../../runtime/session";

export const ONEBOT_DRIVER_ID = "onebot";

export type OneBotEvent = QfcaEvent<{
  "message.received": QqInboundMessageV1;
  "account.status.changed": QqBackendStatus;
  "driver.capabilities.changed": QqCapabilitySnapshot;
  "driver.notice": QqDriverNotice;
}>;
type DriverOptions = Omit<QqDriverSessionOptions, "onInbound" | "onStatus" | "onCapabilities" | "onMediaCapabilities" | "onConnectionReset" | "onDriverNotice" | "onInboundMediaReclaimed">;

type Session = Pick<QqOneBotSession, "start" | "stop" | "quiesce" | "send">
  & Partial<Pick<QqOneBotSession, "getStatus" | "getCapabilities" | "mediaBeginUpload" | "mediaWrite" | "mediaRead" | "mediaRelease">>;
export type SessionFactory = (options: QqDriverSessionOptions) => Session;

const MEDIA_METHODS = ["mediaBeginUpload", "mediaWrite", "mediaRead", "mediaRelease"] as const;
type OneBotMethod = "send" | typeof MEDIA_METHODS[number];
type OneBotOperation = DriverOperation<Pick<QqRequestPayloads, OneBotMethod>>;
type LegacyOperation = { [K in OneBotMethod]: { method: K; payload: QqRequestPayloads[K] } }[OneBotMethod];

/** Legacy IPC intentionally bypasses new capability gates to preserve its response semantics. */
export function oneBotOperation(request: LegacyOperation): OneBotOperation {
  return { method: request.method, payload: request.payload, capabilityId: request.method === "send" ? "messaging" : "media" } as OneBotOperation;
}

function driverStatus(status: QqBackendStatus): DriverStatus<QqBackendStatus> | null {
  if (!validateResponsePayload("start", status)) return null;
  return { available: status.phase === "running", details: structuredClone(status) };
}

export function legacyStatus(status: DriverStatus): QqBackendStatus {
  // Only the OneBot adapter understands the opaque legacy snapshot.
  if (!validateResponsePayload("start", status.details)) throw new Error("Invalid OneBot status");
  return status.details as QqBackendStatus;
}

/** OneBot transport, connection epochs, queues and media remain owned by the session. */
export class OneBotDriver implements Driver {
  readonly id = ONEBOT_DRIVER_ID;
  private readonly session: Session;
  private status: QqBackendStatus = { phase: "waiting-backend" };
  private statusRevision = 0;
  private capabilities: QqCapabilitySnapshot = structuredClone(TEXT_CAPABILITIES);
  private readonly messagingAuthorized: boolean;
  private readonly mediaAuthorized: boolean;

  constructor(options: DriverOptions, private readonly events: DriverEvents<OneBotEvent>,
    factory: SessionFactory = (value) => new QqOneBotSession(value)) {
    this.messagingAuthorized = options.config.allowedPrivateUserIds.length > 0 || options.config.allowedGroupIds.length > 0;
    this.mediaAuthorized = this.messagingAuthorized && options.mediaTransfer === "chunked-v1";
    const source = { driverId: this.id, accountId: options.config.expectedSelfId };
    const publishCapabilities = (capabilities: QqCapabilitySnapshot, epoch?: number) => {
      if (events.acceptsEpoch(epoch)) this.capabilities = structuredClone(capabilities);
      void events.publish({ ...source, eventId: randomUUID(), event: "driver.capabilities.changed", timestamp: Date.now(),
        connectionEpoch: epoch, payload: capabilities }, "control");
    };
    this.session = factory({ ...options,
      ...(options.confirmMediaRelease ? { onInboundMediaReclaimed: (eventId: string) => events.releaseEvent(eventId) } : {}),
      onDriverNotice: (notice, connectionEpoch) => {
      try {
        void events.publish({ ...source, eventId: randomUUID(), event: "driver.notice", timestamp: Date.now(), connectionEpoch, payload: notice }, "best-effort").catch(() => undefined);
      } catch { /* The bus reports dispatch-failed; an optional notice must not interrupt the session. */ }
    }, onConnectionReset: () => { events.setEpoch(undefined); }, onInbound: async (message) => {
      const result = await events.publish({ ...source, accountId: message.selfId, eventId: message.eventId,
        event: "message.received", timestamp: message.timestampMs, connectionEpoch: message.connectionEpoch, payload: message }, "reliable");
      // Only an event actually handed to the host transfers ownership of inbound media.
      if (result !== "acked" && result !== "timeout" && result !== "released") throw new Error(`Inbound delivery: ${result}`);
    }, onStatus: (status) => {
      const epoch = status.phase === "running" ? status.connectionEpoch : undefined;
      if (events.setEpoch(epoch)) {
        this.status = structuredClone(status);
        this.statusRevision++;
      }
      void events.publish({ ...source, eventId: randomUUID(), event: "account.status.changed", timestamp: Date.now(),
        connectionEpoch: epoch, payload: status }, "control");
    }, onCapabilities: capabilities => publishCapabilities(capabilities), onMediaCapabilities: publishCapabilities });
  }

  async start(): Promise<DriverStatus<QqBackendStatus> | null> {
    const revision = this.statusRevision;
    const status = await this.session.start();
    // Cache only valid snapshots; a null result tells the manager to roll back.
    // A newer status event may also arrive before the startup snapshot resolves.
    const result = driverStatus(status);
    if (revision === this.statusRevision && result) {
      if (this.events.setEpoch(status.phase === "running" ? status.connectionEpoch : undefined)) this.status = structuredClone(status);
    }
    return result;
  }

  getStatus(): DriverStatus<QqBackendStatus> | null { return driverStatus(this.session.getStatus?.() ?? this.status); }

  getCapabilities(): CapabilityDescriptor[] {
    const media = MEDIA_METHODS.filter(method => this.session[method] !== undefined);
    const snapshot = this.session.getCapabilities?.() ?? this.capabilities;
    return [
      { id: "messaging", version: 1, driverId: this.id, supported: true, available: true, authorized: this.messagingAuthorized,
        operations: [{ name: "send", validateInput: input => validateRequestPayload("send", input) }] },
      { id: "media", version: 1, driverId: this.id, supported: media.length > 0, available: snapshot.backend.napcatStream, authorized: this.mediaAuthorized,
        operations: media.map(name => ({ name, validateInput: input => validateRequestPayload(name, input) })) },
    ];
  }

  quiesce(): void { this.session.quiesce(); }
  async stop(): Promise<void> {
    this.events.release();
    await this.session.stop();
    this.status = { phase: "waiting-backend" };
    this.capabilities = structuredClone(TEXT_CAPABILITIES);
  }

  invoke(operation: DriverOperation): unknown {
    const method = operation.method as OneBotMethod;
    if ((method === "send" ? operation.capabilityId !== "messaging" : operation.capabilityId !== "media" || !MEDIA_METHODS.includes(method))
      || !validateRequestPayload(method, operation.payload)) throw new UnsupportedDriverOperationError();
    const validated = operation as OneBotOperation;
    switch (validated.method) {
      case "send": return this.session.send(validated.payload);
      case "mediaBeginUpload": if (this.session.mediaBeginUpload) return this.session.mediaBeginUpload(validated.payload); break;
      case "mediaWrite": if (this.session.mediaWrite) return this.session.mediaWrite(validated.payload); break;
      case "mediaRead": if (this.session.mediaRead) return this.session.mediaRead(validated.payload); break;
      case "mediaRelease": if (this.session.mediaRelease) return this.session.mediaRelease(validated.payload); break;
    }
    throw new UnsupportedDriverOperationError();
  }
}
