import { describe, expect, it, vi } from "vitest";
import { QqProtocolEndpoint } from "./endpoint";
import { TEXT_CAPABILITIES, type QqDriverSessionOptions } from "./session";
import { eventDiagnostics } from "../index";
import type { QqBackendStatus, QqEnvelope, QqInboundMessageV1, QqMethod, QqRequestPayloads } from "../contract";

function request<K extends QqMethod>(method: K, payload: QqRequestPayloads[K], id: string = method) {
  return { kind: "request", apiVersion: { major: 1, minor: 0 }, instanceId: "instance", runtimeEpoch: 5,
    requestId: id, method, payload };
}
const initialize = { config: { configRevision: 0, listen: { host: "127.0.0.1", port: 3001 }, expectedSelfId: "10001",
  allowedPrivateUserIds: ["10002"], allowedGroupIds: [], groupRequireMention: true }, credentials: { accessToken: "secret" } };
describe("QqProtocolEndpoint", () => {
  it.each([false, true])("keeps inbound, ACK and lifecycle semantics with throwing diagnostic subscribers: %s", async (throwDiagnostics) => {
    vi.useFakeTimers();
    const throwing = vi.fn(() => { throw new Error("diagnostic subscriber failed"); });
    const rejecting = vi.fn();
    const rejectDiagnostic = async () => { rejecting(); throw new Error("diagnostic subscriber rejected"); };
    const observer = vi.fn();
    if (throwDiagnostics) {
      eventDiagnostics.subscribe(throwing);
      eventDiagnostics.subscribe(rejectDiagnostic);
      eventDiagnostics.subscribe(observer);
    }
    const output: QqEnvelope[] = [];
    let session!: QqDriverSessionOptions;
    const endpoint = new QqProtocolEndpoint(value => output.push(value), options => {
      session = options;
      return { start: async () => ({ phase: "running", selfId: "10001", connectionEpoch: 1 }),
        stop: async () => { options.onCapabilities?.(TEXT_CAPABILITIES); }, quiesce: vi.fn(), send: vi.fn() };
    });
    const message = (eventId: string, connectionEpoch = 1): QqInboundMessageV1 => ({
      eventId, backendMessageId: "42", selfId: "10001", connectionEpoch, configRevision: 0, conversation: { type: "private", peerId: "10002" },
      senderId: "10002", text: "hello", timestampMs: 123, attachments: [{ kind: "image", mediaId: "handle", mime: "image/png" }],
    });
    const identity = { kind: "event", apiVersion: { major: 1, minor: 0 }, instanceId: "instance", runtimeEpoch: 5 };
    try {
      await endpoint.receive(request("hello", {}));
      await endpoint.receive(request("initialize", initialize));
      await endpoint.receive(request("start", {}));
      session.onDiagnostic!("overloaded");
      session.onEventDiagnostic!("duplicate");
      for (const outcome of ["accepted", "busy", "rejected-policy", "unsupported", "duplicate", "stale-instance"] as const) {
        const payload = message(outcome);
        let settled = false;
        const waiting = Promise.resolve(session.onInbound(payload)).then(() => { settled = true; });
        expect(output.at(-1)).toEqual({ ...identity, event: "inbound", payload });
        await Promise.resolve();
        expect(settled).toBe(false);
        await endpoint.receive(request("ackInbound", { eventId: outcome, outcome }, "ack_" + outcome));
        expect(output.at(-1)).toMatchObject({ ok: true, payload: {} });
        await waiting;
      }
      const timeout = session.onInbound(message("timed"));
      await vi.advanceTimersByTimeAsync(30_000);
      await timeout;
      await endpoint.receive(request("ackInbound", { eventId: "timed", outcome: "accepted" }, "lateAck"));
      expect(output.at(-1)).toMatchObject({ ok: true, payload: {} });
      const old = session.onInbound(message("old"));
      // Replacement invalidates the old socket before the next login finishes.
      session.onConnectionReset!();
      await expect(session.onInbound(message("during_login"))).rejects.toThrow("stale");
      session.onStatus!({ phase: "waiting-backend" });
      await expect(session.onInbound(message("late"))).rejects.toThrow("stale");
      session.onStatus!({ phase: "running", selfId: "10001", connectionEpoch: 2 });
      await expect(session.onInbound(message("late"))).rejects.toThrow("stale");
      const before = output.length;
      session.onMediaCapabilities!(TEXT_CAPABILITIES, 1);
      session.onStatus!({ phase: "running", selfId: "10001", connectionEpoch: 1 });
      expect(output).toHaveLength(before);
      const current = session.onInbound(message("current", 2));
      await expect(session.onInbound(message("current", 2))).rejects.toThrow("duplicate");
      await endpoint.receive(request("stop", {}));
      await Promise.all([old, current]);
      expect(output.at(-2)).toEqual({ ...identity, event: "capability-changed", payload: TEXT_CAPABILITIES });
      await expect(session.onInbound(message("after_stop", 2))).rejects.toThrow("stale");
      expect(output.filter(v => v.kind === "event" && v.event === "inbound")).toHaveLength(9);
      expect(vi.getTimerCount()).toBe(0);
      await endpoint.receive(request("start", {}, "restart"));
      session.onStatus!({ phase: "running", selfId: "10001", connectionEpoch: 3 });
      const closing = session.onInbound(message("closing", 3));
      await endpoint.close();
      await closing;
      expect(vi.getTimerCount()).toBe(0);
      if (throwDiagnostics) {
        for (const reason of ["overloaded", "timeout", "stale", "duplicate", "released"]) {
          expect(observer).toHaveBeenCalledWith(expect.objectContaining({ driverId: "onebot", reason }), "qfca.events");
        }
        expect(throwing).toHaveBeenCalledTimes(observer.mock.calls.length);
        expect(rejecting).toHaveBeenCalledTimes(observer.mock.calls.length);
        eventDiagnostics.unsubscribe(observer);
        const count = observer.mock.calls.length;
        session.onDiagnostic!("event");
        expect(observer).toHaveBeenCalledTimes(count);
      }
    } finally {
      eventDiagnostics.unsubscribe(throwing);
      eventDiagnostics.unsubscribe(rejectDiagnostic);
      eventDiagnostics.unsubscribe(observer);
      await endpoint.close(); vi.useRealTimers();
    }
  });
  it.each([
    { phase: "running" as const, selfId: "10001", connectionEpoch: -1 },
    { phase: "waiting-backend" as const, unexpected: () => undefined },
  ])("cleans up an invalid startup snapshot without marking the driver or endpoint started, then permits retry: %j", async (snapshot) => {
    const output: QqEnvelope[] = [];
    const start = vi.fn<() => Promise<QqBackendStatus>>()
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce({ phase: "running", selfId: "10001", connectionEpoch: 2 });
    const send = vi.fn();
    const stop = vi.fn(async () => undefined);
    const endpoint = new QqProtocolEndpoint((value) => output.push(value), () => ({
      start, stop, quiesce: () => undefined, send,
    }));
    await endpoint.receive(request("hello", {}));
    await endpoint.receive(request("initialize", initialize));
    await endpoint.receive(request("start", {}, "invalid"));
    expect(output.at(-1)).toMatchObject({ responseTo: "invalid", ok: false, error: { code: "internal" } });
    expect(stop).toHaveBeenCalledOnce();
    await endpoint.receive(request("send", { operationId: "op", runtimeEpoch: 5, connectionEpoch: 1,
      selfId: "10001", conversation: { type: "private", peerId: "10002" }, parts: [{ kind: "text", text: "hi" }] }));
    const sendResponse = output.at(-1);
    await endpoint.receive(request("start", {}, "retry"));
    expect(output.at(-1)).toMatchObject({ responseTo: "retry", ok: true, payload: { phase: "running", selfId: "10001", connectionEpoch: 2 } });
    expect(start).toHaveBeenCalledTimes(2);
    expect(sendResponse).toMatchObject({ ok: false, error: { code: "not-running" } });
    expect(send).not.toHaveBeenCalled();
    await endpoint.close();
  });
  it.each([
    [{ phase: "waiting-backend" }, { phase: "running", selfId: "10001", connectionEpoch: 2 }],
    [{ phase: "running", selfId: "10001", connectionEpoch: 2 }, { phase: "waiting-backend" }],
    [{ phase: "running", selfId: "10001", connectionEpoch: 2 }, undefined],
  ] satisfies [QqBackendStatus, QqBackendStatus | undefined][])("preserves a newer status during start or uses the snapshot without an event: %j, %j", async (snapshot, newer) => {
    const output: QqEnvelope[] = [];
    let startCount = 0;
    const endpoint = new QqProtocolEndpoint((value) => output.push(value), (options) => ({
      start: async () => {
        startCount++;
        if (newer) options.onStatus?.(newer);
        return snapshot;
      },
      stop: async () => undefined, quiesce: () => undefined, send: vi.fn(),
    }));
    await endpoint.receive(request("hello", {}));
    await endpoint.receive(request("initialize", initialize));
    await endpoint.receive(request("start", {}, "first"));
    expect(output.at(-1)).toMatchObject({ responseTo: "first", ok: true, payload: snapshot });
    await endpoint.receive(request("start", {}, "again"));
    expect(output.at(-1)).toMatchObject({ responseTo: "again", ok: true, payload: newer ?? snapshot });
    expect(startCount).toBe(1);
    await endpoint.close();
  });
  it("keeps lifecycle responses, current backend status and stop notifications across driver routing", async () => {
    const output: QqEnvelope[] = [];
    const start = vi.fn(async () => ({ phase: "waiting-backend" as const })).mockRejectedValueOnce(new Error("bind failed"));
    const quiesce = vi.fn();
    let statusChanged!: (status: QqBackendStatus) => void;
    const stop = vi.fn(async () => undefined);
    const endpoint = new QqProtocolEndpoint((value) => output.push(value), (options) => {
      statusChanged = options.onStatus!;
      stop.mockImplementation(async () => { options.onCapabilities?.(TEXT_CAPABILITIES); });
      return { start, stop, quiesce, send: vi.fn() };
    });
    await endpoint.receive(request("hello", {}));
    await endpoint.receive(request("stop", {}, "before_init"));
    expect(output.at(-1)).toMatchObject({ ok: true, payload: {} });
    await endpoint.receive(request("initialize", initialize));
    await endpoint.receive(request("start", {}, "failed"));
    expect(output.at(-1)).toMatchObject({ ok: false, error: { code: "internal" } });
    await endpoint.receive(request("start", {}, "retry"));
    expect(output.at(-1)).toMatchObject({ ok: true, payload: { phase: "waiting-backend" } });
    statusChanged({ phase: "running", selfId: "10001", connectionEpoch: 2 });
    await endpoint.receive(request("start", {}, "again"));
    expect(output.at(-1)).toMatchObject({ ok: true, payload: { phase: "running", selfId: "10001", connectionEpoch: 2 } });
    expect(start).toHaveBeenCalledTimes(2);
    await endpoint.receive(request("quiesce", {}));
    expect(quiesce).toHaveBeenCalledOnce();
    for (const id of ["stop1", "stop2"]) {
      await endpoint.receive(request("stop", {}, id));
      expect(output.at(-2)).toMatchObject({ kind: "event", event: "capability-changed", payload: TEXT_CAPABILITIES });
      expect(output.at(-1)).toMatchObject({ kind: "response", ok: true, responseTo: id, payload: {} });
    }
    await endpoint.receive(request("start", {}, "restart"));
    expect(start).toHaveBeenCalledTimes(3);
    await endpoint.close();
    expect(stop).toHaveBeenCalledTimes(3);
  });
  it("forwards only validated send/media requests and preserves unavailable and failed response codes", async () => {
    const output: QqEnvelope[] = [];
    const send = vi.fn(async () => ({ operationId: "op", outcome: "sent" as const, parts: [{ partIndex: 0, outcome: "sent" as const, messageId: "7001" }] }));
    const mediaBeginUpload = vi.fn(() => ({ mediaId: "handle" }));
    const mediaWrite = vi.fn(() => ({}));
    const mediaRelease = vi.fn(() => { throw new Error("backend failure"); });
    const endpoint = new QqProtocolEndpoint((value) => output.push(value), () => ({
      start: async () => ({ phase: "waiting-backend" }), stop: async () => undefined,
      quiesce: () => undefined, send, mediaBeginUpload, mediaWrite, mediaRelease,
    }));
    const conversation = { type: "private" as const, peerId: "10002" };
    const message: QqRequestPayloads["send"] = { operationId: "op", runtimeEpoch: 5, connectionEpoch: 1,
      selfId: "10001", conversation, parts: [{ kind: "text", text: "hi" }] };
    const begin: QqRequestPayloads["mediaBeginUpload"] = { connectionEpoch: 1, operationId: "op", conversation,
      media: { kind: "image", size: 1 }, sha256: "a".repeat(64) };
    const write = { connectionEpoch: 1, mediaId: "handle", offset: 0, data: "YQ==" };
    await endpoint.receive(request("hello", {}));
    await endpoint.receive(request("initialize", initialize));
    await endpoint.receive(request("send", message, "before_start"));
    expect(output.at(-1)).toMatchObject({ ok: false, error: { code: "not-running" } });
    expect(send).not.toHaveBeenCalled();
    await endpoint.receive(request("start", {}));
    await endpoint.receive(request("send", message));
    expect(send).toHaveBeenCalledWith(message);
    expect(output.at(-1)).toMatchObject({ ok: true, payload: { outcome: "sent" } });
    await endpoint.receive(request("mediaBeginUpload", begin));
    expect(mediaBeginUpload).toHaveBeenCalledWith(begin);
    expect(output.at(-1)).toMatchObject({ ok: true, payload: { mediaId: "handle" } });
    await endpoint.receive(request("mediaWrite", write));
    expect(mediaWrite).toHaveBeenCalledWith(write);
    expect(output.at(-1)).toMatchObject({ ok: true, payload: {} });
    await endpoint.receive(request("mediaRead", { connectionEpoch: 1, mediaId: "handle", eventId: "event", offset: 0, limit: 1 }));
    expect(output.at(-1)).toMatchObject({ ok: false, error: { code: "invalid-request" } });
    const release = { connectionEpoch: 1, mediaId: "handle" };
    await endpoint.receive(request("mediaRelease", release));
    expect(mediaRelease).toHaveBeenCalledWith(release);
    expect(output.at(-1)).toMatchObject({ ok: false, error: { code: "internal" } });
    await endpoint.receive(request("stop", {}));
    await endpoint.receive(request("send", message, "after_stop"));
    expect(output.at(-1)).toMatchObject({ ok: false, error: { code: "not-running" } });
    expect(send).toHaveBeenCalledOnce();
    await endpoint.close();
  });
  it("orders hello/initialize/start and rejects duplicate, extra-field and stale envelopes", async () => {
    const output: QqEnvelope[] = [];
    const start = vi.fn(async () => ({ phase: "waiting-backend" as const }));
    const endpoint = new QqProtocolEndpoint((value) => output.push(value), () => ({ start, stop: async () => undefined, quiesce: () => undefined, send: vi.fn() }));
    expect(await endpoint.receive(request("start", {}))).toBe(false);
    expect(output).toHaveLength(0);
    await endpoint.receive(request("hello", {}));
    await endpoint.receive(request("initialize", initialize));
    expect(JSON.stringify(output)).not.toContain("secret");
    await endpoint.receive(request("start", {}, "start2"));
    expect(start).toHaveBeenCalledTimes(1);
    expect(await endpoint.receive(request("start", {}, "start2"))).toBe(false);
    expect(await endpoint.receive({ ...request("stop", {}), runtimeEpoch: 4 })).toBe(false);
    expect(await endpoint.receive({ ...request("stop", {}), permissionMode: "trusted" })).toBe(false);
    expect(await endpoint.receive({ ...request("stop", {}), apiVersion: { major: 1, minor: 1 } })).toBe(false);
    await endpoint.close();
  });
  it.each(["0.0.0.0", "::", "172.28.64.1", "192.168.1.10", "::ffff:192.168.1.10", "localhost"])("fails closed for %s despite a token, and permits corrected initialization", async (host) => {
    const output: QqEnvelope[] = [];
    const endpoint = new QqProtocolEndpoint((value) => output.push(value));
    await endpoint.receive(request("hello", {}));
    await endpoint.receive(request("initialize", { ...initialize, config: { ...initialize.config, listen: { host, port: 3001 } } }));
    expect(output.at(-1)).toMatchObject({ ok: false, error: { code: "invalid-request" } });
    await endpoint.receive(request("start", {}));
    expect(output.at(-1)).toMatchObject({ ok: false, error: { code: "not-initialized" } });
    await endpoint.receive(request("initialize", initialize, "corrected"));
    expect(output.at(-1)).toMatchObject({ responseTo: "corrected", ok: true });
    expect(JSON.stringify(output)).not.toContain("secret");
    await endpoint.close();
  });
  it.each(["", " ", "\t", "\u00a0\u3000\ufeff"])("rejects a blank credential without advertising capabilities and permits correction: %j", async (accessToken) => {
    const output: QqEnvelope[] = [];
    const endpoint = new QqProtocolEndpoint((value) => output.push(value));
    await endpoint.receive(request("hello", {}));
    await endpoint.receive(request("initialize", { ...initialize, credentials: { accessToken } }));
    expect(output.at(-1)).toMatchObject({ ok: false, error: { code: "invalid-request" } });
    expect(output).not.toContainEqual(expect.objectContaining({ event: "capabilities" }));
    await endpoint.receive(request("start", {}));
    expect(output.at(-1)).toMatchObject({ ok: false, error: { code: "not-initialized" } });
    await endpoint.receive(request("initialize", initialize, "corrected"));
    expect(output.at(-1)).toMatchObject({ responseTo: "corrected", ok: true });
    expect(JSON.stringify(output)).not.toContain("secret");
    await endpoint.close();
  });
  it.each(["", " \t ", "\u00a0\u3000"])("does not advertise media after blank-token initialization: %j", async (accessToken) => {
    const output: QqEnvelope[] = [];
    const endpoint = new QqProtocolEndpoint((value) => output.push(value));
    await endpoint.receive(request("hello", {}));
    await endpoint.receive(request("initialize", { ...initialize, credentials: { accessToken }, mediaTransfer: "chunked-v1" }));
    expect(output.at(-1)).toMatchObject({ ok: false, error: { code: "invalid-request" } });
    await endpoint.receive(request("start", {}));
    expect(output.at(-1)).toMatchObject({ ok: false, error: { code: "not-initialized" } });
    expect(output.some((value) => value.kind === "event")).toBe(false);
    await endpoint.receive(request("initialize", { ...initialize, mediaTransfer: "chunked-v1" }, "corrected-media"));
    expect(output.at(-1)).toMatchObject({ ok: true, payload: { capabilities: { messages: { image: false, file: false } } } });
    expect(JSON.stringify(output)).not.toContain("secret");
    await endpoint.close();
  });
  it("never executes a replay after a busy terminal response", async () => {
    const output: QqEnvelope[] = [];
    const endpoint = new QqProtocolEndpoint((value) => output.push(value));
    await endpoint.receive(request("hello", {}));
    const pending = Array.from({ length: 64 }, (_, i) => endpoint.receive(request("ping", {}, `ping_${i}`)));
    const busy = request("ping", {}, "busy");
    await endpoint.receive(busy);
    await Promise.all(pending);
    expect(await endpoint.receive(busy)).toBe(false);
    expect(output.filter((v) => v.kind === "response" && v.responseTo === "busy")).toEqual([
      expect.objectContaining({ ok: false, error: { code: "busy" } }),
    ]);
    await endpoint.close();
  });
  it("allows stop to interrupt a pending send instead of deadlocking behind it", async () => {
    const output: QqEnvelope[] = [];
    let resolveSend!: (v: unknown) => void;
    const send = vi.fn(() => new Promise<any>((resolve) => { resolveSend = resolve; }));
    const endpoint = new QqProtocolEndpoint((value) => output.push(value), () => ({
      start: async () => ({ phase: "waiting-backend" }), send, quiesce: () => undefined,
      stop: async () => { resolveSend?.({ operationId: "op", outcome: "unknown", parts: [{ partIndex: 0, outcome: "unknown", errorCode: "disconnected" }] }); },
    }));
    await endpoint.receive(request("hello", {}));
    await endpoint.receive(request("initialize", initialize));
    await endpoint.receive(request("start", {}));
    const pending = endpoint.receive(request("send", { operationId: "op", runtimeEpoch: 5, connectionEpoch: 1, selfId: "10001", conversation: { type: "private", peerId: "10002" }, parts: [{ kind: "text", text: "hi" }] }));
    await endpoint.receive(request("stop", {}));
    await pending;
    expect(output.some((v) => v.kind === "response" && v.responseTo === "send" && v.ok)).toBe(true);
    await endpoint.close();
  });
  it("admits quiesce, ACK and stop with all 64 work slots occupied", async () => {
    const output: QqEnvelope[] = [];
    const releases: (() => void)[] = [];
    const quiesce = vi.fn();
    const endpoint = new QqProtocolEndpoint((value) => output.push(value), () => ({
      start: async () => ({ phase: "waiting-backend" }), quiesce,
      send: (value) => new Promise((resolve) => releases.push(() => resolve({
        operationId: (value as { operationId: string }).operationId, outcome: "unknown",
        parts: [{ partIndex: 0, outcome: "unknown", errorCode: "disconnected" }],
      }))),
      stop: async () => { releases.forEach((release) => release()); },
    }));
    await endpoint.receive(request("hello", {}));
    await endpoint.receive(request("initialize", initialize));
    await endpoint.receive(request("start", {}));
    const pending = Array.from({ length: 64 }, (_, i) => endpoint.receive(request("send", {
      operationId: `op_${i}`, runtimeEpoch: 5, connectionEpoch: 1, selfId: "10001",
      conversation: { type: "private", peerId: "10002" }, parts: [{ kind: "text", text: "hi" }],
    }, `send_${i}`)));
    expect(releases).toHaveLength(64);
    await endpoint.receive(request("ping", {}, "overflow"));
    await endpoint.receive(request("quiesce", {}));
    await endpoint.receive(request("ackInbound", { eventId: "event", outcome: "accepted" }));
    await endpoint.receive(request("stop", {}));
    // Clean up even on the unfixed implementation, so the reproduction cannot hang.
    releases.forEach((release) => release());
    await Promise.all(pending);
    expect(output).toContainEqual(expect.objectContaining({ responseTo: "overflow", ok: false, error: { code: "busy" } }));
    for (const method of ["quiesce", "ackInbound", "stop"])
      expect(output).toContainEqual(expect.objectContaining({ responseTo: method, ok: true }));
    expect(quiesce).toHaveBeenCalledOnce();
    for (let i = 0; i < 32; i++) {
      await endpoint.receive(request("quiesce", {}, `recycled_${i}`));
      expect(output.at(-1)).toMatchObject({ responseTo: `recycled_${i}`, ok: true });
    }
    await endpoint.close();
  });
  it("bounds the reserved control queue and retains busy replay protection", async () => {
    const output: QqEnvelope[] = [];
    let release!: () => void;
    const stopped = new Promise<void>((resolve) => { release = resolve; });
    const endpoint = new QqProtocolEndpoint((value) => output.push(value), () => ({
      start: async () => ({ phase: "waiting-backend" }), quiesce: vi.fn(), send: vi.fn(),
      stop: () => stopped,
    }));
    await endpoint.receive(request("hello", {}));
    await endpoint.receive(request("initialize", initialize));
    const pending = Array.from({ length: 16 }, (_, i) => endpoint.receive(request("stop", {}, `stop_${i}`)));
    const overflow = endpoint.receive(request("stop", {}, "control_overflow"));
    await endpoint.receive(request("ping", {}, "work_available"));
    const rejected = output.some((v) => v.kind === "response" && v.responseTo === "control_overflow" && !v.ok && v.error.code === "busy");
    release();
    await Promise.all([...pending, overflow]);
    expect(rejected).toBe(true);
    expect(output).toContainEqual(expect.objectContaining({ responseTo: "work_available", ok: true }));
    expect(await endpoint.receive(request("stop", {}, "control_overflow"))).toBe(false);
    await endpoint.close();
  });
  it("closes visibly after the replay budget instead of silently hanging future stop/ping", async () => {
    const output: QqEnvelope[] = [];
    const endpoint = new QqProtocolEndpoint((value) => output.push(value));
    await endpoint.receive(request("hello", {}));
    for (let i = 0; i < 9999; i++) await endpoint.receive(request("ping", {}, `ping_${i}`));
    await endpoint.receive(request("ping", {}, "exhausted"));
    expect(output.at(-1)).toMatchObject({ responseTo: "exhausted", ok: false, error: { code: "busy" } });
    expect(endpoint.isClosed).toBe(true);
    expect(await endpoint.receive(request("ping", {}, "exhausted"))).toBe(false);
  });
});

it('keeps transfer chunks out of the lifetime control replay budget', async () => {
  const output: QqEnvelope[] = [];
  const endpoint = new QqProtocolEndpoint((value) => output.push(value), () => ({
    start: async () => ({ phase: 'waiting-backend' }), stop: async () => undefined,
    quiesce: () => undefined, send: vi.fn(), mediaWrite: () => ({}),
  }));
  await endpoint.receive(request('hello', {}));
  await endpoint.receive(request('initialize', initialize));
  await endpoint.receive(request('start', {}));
  for (let i = 0; i < 10010; i++) await endpoint.receive(request('mediaWrite', { connectionEpoch: 1, mediaId: 'handle', offset: i, data: 'YQ==' }, `chunk_${i}`));
  await endpoint.receive(request('ping', {}, 'still_alive'));
  expect(endpoint.isClosed).toBe(false);
  expect(output.at(-1)).toMatchObject({ responseTo: 'still_alive', ok: true });
  await endpoint.close();
});
