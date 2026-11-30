import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { QqOneBotSession } from "./session";
import { validateInboundMessage, type QqInboundMessageV1 } from "../contract";

// Test-only synthetic peer: no configurable endpoint, real accounts, persistence,
// platform adapter, or outbound platform calls. Unknown operations return unsupported.
const SELF = "10001";
const PEER = "10002";

async function reserveLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  return port;
}

it("exchanges synthetic messages through a separate loopback peer across reconnect", async () => {
  const inbox: QqInboundMessageV1[] = [];
  const outbound: unknown[] = [];
  const token = randomUUID();
  const session = new QqOneBotSession({
    config: {
      configRevision: 1, listen: { host: "127.0.0.1", port: await reserveLoopbackPort() },
      expectedSelfId: SELF, allowedPrivateUserIds: [PEER], allowedGroupIds: [],
      groupRequireMention: true,
    },
    accessToken: token, runtimeEpoch: 1, sendDelayMs: 0,
    onInbound: message => { inbox.push(message); },
  });
  const sockets: WebSocket[] = [];
  let messageId = 7000;
  const connect = async () => {
    const url = new URL(session.info!.url);
    if (url.protocol !== "ws:" || url.hostname !== "127.0.0.1") throw Error("Synthetic peer requires loopback");
    const socket = new WebSocket(url, { headers: { Authorization: "Bearer " + token, "X-Self-ID": SELF } });
    sockets.push(socket);
    socket.on("message", raw => {
      const req = JSON.parse(raw.toString());
      const reply = (data: unknown) => socket.send(JSON.stringify({ echo: req.echo, status: "ok", retcode: 0, data }));
      if (req.action === "get_login_info") reply({ user_id: SELF, nickname: "Synthetic fixture" });
      else if (req.action === "send_private_msg" && String(req.params?.user_id) === PEER) {
        outbound.push(req.params.message);
        reply({ message_id: ++messageId });
      } else socket.send(JSON.stringify({ echo: req.echo, status: "failed", retcode: 1404, data: null }));
    });
    await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
    await vi.waitFor(() => expect(session.getStatus().phase).toBe("running"));
    return socket;
  };
  const receive = (socket: WebSocket, id: number, message: unknown) => socket.send(JSON.stringify({
    post_type: "message", self_id: SELF, user_id: PEER, message_type: "private",
    message_id: id, time: 1700000000, message,
  }));
  const send = (epoch: number, text: string) => session.send({
    operationId: "op_" + randomUUID(), runtimeEpoch: 1, connectionEpoch: epoch,
    selfId: SELF, conversation: { type: "private", peerId: PEER },
    parts: [{ kind: "text", text }],
  });
  try {
    await session.start();
    const first = await connect();
    receive(first, 100, "Synthetic plain text");
    receive(first, 101, [{ type: "text", data: { text: "Synthetic structured text" } }]);
    await vi.waitFor(() => expect(inbox.map(m => m.text)).toEqual(["Synthetic plain text", "Synthetic structured text"]));
    expect(inbox.every(validateInboundMessage)).toBe(true);
    expect((await send(1, "Synthetic reply")).outcome).toBe("sent");
    expect(outbound).toEqual([[{ type: "text", data: { text: "Synthetic reply" } }]]);
    first.close();
    await vi.waitFor(() => expect(session.getStatus().phase).toBe("waiting-backend"));
    const second = await connect();
    receive(second, 102, "Synthetic reconnect");
    await vi.waitFor(() => expect(inbox.at(-1)?.text).toBe("Synthetic reconnect"));
    expect((await send(2, "Synthetic reply after reconnect")).outcome).toBe("sent");
    expect(outbound).toHaveLength(2);
  } finally {
    for (const socket of sockets) socket.terminate();
    await session.stop();
  }
});
