import { describe, expect, it, vi } from "vitest";
import { QqProtocolEndpoint } from "./endpoint";
import { QQ_RUNTIME_API_SUPPORT, QQ_CONTRACT_LIMITS, validateEnvelope, type QqEnvelope, type QqDriverDelivery, type QqInvokeRequest, type QqInboundMessageV1 } from "../contract";
import { TEXT_CAPABILITIES, type QqDriverSessionOptions } from "./session";

const binding = { driverId: "onebot", accountId: "10000" };
const configuration = { config: { configRevision: 1, listen: { host: "127.0.0.1", port: 30001 }, expectedSelfId: "10000",
  allowedPrivateUserIds: ["30000"], allowedGroupIds: [], groupRequireMention: true }, credentials: { accessToken: "test" } };
function setup() {
  const output: QqEnvelope[] = [];
  let session!: QqDriverSessionOptions;
  let epoch = 1;
  const send = vi.fn(async (input: QqInvokeRequest["input"]) => ({ operationId: "operation", outcome: "sent" as const,
    parts: [{ partIndex: 0, outcome: "sent" as const }] }));
  const start = vi.fn(async () => ({ phase: "running" as const, selfId: "10000", connectionEpoch: epoch++ }));
  const mediaRelease = vi.fn(() => ({}));
  const endpoint = new QqProtocolEndpoint(value => output.push(value), options => {
    session = options;
    return { start, stop: async () => {}, quiesce: () => {}, send, mediaRelease };
  });
  let seq = 0;
  const request = (method: string, payload: unknown, minor = 1) => endpoint.receive({
    kind: "request", apiVersion: { major: 1, minor }, instanceId: "instance", runtimeEpoch: 1, requestId: "r" + ++seq, method, payload,
  });
  const handshake = async () => {
    await request("hello", {}, 0);
    await request("hello", { hostApiSupport: QQ_RUNTIME_API_SUPPORT }, 0);
  };
  const init = async () => { await handshake(); await request("initialize", { ...configuration, driverBindings: [binding] }); await request("start", {}); };
  const delivery = () => (output.filter((e): e is Extract<QqEnvelope, {kind:"event";event:"driver-event"}> => e.kind === "event" && e.event === "driver-event").at(-1)!).payload;
  return { endpoint, request, output, handshake, init, send, start, mediaRelease, get session() { return session; }, delivery };
}
const sendRequest: QqInvokeRequest = { ...binding, capabilityId: "messaging", capabilityVersion: 1, operation: "send",
  input: { operationId: "operation", runtimeEpoch: 1, connectionEpoch: 1, selfId: "10000", conversation: { type: "private", peerId: "30000" }, parts: [{ kind: "text", text: "hi" }] } };
const msg = (connectionEpoch: number): QqInboundMessageV1 => ({ eventId: "same-event", backendMessageId: "msg", selfId: "10000",
  connectionEpoch, configRevision: 1, conversation: { type: "private", peerId: "30000" }, senderId: "30000", timestampMs: 10, text: "hi" });
const ack = (d: QqDriverDelivery) => ({ deliveryId: d.deliveryId, outcome: "accepted" });
describe("QFCA negotiated API 1.1 IPC", () => {
  it("settles a driver-confirmed revoked media delivery without acknowledging any subsequent event", async () => {
    const p = setup();
    try {
      await p.init();
      const old = p.session.onInbound({ ...msg(1), attachments: [{ kind: "file", mediaId: "fixture", size: 1 }] });
      const oldDelivery = p.delivery();
      p.session.onConnectionReset!();
      p.session.onInboundMediaReclaimed!(oldDelivery.eventId);
      await old;
      p.session.onStatus!({ phase: "running", selfId: "10000", connectionEpoch: 2 });
      let settled = false;
      const next = Promise.resolve(p.session.onInbound({ ...msg(2), eventId: "next-event" })).then(() => { settled = true; });
      const current = p.delivery();
      p.session.onInboundMediaReclaimed!(oldDelivery.eventId);
      await p.request("ackDelivery", ack(oldDelivery));
      expect(settled).toBe(false);
      await p.request("ackDelivery", ack(current)); await next;
      expect(settled).toBe(true);
    } finally { await p.endpoint.close(); }
  });
  it("completes a delivery ACK admission synchronously and accounts for media cleanup separately", async () => {
    const p = setup();
    try {
      await p.init();
      expect(p.session.confirmMediaRelease).toBe(true);
      const delivery = p.session.onInbound(msg(1));
      const response = p.request("ackDelivery", ack(p.delivery()));
      expect(p.output.at(-1)).toMatchObject({ kind: "response", ok: true, payload: {} });
      // No ACK admission remains pending until the next microtask.
      expect(Reflect.get(p.endpoint, "pendingDeliveryAcks")).toBe(0);
      expect(Reflect.get(p.endpoint, "pendingControl")).toBe(0);
      await response; await delivery;

      const release = p.request("mediaRelease", { connectionEpoch: 1, mediaId: "fixture" });
      expect(Reflect.get(p.endpoint, "pending")).toBe(0);
      expect(Reflect.get(p.endpoint, "pendingReleases")).toBe(1);
      await release;
      expect(Reflect.get(p.endpoint, "pendingReleases")).toBe(0);
      expect(p.mediaRelease).toHaveBeenCalledWith({ connectionEpoch: 1, mediaId: "fixture" });
      expect(p.output.at(-1)).toMatchObject({ kind: "response", ok: true, payload: {} });
      p.mediaRelease.mockImplementationOnce(() => { throw new Error("fixture cleanup failure"); });
      await p.request("mediaRelease", { connectionEpoch: 1, mediaId: "fixture" });
      expect(p.output.at(-1)).toMatchObject({ kind: "response", ok: false, error: { code: "internal" } });
      expect(Reflect.get(p.endpoint, "pendingReleases")).toBe(0);
    } finally { await p.endpoint.close(); }
  });
  it("keeps legacy hello and runtime replies at 1.0, disallows an upgrade after selecting legacy", async () => {
    const p = setup();
    try {
      expect(await p.request("listDrivers", {})).toBe(false);
      expect(await p.request("hello", { hostApiSupport: QQ_RUNTIME_API_SUPPORT }, 0)).toBe(false);
      await p.request("hello", {}, 0);
      expect(p.output.at(-1)).toMatchObject({ apiVersion: { minor: 0 }, payload: { apiSupport: QQ_RUNTIME_API_SUPPORT } });
      expect(await p.request("listDrivers", {})).toBe(false);
      await p.request("initialize", configuration, 0);
      expect(p.session.confirmMediaRelease).toBe(false);
      expect(p.session.onInboundMediaReclaimed).toBeUndefined();
      expect(await p.request("hello", { hostApiSupport: QQ_RUNTIME_API_SUPPORT }, 0)).toBe(false);
      await p.request("start", {}, 0);
      const delivered = p.session.onInbound(msg(1));
      expect(p.output.at(-1)).toMatchObject({ event: "inbound", apiVersion: { minor: 0 } });
      await p.request("ackInbound", { eventId: "same-event", outcome: "accepted" }, 0);
      await delivered;
    } finally { await p.endpoint.close(); }
  });
  it("does not silently downgrade after a failed explicit hello", async () => {
    const p = setup();
    try {
      await p.request("hello", {}, 0);
      await p.request("hello", { hostApiSupport: { major: 2, minMinor: 0, maxMinor: 1 } }, 0);
      expect(p.output.at(-1)).toMatchObject({ ok: false, error: { code: "incompatible" } });
      expect(p.endpoint.isClosed).toBe(true);
      expect(await p.request("initialize", configuration, 0)).toBe(false);
    } finally { await p.endpoint.close(); }
  });
  it("rechecks module capability authorization for the bound account", async () => {
    const p = setup();
    try {
      await p.handshake();
      await p.request("initialize", { ...configuration, config: { ...configuration.config, allowedPrivateUserIds: [] }, driverBindings: [binding] });
      await p.request("start", {});
      await p.request("invoke", sendRequest);
      expect(p.output.at(-1)).toMatchObject({ ok: true, payload: { ok: false, error: { code: "unauthorized" } } });
      expect(p.send).not.toHaveBeenCalled();
    } finally { await p.endpoint.close(); }
  });
  it("locks negotiated version, validates binding and capability descriptors, and invokes through the router", async () => {
    const p = setup();
    try {
      await p.handshake();
      expect(p.output.at(-1)).toMatchObject({ apiVersion: { minor: 0 }, payload: { negotiatedVersion: { major: 1, minor: 1 } } });
      expect(await p.request("ping", {}, 0)).toBe(false);
      expect(await p.request("initialize", configuration)).toBe(false);
      await p.request("initialize", { ...configuration, driverBindings: [{ ...binding, accountId: "other" }] });
      expect(p.output.at(-1)).toMatchObject({ ok: false, error: { code: "account-mismatch" } });
      await p.request("initialize", { ...configuration, driverBindings: [binding] });
      await p.request("listDrivers", {});
      expect(p.output.at(-1)).toMatchObject({ apiVersion: { minor: 1 }, payload: { drivers: [binding] } });
      await p.request("getCapabilities", binding);
      expect(p.output.at(-1)).toMatchObject({ payload: { capabilities: [{ id: "messaging", available: false }, { id: "media" }] } });
      await p.request("start", {});
      await p.request("getDriverStatus", binding);
      expect(p.output.at(-1)).toMatchObject({ payload: { ...binding, available: true, connectionEpoch: 1 } });
      expect(await p.request("invoke", { ...sendRequest, operation: "arbitrary" })).toBe(false);
      expect(await p.request("invoke", { ...sendRequest, input: { ...sendRequest.input, extra: true } })).toBe(false);
      await p.request("invoke", { ...sendRequest, driverId: "other" });
      expect(p.output.at(-1)).toMatchObject({ ok: false, error: { code: "account-mismatch" } });
      expect(p.send).not.toHaveBeenCalled();
      await p.request("invoke", sendRequest);
      expect(p.output.at(-1)).toMatchObject({ ok: true, payload: { ok: true, value: { outcome: "sent" } } });
      expect(p.send).toHaveBeenCalledOnce();
    } finally { await p.endpoint.close(); }
  });
  it("delivers control snapshots even while the best-effort notice window is full", async () => {
    const p = setup();
    try {
      await p.init();
      for (let i = 0; i < 16; i++) p.session.onDriverNotice!({ code: "degraded" }, 1);
      const notices = p.output.filter(e => e.kind === "event" && e.event === "driver-event");
      expect(notices).toHaveLength(16);
      p.session.onDriverNotice!({ code: "degraded" }, 1);
      expect(p.output.filter(e => e.kind === "event" && e.event === "driver-event")).toHaveLength(16);
      const from = p.output.length;
      p.session.onConnectionReset!();
      p.session.onCapabilities!(TEXT_CAPABILITIES);
      p.session.onStatus!({ phase: "waiting-backend" });
      p.session.onStatus!({ phase: "running", selfId: "10000", connectionEpoch: 2 });
      p.session.onMediaCapabilities!(TEXT_CAPABILITIES, 2);
      expect(p.output.slice(from)).toMatchObject([
        { event: "capability-changed", payload: TEXT_CAPABILITIES },
        { event: "status", payload: { phase: "waiting-backend" } },
        { event: "status", payload: { phase: "running", connectionEpoch: 2 } },
        { event: "capability-changed", payload: TEXT_CAPABILITIES },
      ]);
      const delivered = p.session.onInbound(msg(2));
      expect(p.delivery()).toMatchObject({ event: "message.received", connectionEpoch: 2 });
      await p.request("ackDelivery", ack(p.delivery()));
      await delivered;
    } finally { await p.endpoint.close(); }
  });
  it("preserves the whole chat payload when the 1.1 delivery wrapper needs extra space", async () => {
    const p = setup();
    try {
      await p.init();
      const payload = { ...msg(1), attachments: Array.from({ length: 8 }, (_, i) => ({
        kind: "file" as const, mediaId: "fixture_" + i, caption: "x".repeat(i < 7 ? 32768 : 0),
      })) };
      const legacy = { kind: "event", apiVersion: { major: 1, minor: 0 }, instanceId: "instance",
        runtimeEpoch: 1, event: "inbound", payload };
      payload.attachments[7].caption = "x".repeat(QQ_CONTRACT_LIMITS.maxJsonBytes - 64 - Buffer.byteLength(JSON.stringify(legacy)));
      expect(validateEnvelope(legacy)).toBe(true);
      const delivered = Promise.resolve(p.session.onInbound(payload));
      void delivered.catch(() => undefined);
      expect(p.delivery()).toMatchObject({ event: "message.received", payload });
      expect(Buffer.byteLength(JSON.stringify(p.output.at(-1)))).toBeGreaterThan(QQ_CONTRACT_LIMITS.maxJsonBytes);
      await p.request("ackDelivery", ack(p.delivery()));
      await delivered;
    } finally { await p.endpoint.close(); }
  });
  it("rejects unsupported private replies through invoke without changing the legacy send path", async () => {
    const p = setup();
    try {
      await p.init();
      const input = { ...sendRequest.input, replyContext: { messageId: "quoted" } };
      await p.request("invoke", { ...sendRequest, input });
      expect(p.output.at(-1)).toMatchObject({ ok: true, payload: { ok: false, error: { code: "unsupported" } } });
      expect(p.send).not.toHaveBeenCalled();
      await p.request("send", input);
      expect(p.send).toHaveBeenCalledOnce();
    } finally { await p.endpoint.close(); }
  });
  it("does not allow late ACKs or replayed delivery IDs to settle a new publication", async () => {
    const p = setup();
    try {
      await p.init();
      const first = p.session.onInbound(msg(1));
      const old = p.delivery();
      await p.request("stop", {}); await first;
      await p.request("start", {}, 1);
      let settled = false;
      const pending = Promise.resolve(p.session.onInbound(msg(2))).then(() => { settled = true; });
      const current = p.delivery();
      expect(current.eventId).toBe(old.eventId); expect(current.deliveryId).not.toBe(old.deliveryId);
      await p.request("ackDelivery", ack(old)); await p.request("ackDelivery", ack(old)); expect(settled).toBe(false);
      expect(await p.request("ackInbound", { eventId: old.eventId, outcome: "accepted" }, 0)).toBe(false);
      await p.request("ackDelivery", ack(current)); await pending; expect(settled).toBe(true);
      p.session.onDriverNotice?.({ code: "degraded" }, 2);
      const notice = p.delivery();
      expect(notice).toMatchObject({ event: "driver.notice", payload: { code: "degraded" }, accountId: binding.accountId });
      expect(notice.deliveryId).not.toBe(current.deliveryId);
      await p.request("ackDelivery", ack(notice));
    } finally { await p.endpoint.close(); }
  });
});
