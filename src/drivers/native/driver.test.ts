import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { afterEach, expect, it, vi } from "vitest";
import { QQ_RUNTIME_TIMEOUTS, validateDriverDelivery, validateDriverStatus, validateInvokeResult,
  type QqSendRequestV1 } from "../../contract";
import { OperationRouter } from "../../core/capability/router";
import { DriverManager } from "../../core/driver/manager";
import { DriverUnavailableError } from "../../core/driver/types";
import { EventBus } from "../../core/event/bus";
import { OneBotDriver, type OneBotEvent } from "../onebot/driver";
import { ONEBOT_WS_PATH } from "../../onebot/onebot-reverse-ws";
import type { NativeBackend, NativeMessageEvent, NativeSendReceipt, NativeSendRequest } from "./backend";
import { NativeDriver, type NativeEvent } from "./driver";

const account = "10001", peer = "10002";
const incoming: NativeMessageEvent = { accountId: account, peerId: peer, messageId: "msg_7", text: "你好", timestampMs: 1234 };

// Test-only backend. Tests drive acceptance, receipts and disconnect independently without a QQ process.
class SyntheticNativeBackend implements NativeBackend {
  private online = false;
  message?: (message: NativeMessageEvent) => Promise<void>;
  receipt?: (receipt: NativeSendReceipt) => void;
  disconnect?: () => void;
  start = vi.fn(async () => { this.online = true; return { accountId: account }; });
  stop = vi.fn(async () => { this.online = false; });
  sendPrivateText = vi.fn(async (request: NativeSendRequest) => {
    if (!this.online) throw new Error("Synthetic backend offline");
    return { submissionId: "sub_" + request.operationId };
  });

  onMessage(listener: NonNullable<typeof this.message>) { this.message = listener; return () => { this.message = undefined; }; }
  onSendReceipt(listener: NonNullable<typeof this.receipt>) { this.receipt = listener; return () => { this.receipt = undefined; }; }
  onDisconnect(listener: () => void) {
    const notify = () => {
      if (this.disconnect === notify) this.online = false;
      listener();
    };
    this.disconnect = notify;
    return () => { this.disconnect = undefined; };
  }
}

function request(operationId: string, changes: Partial<QqSendRequestV1> = {}) {
  const input: QqSendRequestV1 = { selfId: account, runtimeEpoch: 4, connectionEpoch: 1, conversation: { type: "private", peerId: peer },
    parts: [{ kind: "text", text: "hello" }], operationId, ...changes };
  return { accountId: account, driverId: "native", capabilityId: "messaging", capabilityVersion: 1, operation: "send", input } as const;
}

function success(operationId: string, messageId = "msg_42"): NativeSendReceipt {
  return { operationId, submissionId: "sub_" + operationId, success: true, messageId };
}

function fixture() {
  const dispatch = vi.fn((_event: NativeEvent | OneBotEvent, _deliveryId: string) => "handled" as const);
  const bus = new EventBus(dispatch);
  const backend = new SyntheticNativeBackend();
  const manager = new DriverManager(), router = new OperationRouter(manager);
  const driver = new NativeDriver(backend, { expectedAccountId: account, configRevision: 5, runtimeEpoch: 4,
    allowedPrivateUserIds: [peer] }, bus.register("native", account));
  manager.register(driver);
  const send = (id: string, changes?: Partial<QqSendRequestV1>) => router.invoke(request(id, changes));
  return { driver, bus, backend, manager, router, dispatch, send, start: () => manager.startDriver("native"), stop: () => manager.stopDriver("native") };
}

afterEach(() => vi.useRealTimers());

it("requires the confirmed identity, rolls back mismatched startup, then allows a fresh start", async () => {
  const f = fixture();
  f.backend.start.mockImplementationOnce(async () => {
    await f.backend.message!(incoming);
    return { accountId: "wrong" };
  });
  await expect(f.start()).rejects.toThrow("account mismatch");
  expect(f.backend.stop).toHaveBeenCalledOnce();
  expect(f.backend.message).toBeUndefined();
  expect(f.dispatch).not.toHaveBeenCalled();
  expect(f.manager.getStatus("native")?.available).toBe(false);
  expect(await f.send("op")).toMatchObject({ error: { code: "unavailable" } });
  const status = await f.start();
  expect(validateDriverStatus(status.details)).toBe(true);
  expect(status.details).toEqual({ driverId: "native", accountId: account, available: true, connectionEpoch: 2 });
  await f.stop();
});

it("rejects a disconnect racing identity confirmation", async () => {
  const f = fixture();
  f.backend.start.mockImplementationOnce(async () => {
    f.backend.disconnect!();
    return { accountId: account };
  });
  await expect(f.start()).rejects.toThrow();
  expect(f.manager.getStatus("native")?.available).toBe(false);
  expect(f.backend.stop).toHaveBeenCalledOnce();
});

it.each(["disconnect", "timeout"])("unblocks a queued stop on %s while identity is pending", async cause => {
  vi.useFakeTimers();
  const f = fixture();
  let confirm!: (identity: { accountId: string }) => void;
  f.backend.start.mockImplementationOnce(() => new Promise(resolve => { confirm = resolve; }));
  const results = Promise.allSettled([f.start(), f.stop()]);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.backend.start).toHaveBeenCalledOnce();
  expect(f.backend.stop).not.toHaveBeenCalled();

  if (cause === "disconnect") f.backend.disconnect!();
  await vi.advanceTimersByTimeAsync(cause === "disconnect" ? 0 : QQ_RUNTIME_TIMEOUTS.controlMs);
  expect(f.backend.stop).toHaveBeenCalled();
  expect(await results).toEqual([
    { status: "rejected", reason: expect.any(DriverUnavailableError) },
    { status: "fulfilled", value: undefined },
  ]);
  expect(f.backend.message).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);

  await f.start();
  confirm({ accountId: "wrong" });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.manager.getStatus("native")?.details).toMatchObject({ available: true, connectionEpoch: 2 });
  await f.backend.message!(incoming);
  expect(f.dispatch).toHaveBeenCalledOnce();
  await f.stop();
});

it("maps allowed private text into a valid API 1.1 delivery and deduplicates redelivery", async () => {
  const f = fixture();
  await f.start();
  await f.backend.message!({ ...incoming, accountId: "wrong" });
  await f.backend.message!({ ...incoming, peerId: "unlisted" });
  await f.backend.message!({ ...incoming, messageId: "/" });
  await f.backend.message!(incoming);
  await f.backend.message!({ ...incoming });
  expect(f.dispatch).toHaveBeenCalledOnce();
  const [event, deliveryId] = f.dispatch.mock.calls[0];
  expect(validateDriverDelivery({ ...event, deliveryId })).toBe(true);
  expect(event).toEqual({ eventId: expect.any(String), driverId: "native", accountId: account, event: "message.received",
    timestamp: 1234, connectionEpoch: 1, payload: { eventId: event.eventId, selfId: account, connectionEpoch: 1,
      backendMessageId: "msg_7", senderId: peer, configRevision: 5, timestampMs: 1234, text: "你好", conversation: { type: "private", peerId: peer } } });
  await f.stop();
});

it("checks account, peer, epochs and private single-text scope before submission", async () => {
  const f = fixture();
  await f.start();
  expect(await f.send("op", { selfId: "wrong" })).toMatchObject({ error: { code: "unauthorized" } });
  expect(await f.send("op", { conversation: { type: "private", peerId: "wrong" } })).toMatchObject({ error: { code: "unauthorized" } });
  for (const change of [{ runtimeEpoch: 3 }, { connectionEpoch: 2 }]) {
    expect(await f.send("op", change)).toMatchObject({ error: { code: "unavailable" } });
  }
  const unsupported: Partial<QqSendRequestV1>[] = [{ conversation: { type: "group", groupId: peer } }, { replyContext: { messageId: "m" } },
    { parts: [{ kind: "image", mediaId: "handle" }] }, { parts: [{ kind: "text", text: "a" }, { kind: "text", text: "b" }] }];
  for (const change of unsupported) expect(await f.send("op", change)).toMatchObject({ error: { code: "invalid-input" } });
  expect(f.backend.sendPrivateText).not.toHaveBeenCalled();
  await f.stop();
});

it("requires both acceptance and a matching receipt and correlates concurrent sends out of order", async () => {
  const f = fixture();
  await f.start();
  const a = f.send("a"), b = f.send("b");
  let settled = false;
  void a.then(() => { settled = true; });
  await Promise.resolve();
  expect(f.backend.sendPrivateText).toHaveBeenNthCalledWith(1, { operationId: "a", connectionEpoch: 1, peerId: peer, text: "hello" });
  f.backend.receipt!({ ...success("a"), submissionId: "sub_b" });
  f.backend.receipt!(success("b", "msg_b"));
  f.backend.receipt!(success("b", "duplicate"));
  expect(await b).toMatchObject({ value: { outcome: "sent", parts: [{ messageId: "msg_b" }] } });
  expect(settled).toBe(false);
  f.backend.receipt!(success("a", "msg_a"));
  const result = await a;
  expect(validateInvokeResult(result, request("a"))).toBe(true);
  expect(result).toMatchObject({ value: { parts: [{ messageId: "msg_a" }] } });
  expect(await f.send("a")).toMatchObject({ value: { outcome: "failed" } });
  expect(f.backend.sendPrivateText).toHaveBeenCalledTimes(2);
  await f.stop();
});

it("handles a synchronous receipt before acceptance and rejects a duplicate in-flight operation", async () => {
  const f = fixture();
  await f.start();
  let accept!: (result: { submissionId: string }) => void;
  f.backend.sendPrivateText.mockImplementationOnce(() => {
    f.backend.receipt!({ ...success("op", "wrong"), submissionId: "unrelated" });
    f.backend.receipt!(success("op"));
    return new Promise(resolve => { accept = resolve; });
  });
  const send = f.send("op");
  let settled = false;
  void send.then(() => { settled = true; });
  expect(await f.send("op")).toMatchObject({ value: { outcome: "failed" } });
  expect(settled).toBe(false);
  accept({ submissionId: "sub_op" });
  expect(await send).toMatchObject({ value: { outcome: "sent", parts: [{ messageId: "msg_42" }] } });
  expect(f.backend.sendPrivateText).toHaveBeenCalledOnce();
  await f.stop();
});

it("does not settle ambiguous or recycled submission IDs as successful", async () => {
  const f = fixture();
  await f.start();
  f.backend.sendPrivateText.mockResolvedValue({ submissionId: "collision" });
  const results = await Promise.all([f.send("a"), f.send("b")]);
  for (const result of results) expect(result).toMatchObject({ value: { outcome: "unknown" } });
  f.backend.receipt!({ ...success("b"), submissionId: "collision" });
  expect(await f.send("c")).toMatchObject({ value: { outcome: "unknown" } });
  expect(f.backend.sendPrivateText).toHaveBeenCalledTimes(3);
  await f.stop();
});

it("distinguishes definitive failure, malformed success and an uncertain submission error", async () => {
  const f = fixture();
  await f.start();
  const fail = f.send("fail");
  f.backend.receipt!({ operationId: "fail", submissionId: "sub_fail", success: false });
  expect(await fail).toMatchObject({ value: { outcome: "failed", parts: [{ errorCode: "rejected" }] } });
  const invalid = f.send("invalid");
  f.backend.receipt!(success("invalid", "/"));
  expect(await invalid).toMatchObject({ value: { outcome: "unknown" } });
  f.backend.sendPrivateText.mockRejectedValueOnce(new Error("transport lost after dispatch"));
  expect(await f.send("error")).toMatchObject({ value: { outcome: "unknown" } });
  expect(f.backend.sendPrivateText).toHaveBeenCalledTimes(3);
  await f.stop();
});

it.each(["submission", "receipt"])("times out during %s and ignores late completion without retry", async phase => {
  vi.useFakeTimers();
  const f = fixture();
  await f.start();
  let accept: ((result: { submissionId: string }) => void) | undefined;
  if (phase === "submission") f.backend.sendPrivateText.mockImplementationOnce(() => new Promise(resolve => { accept = resolve; }));
  const send = f.send("late");
  await vi.advanceTimersByTimeAsync(QQ_RUNTIME_TIMEOUTS.sendBudgetMs);
  expect(await send).toMatchObject({ value: { outcome: "unknown", parts: [{ errorCode: "timeout" }] } });
  accept?.({ submissionId: "sub_late" });
  f.backend.receipt!(success("late"));
  expect(await f.send("late")).toMatchObject({ value: { outcome: "failed" } });
  expect(f.backend.sendPrivateText).toHaveBeenCalledOnce();
  await f.stop();
});

it("quiesces new traffic while still settling a previously submitted send", async () => {
  const f = fixture();
  await f.start();
  const inFlight = f.send("accepted");
  await f.manager.quiesceDriver("native");
  await f.backend.message!(incoming);
  expect(f.dispatch).not.toHaveBeenCalled();
  expect(await f.send("new")).toMatchObject({ error: { code: "unavailable" } });
  f.backend.receipt!(success("accepted"));
  expect(await inFlight).toMatchObject({ value: { outcome: "sent" } });
  expect(f.backend.sendPrivateText).toHaveBeenCalledOnce();
  await f.stop();
});

it("invalidates old callbacks and never resubmits uncertain work across disconnect and restart", async () => {
  const f = fixture();
  await f.start();
  const oldReceipt = f.backend.receipt!, oldMessage = f.backend.message!, oldDisconnect = f.backend.disconnect!;
  const send = f.send("lost");
  oldDisconnect();
  expect(await send).toMatchObject({ value: { outcome: "unknown", parts: [{ errorCode: "disconnected" }] } });
  expect(f.manager.capabilities.list()[0].available).toBe(false);
  await f.stop();
  await f.start();
  const epoch = { connectionEpoch: 2 };
  expect(await f.send("lost", epoch)).toMatchObject({ value: { outcome: "failed" } });
  const next = f.send("next", epoch);
  oldDisconnect();
  await oldMessage(incoming);
  oldReceipt(success("next", "stale"));
  expect(f.dispatch).not.toHaveBeenCalled();
  f.backend.receipt!(success("next", "fresh"));
  expect(await next).toMatchObject({ value: { parts: [{ messageId: "fresh" }] } });
  expect(f.backend.sendPrivateText).toHaveBeenCalledTimes(2);
  await f.stop();
});

it("routes alongside a connected loopback OneBot driver and stops either driver independently", async () => {
  const f = fixture();
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
  const port = (listener.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => listener.close(err => err ? reject(err) : resolve()));
  const token = randomUUID();
  const onebot = new OneBotDriver({ config: { expectedSelfId: account, configRevision: 5, listen: { host: "127.0.0.1", port },
    allowedPrivateUserIds: [peer], allowedGroupIds: [], groupRequireMention: true }, runtimeEpoch: 4, accessToken: token },
    f.bus.register("onebot", account));
  f.manager.register(onebot);
  let socket: WebSocket | undefined;
  try {
    await f.manager.startDriver("onebot");
    socket = new WebSocket(`ws://127.0.0.1:${port}${ONEBOT_WS_PATH}`, { headers: { Authorization: "Bearer " + token, "X-Self-ID": account } });
    socket.on("message", raw => {
      const { echo, action } = JSON.parse(raw.toString());
      const data = action === "get_login_info" ? { user_id: account } : { message_id: 7001 };
      socket!.send(JSON.stringify({ echo, status: "ok", retcode: 0, data }));
    });
    await vi.waitFor(() => expect(f.manager.getStatus("onebot")?.available).toBe(true));
    await f.start();
    expect(f.manager.capabilities.list("messaging").map(c => [c.driverId, c.available]).sort()).toEqual([["native", true], ["onebot", true]]);
    expect(await f.router.invoke({ ...request("both"), driverId: undefined })).toMatchObject({ error: { code: "conflict" } });
    const interrupted = f.send("stop");
    await f.stop();
    expect(await interrupted).toMatchObject({ value: { outcome: "unknown" } });
    expect(await f.router.invoke({ ...request("one"), driverId: "onebot" })).toMatchObject({ value: { outcome: "sent", parts: [{ messageId: "7001" }] } });
    await f.start();
    await f.manager.stopDriver("onebot");
    const next = f.send("native", { connectionEpoch: 2 });
    f.backend.receipt!(success("native"));
    expect(await next).toMatchObject({ value: { outcome: "sent" } });
  } finally {
    socket?.terminate();
    await f.manager.stopDriver("onebot");
    await f.stop();
  }
});
