import {
  QQ_RUNTIME_API_SUPPORT, validateEnvelope, validateResponsePayload, negotiateQqApi, isQqOperation,
  type QqRequest, type QqResponse, type QqEvent, type QqRuntimeErrorCode, type QqDriverBinding, type QqDriverDelivery,
} from "../contract";
import { TEXT_CAPABILITIES } from "./session";
import { OperationRouter } from "../core/capability/router";
import { DriverManager } from "../core/driver/manager";
import { UnsupportedDriverOperationError } from "../core/driver/types";
import { OneBotDriver, ONEBOT_DRIVER_ID, legacyStatus, oneBotOperation, type SessionFactory, type OneBotEvent } from "../drivers/onebot/driver";
import { EventBus, eventDiagnostics, type DriverEvents } from "../core/event/bus";
import { MEDIA_LIMITS } from "./media-spool";

// package metadata is copied into the signed payload. A rehearsal version is
// explicit and never silently derived by stripping the development suffix.
export const MODULE_VERSION: string = (require("../../package.json") as { version: string }).version;
export type { SessionFactory } from "../drivers/onebot/driver";

/** A private local endpoint, not an arbitrary OneBot-action or plugin port. */
export class QqProtocolEndpoint {
  private identity: Pick<QqRequest, "apiVersion" | "instanceId" | "runtimeEpoch"> | null = null;
  private readonly drivers = new DriverManager();
  private readonly router = new OperationRouter(this.drivers);
  private legacyLocked = false;
  private binding?: QqDriverBinding;
  private started = false;
  private closed = false;
  private requests = new Set<string>();
  private inFlightRequests = new Set<string>();
  private pending = 0;
  private pendingControl = 0;
  private pendingDeliveryAcks = 0;
  private pendingReleases = 0;
  private lifecycle: Promise<unknown> = Promise.resolve();
  private readonly bus = new EventBus<OneBotEvent>((event, deliveryId) => this.dispatch(event, deliveryId));
  private oneBotEvents?: DriverEvents<OneBotEvent>;

  constructor(
    private readonly output: (message: QqResponse | QqEvent) => void,
    private readonly factory?: SessionFactory,
  ) {}

  /** False means malformed, wrong instance or replay; never dispatch it. */
  async receive(value: unknown): Promise<boolean> {
    if (this.closed || !validateEnvelope(value) || value.kind !== "request") return false;
    const request = value;
    if (!this.identity) {
      if (request.method !== "hello" || Object.hasOwn(request.payload, "hostApiSupport")) return false;
      this.identity = { apiVersion: request.apiVersion, instanceId: request.instanceId, runtimeEpoch: request.runtimeEpoch };
    }
    if (request.instanceId !== this.identity.instanceId || request.runtimeEpoch !== this.identity.runtimeEpoch) return false;
    if (this.requests.has(request.requestId) || this.inFlightRequests.has(request.requestId)) return false;
    if (request.apiVersion.minor !== this.identity.apiVersion.minor) return false;
    const explicitHello = request.method === "hello" && Object.hasOwn(request.payload, "hostApiSupport");
    if (explicitHello && this.legacyLocked) return false;
    if (request.method !== "hello") this.legacyLocked = true;
    const transferChunk = ["mediaWrite", "mediaRead", "mediaRelease"].includes(request.method === "invoke" ? request.payload.operation : request.method);
    // Every terminal response consumes its replay tombstone, including busy.
    // Exhaustion is a visible process failure, never a silent permanently
    // unresponsive "running" module. The entry exits after close, and the
    // host must make an explicit new-instance decision; no replay is made.
    if (!transferChunk && this.requests.size >= 10000) {
      this.respond(request, "busy");
      await this.close();
      return true;
    }
    if (!transferChunk) this.requests.add(request.requestId);
    // Work saturation must not prevent shutdown or inbound pressure relief.
    // Reserve a separate bounded lane; lifecycle ordering remains unchanged.
    const deliveryAck = request.method === "ackDelivery";
    const release = request.apiVersion.minor === 1 && request.method === "mediaRelease";
    const control = ["quiesce", "stop", "ackInbound"].includes(request.method);
    if (deliveryAck ? this.pendingDeliveryAcks >= 80 : release ? this.pendingReleases >= MEDIA_LIMITS.handles
      : control ? this.pendingControl >= 16 : this.pending >= 64) {
      this.respond(request, "busy"); return true;
    }
    this.inFlightRequests.add(request.requestId);
    if (deliveryAck) this.pendingDeliveryAcks++; else if (release) this.pendingReleases++; else if (control) this.pendingControl++; else this.pending++;
    try {
      // A delivery ACK has no asynchronous work. Finish and release its own
      // admission slot in this callback, even if lifecycle work is pending.
      if (request.method === "ackDelivery") {
        if (!this.binding) this.respond(request, "not-initialized");
        else {
          this.oneBotEvents?.ackDelivery(request.payload.deliveryId);
          this.respondSuccess(request, {});
        }
        return true;
      }
      const execute = async () => {
        if (this.closed) return;
        let payload: unknown;
        switch (request.method) {
          case "hello": {
            const base = { moduleId: "qfca", moduleVersion: MODULE_VERSION, apiSupport: { ...QQ_RUNTIME_API_SUPPORT } };
            if (explicitHello) {
              const agreement = negotiateQqApi(request.payload.hostApiSupport, QQ_RUNTIME_API_SUPPORT);
              if (!agreement.ok || agreement.version.minor !== 1) { this.respond(request, "incompatible"); await this.close(); return; }
              payload = { ...base, negotiatedVersion: agreement.version };
              // Lock before publishing the response; subsequent synchronous IPC may use 1.1.
              this.identity = { ...this.identity!, apiVersion: agreement.version };
            } else payload = base;
            break;
          }
          case "initialize": {
            if (this.drivers.getDriver(ONEBOT_DRIVER_ID)) { this.respond(request, "invalid-request"); return; }
            const binding = { driverId: ONEBOT_DRIVER_ID, accountId: request.payload.config.expectedSelfId };
            if (request.apiVersion.minor === 1 && (request.payload.driverBindings?.length !== 1
              || request.payload.driverBindings[0].driverId !== binding.driverId || request.payload.driverBindings[0].accountId !== binding.accountId)) {
              this.respond(request, "account-mismatch"); return;
            }
            const events = this.bus.register(binding.driverId, binding.accountId);
            this.oneBotEvents = events;
            try {
              this.drivers.register(new OneBotDriver({
                config: request.payload.config, accessToken: request.payload.credentials.accessToken,
                runtimeEpoch: request.runtimeEpoch, mediaTransfer: request.payload.mediaTransfer,
                confirmMediaRelease: request.apiVersion.minor === 1,
                onDiagnostic: reason => eventDiagnostics.publish({ driverId: ONEBOT_DRIVER_ID, reason }),
                onEventDiagnostic: reason => eventDiagnostics.publish({ driverId: ONEBOT_DRIVER_ID, reason }),
              }, events, this.factory));
            } catch {
              events.close(); this.oneBotEvents = undefined;
              this.respond(request, "invalid-request"); return;
            }
            this.binding = binding;
            payload = { capabilities: structuredClone(TEXT_CAPABILITIES) };
            break;
          }
          case "start": {
            if (!this.drivers.getDriver(ONEBOT_DRIVER_ID)) { this.respond(request, "not-initialized"); return; }
            payload = legacyStatus(await this.drivers.startDriver(ONEBOT_DRIVER_ID));
            this.started = true;
            break;
          }
          case "send":
          case "mediaBeginUpload": case "mediaWrite": case "mediaRead": case "mediaRelease": {
            if (!this.started) { this.respond(request, "not-running"); return; }
            try { payload = await this.drivers.invoke(ONEBOT_DRIVER_ID, oneBotOperation(request)); }
            catch (error) {
              if (!(error instanceof UnsupportedDriverOperationError)) throw error;
              this.respond(request, "invalid-request"); return;
            }
            break;
          }
          case "listDrivers": {
            if (!this.binding) { this.respond(request, "not-initialized"); return; }
            payload = { drivers: [{ ...this.binding }] }; break;
          }
          case "getCapabilities": case "getDriverStatus": case "invoke": {
            const binding = this.binding;
            if (!binding) { this.respond(request, "not-initialized"); return; }
            if (request.payload.driverId !== binding.driverId || request.payload.accountId !== binding.accountId) {
              this.respond(request, "account-mismatch"); return;
            }
            if (request.method === "getCapabilities") {
              payload = { ...binding, capabilities: this.drivers.capabilities.list(undefined, binding.driverId)
                .filter(cap => cap.version === 1 && (cap.id === "messaging" || cap.id === "media"))
                .map(cap => ({ id: cap.id, version: cap.version, supported: cap.supported, available: cap.available,
                  authorized: cap.authorized, operations: cap.operations.filter(op => isQqOperation(cap.id, cap.version, op.name)).map(op => ({ name: op.name })) })) };
            } else {
              const status = this.drivers.getStatus(binding.driverId);
              const legacy = status ? legacyStatus(status) : undefined;
              const connectionEpoch = status?.available && legacy?.phase === "running" && legacy.selfId === binding.accountId ? legacy.connectionEpoch : undefined;
              if (request.method === "getDriverStatus") payload = { ...binding, available: connectionEpoch !== undefined,
                ...(connectionEpoch === undefined ? {} : { connectionEpoch }) };
              else if (connectionEpoch === undefined || connectionEpoch !== request.payload.input.connectionEpoch) {
                payload = { ok: false, error: { code: "unavailable" } };
              } else if (request.payload.operation === "send" && request.payload.input.runtimeEpoch !== request.runtimeEpoch) {
                payload = { ok: false, error: { code: "invalid-input" } };
              } else if (request.payload.operation === "send" && request.payload.input.conversation.type === "private"
                && request.payload.input.replyContext) {
                // OneBot only composes reply/mention segments for groups.
                payload = { ok: false, error: { code: "unsupported" } };
              } else payload = await this.router.invoke(request.payload);
            }
            break;
          }
          case "quiesce": {
            if (!this.drivers.getDriver(ONEBOT_DRIVER_ID)) { this.respond(request, "not-initialized"); return; }
            await this.drivers.quiesceDriver(ONEBOT_DRIVER_ID); payload = {}; break;
          }
          case "stop": {
            this.started = false;
            if (this.drivers.getDriver(ONEBOT_DRIVER_ID)) await this.drivers.stopDriver(ONEBOT_DRIVER_ID);
            payload = {}; break;
          }
          case "ackInbound": {
            // ACK releases transport pressure only, not a full agent turn.
            // No ACK outcome triggers automatic replay or QQ backend action.
            if (!this.drivers.getDriver(ONEBOT_DRIVER_ID)) { this.respond(request, "not-initialized"); return; }
            this.oneBotEvents?.ack(request.payload.eventId);
            payload = {}; break;
          }
          case "ping": payload = {}; break;
        }
        this.respondSuccess(request, payload);
      };
      if (["initialize", "start", "quiesce", "stop"].includes(request.method)) {
        const next = this.lifecycle.then(execute);
        this.lifecycle = next.catch(() => undefined);
        await next;
      } else await execute();
    } catch { if (!this.closed) this.respond(request, "internal"); }
    finally {
      if (deliveryAck) this.pendingDeliveryAcks--; else if (release) this.pendingReleases--; else if (control) this.pendingControl--; else this.pending--;
      this.inFlightRequests.delete(request.requestId);
    }
    return true;
  }
  private respondSuccess(request: QqRequest, payload: unknown): void {
    if (!validateResponsePayload(request.method, payload, request.payload, request.apiVersion.minor)) throw new Error("Invalid module response");
    if (!this.closed) this.output({ apiVersion: request.apiVersion, instanceId: request.instanceId, runtimeEpoch: request.runtimeEpoch, kind: "response", responseTo: request.requestId, ok: true, payload });
  }
  private respond(request: QqRequest, code: QqRuntimeErrorCode): void {
    this.output({ apiVersion: request.apiVersion, instanceId: request.instanceId, runtimeEpoch: request.runtimeEpoch,
      kind: "response", responseTo: request.requestId, ok: false, error: { code } });
  }
  private event<K extends QqEvent["event"]>(event: K, payload: Extract<QqEvent, { event: K }>["payload"]): void {
    if (this.closed || !this.identity) return;
    const envelope = { ...this.identity, kind: "event", event, payload };
    if (!validateEnvelope(envelope)) throw new Error("Invalid module event");
    this.output(envelope as QqEvent);
  }
  private dispatch(event: OneBotEvent, deliveryId: string): "handled" | "await-ack" {
    if (event.event === "message.received" || event.event === "driver.notice") {
      if (this.identity?.apiVersion.minor === 1) {
        if (event.connectionEpoch === undefined) throw new Error("Missing delivery epoch");
        this.event("driver-event", { ...event, deliveryId, connectionEpoch: event.connectionEpoch } as QqDriverDelivery);
        return "await-ack";
      }
      if (event.event === "driver.notice") return "handled";
      this.event("inbound", event.payload); return "await-ack";
    }
    switch (event.event) {
      case "account.status.changed": this.event("status", event.payload); return "handled";
      case "driver.capabilities.changed": this.event("capability-changed", event.payload); return "handled";
    }
  }
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.oneBotEvents?.close();
    await this.lifecycle;
    if (this.drivers.getDriver(ONEBOT_DRIVER_ID)) await this.drivers.disposeDriver(ONEBOT_DRIVER_ID);
  }
  get isClosed(): boolean { return this.closed; }
}
