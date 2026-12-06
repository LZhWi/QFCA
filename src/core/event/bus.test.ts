import { describe, it, expect, vi, afterEach } from "vitest";
import { EventBus, eventDiagnostics, type EventDiagnostic, type QfcaEvent } from "./bus";
import { DriverManager } from "../driver/manager";
import type { Driver } from "../driver/types";

type Feed = QfcaEvent<{ "feed.created": { title: string } }>;
function feed(driverId: string, eventId: string, epoch?: number): Feed {
  return { driverId, accountId: driverId + "-account", eventId, event: "feed.created", timestamp: 100,
    connectionEpoch: epoch, payload: { title: "synthetic" } };
}
afterEach(() => vi.useRealTimers());

describe("bounded driver event delivery", () => {
  it("releases only the selected pending event without clearing dedup or later deliveries", async () => {
    const delivered = new Map<string, string>();
    const source = new EventBus<Feed>((event, deliveryId) => { delivered.set(event.eventId, deliveryId); return "await-ack"; }).register("a", "a-account");
    try {
      source.setEpoch(1);
      const first = source.publish(feed("a", "old", 1), "reliable");
      source.setEpoch(undefined);
      source.releaseEvent("old");
      expect(await first).toBe("released");
      source.setEpoch(2);
      expect(await source.publish(feed("a", "old", 2), "reliable")).toBe("duplicate");
      let settled = false;
      const second = source.publish(feed("a", "new", 2), "reliable").then(result => { settled = true; return result; });
      source.releaseEvent("old"); source.ackDelivery(delivered.get("old")!);
      await Promise.resolve(); expect(settled).toBe(false);
      source.ackDelivery(delivered.get("new")!);
      expect(await second).toBe("acked");
    } finally { source.close(); }
  });
  it("isolates two synthetic drivers, deduplicates within a source and releases one driver on stop", async () => {
    const delivered: Feed[] = [];
    const bus = new EventBus<Feed>(event => { delivered.push(event); return "await-ack"; });
    const manager = new DriverManager();
    function synthetic(id: string) {
      const events = bus.register(id, id + "-account");
      const driver: Driver = { id, getStatus: () => ({ available: true }), start: async () => ({ available: true }),
        getCapabilities: () => [], quiesce: () => { void events.drain(); }, stop: async () => events.close(), invoke: () => undefined };
      manager.register(driver);
      return events;
    }
    const a = synthetic("a"), b = synthetic("b");
    await Promise.all([manager.startDriver("a"), manager.startDriver("b")]);
    const pa = a.publish(feed("a", "shared"), "best-effort");
    const pb = b.publish(feed("b", "shared"), "best-effort");
    expect(await a.publish(feed("a", "shared"), "best-effort")).toBe("duplicate");
    expect(await a.publish(feed("b", "foreign"), "reliable")).toBe("wrong-source");
    await manager.stopDriver("a");
    expect(await pa).toBe("released");
    expect(await a.publish(feed("a", "late"), "reliable")).toBe("closed");
    a.ack("shared");
    b.ack("shared");
    expect(await pb).toBe("acked");
    expect(await b.publish(feed("b", "shared"), "reliable")).toBe("duplicate");
    expect(delivered).toEqual([feed("a", "shared"), feed("b", "shared")]);
    await manager.stopDriver("b");
  });

  it("refuses reliable overflow without consuming the ID and reports best-effort loss", async () => {
    vi.useFakeTimers();
    const dispatch = vi.fn(() => "await-ack" as const);
    const bus = new EventBus<Feed>(dispatch);
    const a = bus.register("a", "a-account"), b = bus.register("b", "b-account");
    const report = vi.fn();
    eventDiagnostics.subscribe(report);
    try {
      const messages = Array.from({ length: 64 }, (_, i) => a.publish(feed("a", "msg-" + i), "reliable"));
      expect(await a.publish(feed("a", "next"), "reliable")).toBe("backpressure");
      const notices = Array.from({ length: 16 }, (_, i) => a.publish(feed("a", "notice-" + i), "best-effort"));
      expect(await a.publish(feed("a", "overflow"), "best-effort")).toBe("dropped");
      expect(dispatch).toHaveBeenCalledTimes(80);
      expect(vi.getTimerCount()).toBe(80);
      for (const reason of ["backpressure", "dropped"]) {
        expect(report).toHaveBeenCalledWith(expect.objectContaining({ driverId: "a", reason }), "qfca.events");
      }
      const independent = b.publish(feed("b", "next"), "reliable");
      b.ack("next");
      expect(await independent).toBe("acked");
      a.ack("msg-0");
      const retried = a.publish(feed("a", "next"), "reliable");
      a.ack("next");
      expect(await retried).toBe("acked");
      a.close();
      expect(await Promise.all(messages)).toEqual(["acked", ...Array(63).fill("released")]);
      expect(await Promise.all(notices)).toEqual(Array(16).fill("released"));
      expect(vi.getTimerCount()).toBe(0);
    } finally { a.close(); b.close(); eventDiagnostics.unsubscribe(report); }
  });

  it("invalidates disconnected epochs, tolerates late ACKs and seals admission while draining", async () => {
    vi.useFakeTimers();
    const dispatch = vi.fn(() => "await-ack" as const);
    const source = new EventBus<Feed>(dispatch).register("a", "a-account");
    expect(source.setEpoch(1)).toBe(true);
    const old = source.publish(feed("a", "sent", 1), "reliable");
    source.setEpoch(undefined);
    expect(source.setEpoch(1)).toBe(false);
    expect(await source.publish(feed("a", "late", 1), "reliable")).toBe("stale");
    expect(source.setEpoch(2)).toBe(true);
    expect(source.setEpoch(1)).toBe(false);
    expect(await source.publish(feed("a", "late", 1), "reliable")).toBe("stale");
    const next = source.publish(feed("a", "new", 2), "best-effort");
    const drained = source.drain();
    expect(source.drain()).toBe(drained);
    expect(await source.publish(feed("a", "after"), "reliable")).toBe("closed");
    source.ack("sent");
    expect(await old).toBe("acked");
    await vi.advanceTimersByTimeAsync(29_999);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await next).toBe("timeout");
    await drained;
    source.ack("new");
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("allows the same event ID to be retried after a failed dispatch", async () => {
    vi.useFakeTimers();
    const dispatch = vi.fn<() => "await-ack">()
      .mockImplementationOnce(() => { throw new Error("output failed"); })
      .mockReturnValue("await-ack");
    const source = new EventBus<Feed>(dispatch).register("a", "a-account");
    const event = feed("a", "retry");
    try {
      expect(() => source.publish(event, "reliable")).toThrow("output failed");
      expect(vi.getTimerCount()).toBe(0);
      const retry = source.publish(event, "reliable");
      expect(dispatch).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(1);
      source.ack(event.eventId);
      expect(await retry).toBe("acked");
      expect(await source.publish(event, "reliable")).toBe("duplicate");
      expect(dispatch).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally { source.close(); }
  });

  it("returns the synchronous ACK and preserves deduplication if dispatch then throws", async () => {
    vi.useFakeTimers();
    const dispatch = vi.fn((event: Feed) => {
      source.ack(event.eventId);
      throw new Error("output failed after ACK");
    });
    const source = new EventBus<Feed>(dispatch).register("a", "a-account");
    const event = feed("a", "ack-before-error");
    const report = vi.fn();
    eventDiagnostics.subscribe(report);
    try {
      expect(await source.publish(event, "reliable")).toBe("acked");
      expect(report).toHaveBeenCalledWith(expect.objectContaining({ reason: "dispatch-failed", eventId: event.eventId }), "qfca.events");
      expect(await source.publish(event, "reliable")).toBe("duplicate");
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally { source.close(); eventDiagnostics.unsubscribe(report); }
  });

  it("does not treat a synchronous release followed by a dispatch error as an ACK", () => {
    const source = new EventBus<Feed>(() => {
      source.release();
      throw new Error("output failed after release");
    }).register("a", "a-account");
    try {
      expect(() => source.publish(feed("a", "released"), "reliable")).toThrow("output failed after release");
    } finally { source.close(); }
  });

  it.each([false, true])("ignores reentrant ACKs during release and permits the same IDs afterwards (release during dispatch: %s)", async (duringDispatch) => {
    vi.useFakeTimers();
    let releaseOnSecond = duringDispatch;
    const dispatch = vi.fn((event: Feed) => {
      if (releaseOnSecond && event.eventId === "second") {
        releaseOnSecond = false;
        source.release();
      }
      return "await-ack" as const;
    });
    const source = new EventBus<Feed>(dispatch).register("a", "a-account");
    const report = (diagnostic: Readonly<EventDiagnostic>) => {
      if (diagnostic.driverId === "a" && diagnostic.eventId === "first" && diagnostic.reason === "released") {
        source.ack("second");
      }
    };
    eventDiagnostics.subscribe(report);
    try {
      const first = source.publish(feed("a", "first"), "reliable");
      const second = source.publish(feed("a", "second"), "reliable");
      if (!duringDispatch) source.release();
      expect(vi.getTimerCount()).toBe(0);
      const retried = source.publish(feed("a", "second"), "reliable");
      source.ack("second");
      expect(await retried).toBe("acked");
      expect(await Promise.all([first, second])).toEqual(["released", "released"]);
      const firstAgain = source.publish(feed("a", "first"), "reliable");
      source.ack("first");
      expect(await firstAgain).toBe("acked");
      expect(dispatch).toHaveBeenCalledTimes(4);
      expect(vi.getTimerCount()).toBe(0);
    } finally { eventDiagnostics.unsubscribe(report); source.close(); }
  });

  it("retains the full deduplication history when a new dispatch fails", async () => {
    vi.useFakeTimers();
    const dispatch = vi.fn((event: Feed) => {
      if (event.eventId === "fail") throw new Error("output failed");
      return "handled" as const;
    });
    const source = new EventBus<Feed>(dispatch).register("a", "a-account");
    try {
      for (let i = 0; i < 4096; i++) {
        expect(await source.publish(feed("a", String(i)), "reliable")).toBe("acked");
      }
      expect(() => source.publish(feed("a", "fail"), "reliable")).toThrow("output failed");
      expect(await source.publish(feed("a", "0"), "reliable")).toBe("duplicate");
      expect(await source.publish(feed("a", "4095"), "reliable")).toBe("duplicate");
      expect(dispatch).toHaveBeenCalledTimes(4097);
      expect(await source.publish(feed("a", "new"), "reliable")).toBe("acked");
      expect(await source.publish(feed("a", "0"), "reliable")).toBe("acked");
      expect(vi.getTimerCount()).toBe(0);
    } finally { source.close(); }
  });

  it("bounds registration and history, and frees slots on synchronous ACK, output failure or close", async () => {
    vi.useFakeTimers();
    const bus = new EventBus<Feed>(event => {
      if (event.eventId === "fail") throw new Error("output failed");
      source.ack(event.eventId);
      return "await-ack";
    });
    const source = bus.register("a", "a-account");
    const others = Array.from({ length: 7 }, (_, i) => bus.register(String(i), "account"));
    expect(() => bus.register("overflow", "account")).toThrow();
    expect(() => source.publish(feed("a", "fail"), "reliable")).toThrow("output failed");
    for (let i = 0; i < 4097; i++) expect(await source.publish(feed("a", String(i)), "reliable")).toBe("acked");
    expect(await source.publish(feed("a", "0"), "reliable")).toBe("acked");
    expect(await source.publish(feed("a", "4096"), "reliable")).toBe("duplicate");
    vi.advanceTimersByTime(600_000);
    expect(await source.publish(feed("a", "4096"), "reliable")).toBe("acked");
    expect(vi.getTimerCount()).toBe(0);
    for (const other of others) other.close();
    expect(() => bus.register("overflow", "account")).not.toThrow();
    source.close();
  });
});
