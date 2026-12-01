import {
  QQ_API_SUPPORT, validateEnvelope, validateResponsePayload,
  type QqRequest, type QqResponse, type QqEvent, type QqRuntimeErrorCode,
} from "../contract";
import { TEXT_CAPABILITIES } from "./session";
import { DriverManager } from "../core/driver/manager";
import { UnsupportedDriverOperationError } from "../core/driver/types";
import { OneBotDriver, ONEBOT_DRIVER_ID, legacyStatus, oneBotOperation, type SessionFactory, type OneBotEvent } from "../drivers/onebot/driver";
import { EventBus, eventDiagnostics, type DriverEvents } from "../core/event/bus";

// package metadata is copied into the signed payload. A rehearsal version is
// explicit and never silently derived by stripping the development suffix.
export const MODULE_VERSION: string = (require("../../package.json") as { version: string }).version;
export type { SessionFactory } from "../drivers/onebot/driver";

/** A private local endpoint, not an arbitrary OneBot-action or plugin port. */
export class QqProtocolEndpoint {
  private identity: Pick<QqRequest, "apiVersion" | "instanceId" | "runtimeEpoch"> | null = null;
  private readonly drivers = new DriverManager();
  private started = false;
  private closed = false;
  private requests = new Set<string>();
  private inFlightRequests = new Set<string>();
  private pending = 0;
  private pendingControl = 0;
  private lifecycle: Promise<unknown> = Promise.resolve();
  private readonly bus = new EventBus<OneBotEvent>(event => this.dispatch(event));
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
      if (request.method !== "hello") return false;
      this.identity = { apiVersion: request.apiVersion, instanceId: request.instanceId, runtimeEpoch: request.runtimeEpoch };
    }
    if (request.instanceId !== this.identity.instanceId || request.runtimeEpoch !== this.identity.runtimeEpoch) return false;
    if (this.requests.has(request.requestId) || this.inFlightRequests.has(request.requestId)) return false;
    const transferChunk = ["mediaWrite", "mediaRead", "mediaRelease"].includes(request.method);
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
    const control = ["quiesce", "stop", "ackInbound"].includes(request.method);
    if (control ? this.pendingControl >= 16 : this.pending >= 64) {
      this.respond(request, "busy"); return true;
    }
    this.inFlightRequests.add(request.requestId);
    if (control) this.pendingControl++; else this.pending++;
    try {
      const execute = async () => {
        if (this.closed) return;
        let payload: unknown;
        switch (request.method) {
          case "hello": payload = { moduleId: "qfca", moduleVersion: MODULE_VERSION, apiSupport: { ...QQ_API_SUPPORT } }; break;
          case "initialize": {
            if (this.drivers.getDriver(ONEBOT_DRIVER_ID)) { this.respond(request, "invalid-request"); return; }
            const events = this.bus.register(ONEBOT_DRIVER_ID, request.payload.config.expectedSelfId);
            this.oneBotEvents = events;
            try {
              this.drivers.register(new OneBotDriver({
                config: request.payload.config, accessToken: request.payload.credentials.accessToken,
                runtimeEpoch: request.runtimeEpoch, mediaTransfer: request.payload.mediaTransfer,
                onDiagnostic: reason => eventDiagnostics.publish({ driverId: ONEBOT_DRIVER_ID, reason }),
                onEventDiagnostic: reason => eventDiagnostics.publish({ driverId: ONEBOT_DRIVER_ID, reason }),
              }, events, this.factory));
            } catch {
              events.close(); this.oneBotEvents = undefined;
              this.respond(request, "invalid-request"); return;
            }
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
        if (!validateResponsePayload(request.method, payload, request.payload)) throw new Error("Invalid module response");
        if (!this.closed) this.output({ ...this.identity!, kind: "response", responseTo: request.requestId, ok: true, payload });
      };
      if (["initialize", "start", "quiesce", "stop"].includes(request.method)) {
        const next = this.lifecycle.then(execute);
        this.lifecycle = next.catch(() => undefined);
        await next;
      } else await execute();
    } catch { if (!this.closed) this.respond(request, "internal"); }
    finally {
      if (control) this.pendingControl--; else this.pending--;
      this.inFlightRequests.delete(request.requestId);
    }
    return true;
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
  private dispatch(event: OneBotEvent): "handled" | "await-ack" {
    switch (event.event) {
      case "message.received": this.event("inbound", event.payload); return "await-ack";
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
