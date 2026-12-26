import { createHash } from "node:crypto";
import { QQ_RUNTIME_TIMEOUTS, validateDriverBinding, validateInboundMessage, validateSendRequest,
  type QqDriverStatus, type QqInboundMessageV1, type QqPartResult, type QqSendRequestV1, type QqSendResultV1 } from "../../contract";
import type { CapabilityDescriptor } from "../../core/capability/types";
import { DriverUnauthorizedError, DriverUnavailableError, UnsupportedDriverOperationError, type Driver, type DriverOperation } from "../../core/driver/types";
import type { DriverEvents, QfcaEvent } from "../../core/event/bus";
import type { NativeBackend, NativeMessageEvent, NativeSendReceipt, NativeSendRequest } from "./backend";

export type NativeEvent = QfcaEvent<{ "message.received": QqInboundMessageV1 }>;
interface Options {
  expectedAccountId: string;
  allowedPrivateUserIds: readonly string[];
  runtimeEpoch: number;
  configRevision: number;
}

type PrivateText = QqSendRequestV1 & { conversation: { type: "private"; peerId: string }; parts: [{ kind: "text"; text: string }] };
function privateText(input: unknown): input is PrivateText {
  return validateSendRequest(input) && input.conversation.type === "private" && !input.replyContext
    && input.parts.length === 1 && input.parts[0].kind === "text" && input.parts[0].text.length > 0;
}

interface PendingSend {
  submissionId?: string;
  earlyReceipts: Map<string, NativeSendReceipt>;
  finish(part: QqPartResult): void;
}

const validId = (id: string) => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id);

export class NativeDriver implements Driver {
  readonly id = "native";
  private readonly peers: ReadonlySet<string>;
  private generation = 0;
  private sessionEpoch?: number;
  private available = false;
  private readonly unsubscribe: (() => void)[] = [];
  private readonly operations = new Set<string>();
  private readonly submissions = new Map<string, string>();
  private readonly pending = new Map<string, PendingSend>();

  constructor(private readonly backend: NativeBackend, private readonly options: Options, private readonly events: DriverEvents<NativeEvent>) {
    if (events.driverId !== this.id || events.accountId !== options.expectedAccountId
      || !validateDriverBinding({ driverId: this.id, accountId: options.expectedAccountId })) throw new Error("Invalid Native binding");
    if (![options.configRevision, options.runtimeEpoch].every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error("Invalid Native configuration");
    this.options = { ...options };
    this.peers = new Set(options.allowedPrivateUserIds);
  }

  async start() {
    const epoch = ++this.generation;
    this.sessionEpoch = epoch;
    // The manager queues stop behind start. Roll back even if the backend needs stop to settle start.
    let interrupt!: () => void;
    const interrupted = new Promise<void>(resolve => { interrupt = resolve; });
    const timer = setTimeout(interrupt, QQ_RUNTIME_TIMEOUTS.controlMs);
    try {
      this.unsubscribe.push(this.backend.onDisconnect(() => {
        if (this.sessionEpoch !== epoch) return;
        this.disconnect();
        interrupt();
      }));
      this.unsubscribe.push(this.backend.onMessage(async message => {
        if (this.available && this.sessionEpoch === epoch) await this.receive(message, epoch);
      }));
      this.unsubscribe.push(this.backend.onSendReceipt(receipt => {
        if (this.sessionEpoch === epoch) this.receipt(receipt);
      }));
      if (this.sessionEpoch !== epoch) throw new DriverUnavailableError();
      const identity = await Promise.race([interrupted, this.backend.start()]);
      if (!identity) throw new DriverUnavailableError();
      if (identity.accountId !== this.options.expectedAccountId) throw new DriverUnauthorizedError("Native account mismatch");
      if (this.sessionEpoch !== epoch || !this.events.setEpoch(epoch)) throw new DriverUnavailableError();
      this.available = true;
      return this.getStatus();
    } catch (error) {
      await this.stop();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  getStatus() {
    const details: QqDriverStatus = { driverId: this.id, accountId: this.options.expectedAccountId, available: this.available,
      ...(this.available ? { connectionEpoch: this.sessionEpoch } : {}) };
    return { available: this.available, details };
  }

  getCapabilities(): CapabilityDescriptor[] {
    return [{ id: "messaging", version: 1, driverId: this.id, supported: true, available: this.available, authorized: this.peers.size > 0,
      operations: [{ name: "send", validateInput: privateText }] }];
  }

  quiesce(): void { this.available = false; }

  private disconnect(): void {
    this.available = false;
    this.sessionEpoch = undefined;
    for (const send of this.pending.values()) send.finish({ partIndex: 0, outcome: "unknown", errorCode: "disconnected" });
    this.submissions.clear();
    this.events.release();
  }

  async stop(): Promise<void> {
    this.disconnect();
    for (const remove of this.unsubscribe.splice(0)) remove();
    await this.backend.stop();
  }

  private async receive(message: NativeMessageEvent, epoch: number): Promise<void> {
    const { accountId, peerId, messageId, timestampMs, text } = message;
    if (accountId !== this.options.expectedAccountId || peerId === accountId || !this.peers.has(peerId) || !validId(messageId)) return;
    const eventId = createHash("sha256").update(JSON.stringify([this.id, accountId, peerId, messageId])).digest("hex");
    const payload: QqInboundMessageV1 = { eventId, backendMessageId: messageId, selfId: accountId, connectionEpoch: epoch,
      configRevision: this.options.configRevision, conversation: { type: "private", peerId }, senderId: peerId, timestampMs, text };
    if (!validateInboundMessage(payload)) return;
    const result = await this.events.publish({ eventId, accountId, driverId: this.id, event: "message.received", timestamp: timestampMs,
      connectionEpoch: epoch, payload }, "reliable");
    if (result !== "acked" && result !== "duplicate" && result !== "released") throw new Error(`Native inbound delivery: ${result}`);
  }

  invoke({ capabilityId, method, payload }: DriverOperation): Promise<QqSendResultV1> {
    if (capabilityId !== "messaging" || method !== "send" || !privateText(payload)) throw new UnsupportedDriverOperationError();
    if (!this.available || payload.runtimeEpoch !== this.options.runtimeEpoch || payload.connectionEpoch !== this.sessionEpoch) throw new DriverUnavailableError();
    if (payload.selfId !== this.options.expectedAccountId || !this.peers.has(payload.conversation.peerId)) throw new DriverUnauthorizedError();
    const { operationId, connectionEpoch } = payload;
    // Keep replay guards even after an unknown outcome. Fail closed when the runtime budget is exhausted.
    if (this.operations.has(operationId) || this.operations.size >= 10_000 || this.pending.size >= 64) {
      return Promise.resolve({ operationId, outcome: "failed", parts: [{ partIndex: 0, outcome: "failed", errorCode: "rejected" }] });
    }
    this.operations.add(operationId);
    return this.send({ operationId, connectionEpoch, peerId: payload.conversation.peerId, text: payload.parts[0].text });
  }

  private send(request: NativeSendRequest): Promise<QqSendResultV1> {
    const { operationId } = request;
    return new Promise(resolve => {
      const pending: PendingSend = { earlyReceipts: new Map(), finish: part => {
        if (!this.pending.delete(operationId)) return;
        pending.earlyReceipts.clear();
        clearTimeout(timer);
        resolve({ operationId, outcome: part.outcome, parts: [part] });
      } };
      const timer = setTimeout(() => pending.finish({ partIndex: 0, outcome: "unknown", errorCode: "timeout" }), QQ_RUNTIME_TIMEOUTS.sendBudgetMs);
      this.pending.set(operationId, pending);
      // Register before calling the backend; both callbacks and synchronous exceptions are possible here.
      const submit = async () => {
        const { submissionId } = await this.backend.sendPrivateText(request);
        if (this.sessionEpoch !== request.connectionEpoch) return;
        const prior = this.submissions.get(submissionId);
        if (!validId(submissionId) || prior !== undefined) {
          const ambiguous = { partIndex: 0, outcome: "unknown", errorCode: "internal" } as const;
          if (prior !== undefined) this.pending.get(prior)?.finish(ambiguous);
          pending.finish(ambiguous);
          return;
        }
        this.submissions.set(submissionId, operationId);
        pending.submissionId = submissionId;
        const early = pending.earlyReceipts.get(submissionId);
        pending.earlyReceipts.clear();
        if (early) this.receipt(early);
      };
      void submit().catch(() => pending.finish({ partIndex: 0, outcome: "unknown", errorCode: "internal" }));
    });
  }

  private receipt(receipt: NativeSendReceipt): void {
    const send = this.pending.get(receipt.operationId);
    if (!send || !validId(receipt.submissionId)) return;
    if (send.submissionId === undefined) {
      // Keep the first terminal receipt per candidate ID until acceptance identifies the matching one.
      if (send.earlyReceipts.has(receipt.submissionId)) return;
      if (send.earlyReceipts.size >= 64) send.finish({ partIndex: 0, outcome: "unknown", errorCode: "internal" });
      else send.earlyReceipts.set(receipt.submissionId, { ...receipt });
      return;
    }
    if (receipt.submissionId !== send.submissionId) return;
    if (receipt.success === false) send.finish({ partIndex: 0, outcome: "failed", errorCode: "rejected" });
    else if (receipt.success === true && validId(receipt.messageId)) send.finish({ partIndex: 0, outcome: "sent", messageId: receipt.messageId });
    else send.finish({ partIndex: 0, outcome: "unknown", errorCode: "internal" });
  }
}
