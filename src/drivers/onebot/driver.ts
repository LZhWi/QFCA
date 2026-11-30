import { validateRequestPayload, validateResponsePayload, type QqBackendStatus, type QqRequestPayloads, type QqCapabilitySnapshot } from "../../contract";
import { UnsupportedDriverOperationError, type Driver, type DriverOperation, type DriverStatus } from "../../core/driver/types";
import type { CapabilityDescriptor } from "../../core/capability/types";
import { QqOneBotSession, TEXT_CAPABILITIES, type QqSessionOptions } from "../../runtime/session";

export const ONEBOT_DRIVER_ID = "onebot";

type Session = Pick<QqOneBotSession, "start" | "stop" | "quiesce" | "send">
  & Partial<Pick<QqOneBotSession, "getStatus" | "getCapabilities" | "mediaBeginUpload" | "mediaWrite" | "mediaRead" | "mediaRelease">>;
export type SessionFactory = (options: QqSessionOptions) => Session;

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

  constructor(options: QqSessionOptions, factory: SessionFactory = (value) => new QqOneBotSession(value)) {
    this.messagingAuthorized = options.config.allowedPrivateUserIds.length > 0 || options.config.allowedGroupIds.length > 0;
    this.mediaAuthorized = this.messagingAuthorized && options.mediaTransfer === "chunked-v1";
    this.session = factory({ ...options, onStatus: (status) => {
      this.status = structuredClone(status);
      this.statusRevision++;
      options.onStatus?.(status);
    }, onCapabilities: (capabilities) => {
      this.capabilities = structuredClone(capabilities);
      options.onCapabilities?.(capabilities);
    } });
  }

  async start(): Promise<DriverStatus<QqBackendStatus> | null> {
    const revision = this.statusRevision;
    const status = await this.session.start();
    // Cache only valid snapshots; a null result tells the manager to roll back.
    // A newer status event may also arrive before the startup snapshot resolves.
    const result = driverStatus(status);
    if (revision === this.statusRevision && result) this.status = structuredClone(status);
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
