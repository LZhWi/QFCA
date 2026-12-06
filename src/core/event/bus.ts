import { randomUUID } from "node:crypto";

export type QfcaEvent<P extends object = Record<string, unknown>> = {
  [K in keyof P & string]: {
    eventId: string; driverId: string; accountId: string; event: K;
    timestamp: number; connectionEpoch?: number; payload: P[K];
  }
}[keyof P & string];

type Policy = "reliable" | "best-effort" | "control";
type Settlement = "acked" | "timeout" | "released" | "dispatch-failed";
type Refusal = "duplicate" | "backpressure" | "dropped" | "stale" | "closed" | "wrong-source" | "invalid";
type Dispatcher<E> = (event: E, deliveryId: string) => "handled" | "await-ack";

export interface EventDiagnostic {
  reason: string;
  driverId: string;
  accountId?: string;
  eventId?: string;
  connectionEpoch?: number;
  policy?: Policy;
}
type DiagnosticSubscriber = (diagnostic: Readonly<EventDiagnostic>, name: "qfca.events") => void | Promise<void>;
const diagnosticSubscribers = new Set<DiagnosticSubscriber>();

/** Invoke subscribers directly: diagnostics_channel would rethrow subscriber errors on nextTick. */
export const eventDiagnostics = {
  subscribe(subscriber: DiagnosticSubscriber): void { diagnosticSubscribers.add(subscriber); },
  unsubscribe(subscriber: DiagnosticSubscriber): boolean { return diagnosticSubscribers.delete(subscriber); },
  publish(diagnostic: EventDiagnostic): void {
    for (const subscriber of [...diagnosticSubscribers]) {
      try {
        const result = subscriber(diagnostic, "qfca.events");
        if (result !== undefined) void Promise.resolve(result).catch(() => undefined);
      } catch { /* A failed observer must not interfere with delivery or other observers. */ }
    }
  },
};

// Control notifications settle synchronously and never wait behind business ACKs.
const quota = { reliable: 64, "best-effort": 16, control: 4 } as const;
const boundedId = (id: string) => typeof id === "string" && id.length > 0 && id.length <= 128;

/** A fixed number of independent driver windows bounds the entire bus, including dedup history. */
export class EventBus<E extends QfcaEvent = QfcaEvent> {
  private readonly sources = new Map<string, DriverEvents<E>>();
  constructor(private readonly dispatch: Dispatcher<E>) {}

  register(driverId: string, accountId: string): DriverEvents<E> {
    if (!boundedId(driverId) || !boundedId(accountId)) throw new Error("Invalid event source");
    if (this.sources.has(driverId) || this.sources.size >= 8) throw new Error("Event source unavailable");
    const source = new DriverEvents(driverId, accountId, this.dispatch, () => this.sources.delete(driverId));
    this.sources.set(driverId, source);
    return source;
  }
}

export class DriverEvents<E extends QfcaEvent> {
  private readonly pending = new Map<string, (result: Settlement) => void>();
  private readonly deliveries = new Map<string, (result: Settlement) => void>();
  private readonly count = { reliable: 0, "best-effort": 0, control: 0 };
  private readonly seen = new Map<string, number>();
  private epoch?: number;
  private latestEpoch = -1;
  private closed = false;
  private draining?: Promise<void>;
  private drained?: () => void;
  private releasing = false;

  constructor(readonly driverId: string, readonly accountId: string, private readonly dispatch: Dispatcher<E>,
    private readonly unregister: () => void) {}

  /** Only the connection owner advances the epoch. Disconnect invalidates it even before reconnect. */
  setEpoch(epoch: number | undefined): boolean {
    if (this.closed || this.draining || this.releasing) return false;
    if (epoch !== undefined) {
      if (!Number.isSafeInteger(epoch) || epoch < 0 || (epoch !== this.epoch && epoch <= this.latestEpoch)) return false;
      this.latestEpoch = epoch;
    }
    this.epoch = epoch;
    return true;
  }

  acceptsEpoch(epoch?: number): boolean {
    return !this.closed && !this.draining && !this.releasing && (epoch === undefined || epoch === this.epoch);
  }

  publish(event: E, policy: Policy): Promise<Settlement | Refusal> {
    const { eventId, driverId, accountId, connectionEpoch } = event;
    const report = (reason: Settlement | Refusal) =>
      eventDiagnostics.publish({ reason, policy, driverId, accountId, eventId, connectionEpoch });
    const refuse = (reason: Refusal) => { report(reason); return Promise.resolve(reason); };
    if (this.closed || this.draining || this.releasing) return refuse("closed");
    if (driverId !== this.driverId || accountId !== this.accountId) return refuse("wrong-source");
    if (!boundedId(eventId) || !boundedId(event.event) || !Number.isSafeInteger(event.timestamp) || event.timestamp < 0) return refuse("invalid");
    if (connectionEpoch !== undefined && connectionEpoch !== this.epoch) return refuse("stale");
    const now = Date.now();
    if (this.pending.has(eventId) || (this.seen.get(eventId) ?? 0) > now) return refuse("duplicate");
    if (this.count[policy] >= quota[policy]) return refuse(policy === "reliable" ? "backpressure" : "dropped");

    const deliveryId = randomUUID();
    let settle!: (result: Settlement) => void;
    const completion = new Promise<Settlement>(resolve => { settle = resolve; });
    let settlement: Settlement | undefined;
    let timer: NodeJS.Timeout | undefined;
    let remembered = false;
    const remember = () => {
      if (remembered) return;
      remembered = true;
      this.seen.delete(eventId);
      if (this.seen.size >= 4096) this.seen.delete(this.seen.keys().next().value!);
      this.seen.set(eventId, now + 10 * 60_000);
    };
    const finish = (result: Settlement) => {
      clearTimeout(timer);
      settlement = result;
      // A synchronous ACK confirms delivery even if dispatch subsequently throws.
      if (result === "acked") remember();
      this.pending.delete(eventId);
      this.deliveries.delete(deliveryId);
      this.count[policy]--;
      settle(result);
      if (!this.pending.size) this.drained?.();
      if (result !== "acked") report(result);
    };
    this.pending.set(eventId, finish);
    this.deliveries.set(deliveryId, finish);
    this.count[policy]++;
    try {
      const disposition = this.dispatch(event, deliveryId);
      // A synchronous dispatcher can ACK, stop or close the source before returning.
      if (this.pending.get(eventId) === finish) {
        if (policy === "control" && disposition !== "handled") throw new Error("Control event cannot await ACK");
        // Only dispatched events consume history; pending already prevents reentrant duplicates.
        remember();
        if (disposition === "handled") finish("acked");
        else timer = setTimeout(() => finish("timeout"), 30_000).unref();
      }
    } catch (error) {
      if (this.pending.get(eventId) === finish) finish("dispatch-failed");
      else report("dispatch-failed");
      // A host that already ACKed owns the delivered event, even if output then throws.
      if (settlement === "acked") return completion;
      throw error;
    }
    return completion;
  }

  ack(eventId: string): void {
    // Release owns settlement for the entire source, including synchronous diagnostic reentry.
    if (!this.releasing && !this.closed) this.pending.get(eventId)?.("acked");
  }

  /** The delivery token is scoped to this pending window; a later publication never reuses it. */
  ackDelivery(deliveryId: string): void {
    if (!this.releasing && !this.closed) this.deliveries.get(deliveryId)?.("acked");
  }

  /** The driver may release its own specific delivery after confirmed resource revocation. */
  releaseEvent(eventId: string): void {
    if (!this.releasing && !this.closed) this.pending.get(eventId)?.("released");
  }

  /** Seal admission and share one wait for all previously dispatched ACKs or timeouts. */
  drain(): Promise<void> {
    this.draining ??= new Promise<void>(resolve => {
      if (this.pending.size) this.drained = resolve;
      else resolve();
    });
    return this.draining;
  }

  /** Stop releases delivered work without waiting for the host. Keep the epoch high-water mark. */
  release(): void {
    if (this.releasing) return;
    this.releasing = true;
    this.epoch = undefined;
    this.seen.clear();
    for (const finish of this.pending.values()) finish("released");
    this.releasing = false;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unregister();
    this.release();
  }
}
