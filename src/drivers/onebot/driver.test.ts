import { describe, expect, it, vi } from "vitest";
import { DriverManager } from "../../core/driver/manager";
import type { Driver } from "../../core/driver/types";
import { OperationRouter } from "../../core/capability/router";
import { TEXT_CAPABILITIES, type QqDriverSessionOptions, type QqSessionOptions } from "../../runtime/session";
import { legacyStatus, OneBotDriver, type OneBotEvent } from "./driver";
import { EventBus, eventDiagnostics } from "../../core/event/bus";
import type { QqBackendStatus, QqCapabilitySnapshot, QqRequestPayloads } from "../../contract";

const config: QqSessionOptions["config"] = { configRevision: 1, listen: { host: "127.0.0.1", port: 3001 },
  expectedSelfId: "10001", allowedPrivateUserIds: ["10002"], allowedGroupIds: [], groupRequireMention: true };
const message: QqRequestPayloads["send"] = { operationId: "op", runtimeEpoch: 1, connectionEpoch: 1, selfId: "10001",
  conversation: { type: "private", peerId: "10002" }, parts: [{ kind: "text", text: "hi" }] };
const media: QqCapabilitySnapshot = { ...TEXT_CAPABILITIES, backend: { napcatStream: true },
  messages: { ...TEXT_CAPABILITIES.messages, image: true, maxFileBytes: 100 } };

function fixture(options: Partial<QqSessionOptions> = {}) {
  let statusChanged!: (status: QqBackendStatus) => void;
  let capabilitiesChanged!: (capabilities: QqCapabilitySnapshot) => void;
  const send = vi.fn(async () => ({ operationId: "op", outcome: "sent" as const,
    parts: [{ partIndex: 0, outcome: "sent" as const, messageId: "7001" }] }));
  const mediaWrite = vi.fn(() => ({}));
  const events = new EventBus<OneBotEvent>(() => "handled").register("onebot", config.expectedSelfId);
  const driver = new OneBotDriver({ config, accessToken: "synthetic", runtimeEpoch: 1, ...options }, events, sessionOptions => {
    statusChanged = sessionOptions.onStatus!; capabilitiesChanged = sessionOptions.onCapabilities!;
    return { start: async () => ({ phase: "waiting-backend" }), stop: async () => undefined, quiesce: () => undefined, send, mediaWrite };
  });
  return { driver, send, mediaWrite, statusChanged, capabilitiesChanged };
}

describe("OneBot capability adapter", () => {
  it("isolates a synchronous optional notice dispatch failure without losing the following status", async () => {
    let session!: QqDriverSessionOptions;
    const dispatch = vi.fn((event: OneBotEvent) => {
      if (event.event === "driver.notice") throw new Error("fixture dispatch failure");
      return "handled" as const;
    });
    const events = new EventBus<OneBotEvent>(dispatch).register("onebot", config.expectedSelfId);
    const driver = new OneBotDriver({ config, accessToken: "synthetic", runtimeEpoch: 1 }, events, options => {
      session = options;
      return { start: async () => ({ phase: "waiting-backend" }), stop: async () => {}, quiesce: () => {}, send: vi.fn() };
    });
    const diagnostic = vi.fn();
    eventDiagnostics.subscribe(diagnostic);
    try {
      await driver.start();
      session.onStatus!({ phase: "running", selfId: config.expectedSelfId, connectionEpoch: 1 });
      expect(() => {
        session.onDriverNotice!({ code: "degraded" }, 1);
        session.onStatus!({ phase: "waiting-backend" });
      }).not.toThrow();
      expect(legacyStatus(driver.getStatus()!)).toEqual({ phase: "waiting-backend" });
      expect(dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ event: "account.status.changed", payload: { phase: "waiting-backend" } }), expect.any(String));
      expect(diagnostic).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: "dispatch-failed", policy: "best-effort", driverId: "onebot" }), "qfca.events");
    } finally { eventDiagnostics.unsubscribe(diagnostic); await driver.stop(); }
  });

  it("maps legacy status, connection and media probe updates into independent capability flags", async () => {
    const manager = new DriverManager(), router = new OperationRouter(manager);
    const f = fixture({ mediaTransfer: "chunked-v1" });
    manager.register(f.driver);
    // A second synthetic driver has no OneBot status, payloads or session.
    let active = false;
    const second: Driver = { id: "synthetic", start: async () => { active = true; return { available: true }; },
      getStatus: () => ({ available: active }), quiesce: () => undefined, stop: async () => { active = false; },
      getCapabilities: () => [{ id: "social", driverId: "synthetic", version: 1, supported: true, available: true,
        authorized: true, operations: [{ name: "list", validateInput: input => input === null }] }],
      invoke: () => ["fixture"],
    };
    manager.register(second);
    await manager.startDriver(second.id);
    expect(legacyStatus(await manager.startDriver(f.driver.id))).toEqual({ phase: "waiting-backend" });
    expect(manager.capabilities.list(undefined, f.driver.id).map(c => [c.id, c.supported, c.available, c.authorized])).toEqual([
      ["messaging", true, false, true], ["media", true, false, true],
    ]);
    const running = { phase: "running", selfId: "10001", connectionEpoch: 1 } as const;
    f.statusChanged(running);
    expect(legacyStatus(await manager.startDriver(f.driver.id))).toEqual(running);
    expect(await router.invoke({ capabilityId: "messaging", operation: "send", input: message })).toMatchObject({ ok: true, value: { outcome: "sent" } });
    expect(f.send).toHaveBeenCalledWith(message);
    const write = { connectionEpoch: 1, mediaId: "handle", offset: 0, data: "YQ==" };
    const upload = { capabilityId: "media", operation: "mediaWrite", input: write };
    expect(await router.invoke(upload)).toMatchObject({ ok: false, error: { code: "unavailable" } });
    f.capabilitiesChanged(media);
    expect(await router.invoke(upload)).toEqual({ ok: true, value: {} });
    expect(f.mediaWrite).toHaveBeenCalledWith(write);
    f.statusChanged({ phase: "waiting-backend" });
    expect(await router.invoke(upload)).toMatchObject({ ok: false, error: { code: "unavailable" } });
    await manager.stopDriver(f.driver.id);
    expect(manager.capabilities.list(undefined, f.driver.id).map(c => c.available)).toEqual([false, false]);
    expect(await router.invoke({ capabilityId: "social", operation: "list", input: null })).toEqual({ ok: true, value: ["fixture"] });
    await manager.stopDriver(second.id);
    expect(f.mediaWrite).toHaveBeenCalledOnce();
  });

  it("does not authorize media without IPC opt-in or messaging without configured contacts", async () => {
    const manager = new DriverManager(), router = new OperationRouter(manager);
    const f = fixture({ config: { ...config, allowedPrivateUserIds: [] } });
    manager.register(f.driver);
    await manager.startDriver(f.driver.id);
    f.statusChanged({ phase: "running", selfId: "10001", connectionEpoch: 1 });
    f.capabilitiesChanged(media);
    expect(manager.capabilities.list().map(c => c.authorized)).toEqual([false, false]);
    expect(await router.invoke({ capabilityId: "messaging", operation: "send", input: message })).toMatchObject({ ok: false, error: { code: "unauthorized" } });
    expect(await router.invoke({ capabilityId: "media", operation: "mediaWrite", input: {} })).toMatchObject({ ok: false, error: { code: "unauthorized" } });
    expect(f.send).not.toHaveBeenCalled(); expect(f.mediaWrite).not.toHaveBeenCalled();
  });
});
