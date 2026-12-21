import { afterEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket, WebSocketServer } from "ws";
import nacl from "tweetnacl";
import {
  createDaemonChannel,
  exportPublicKey,
  generateKeyPair,
  type EncryptedChannel,
  type Transport,
} from "@getpaseo/relay/e2ee";
import { RemoteClient } from "../src/shared/RemoteClient";
import { toHex } from "../src/shared/remoteIdentity";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline)
      throw new Error("Local encrypted transport did not settle");
    await delay(5);
  }
}
async function fixture({ authenticate = true } = {}) {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  cleanup.push(() => {
    for (const ws of server.clients) ws.terminate();
    server.close();
  });
  const key = generateKeyPair();
  const calls: any[] = [],
    delivered: any[] = [],
    snapshots: any[] = [],
    statuses: string[] = [];
  let connections = 0,
    ready = 0,
    challengeAnswered = false,
    blackhole = false,
    holdSubscription = false;
  let peer!: EncryptedChannel;
  const send = (value: unknown) => peer.send(JSON.stringify(value));
  const snapshot = (sessionId: string) => ({
    session: { id: sessionId, messages: [] },
    hostEpoch: "epoch",
    seq: 1,
  });
  server.on("connection", (ws) => {
    connections++;
    const transport: Transport = {
      send: (data) => ws.send(data),
      close: () => ws.close(),
      onmessage: null,
      onclose: null,
      onerror: null,
    };
    ws.on("message", (data, binary) =>
      transport.onmessage?.({
        data: binary ? Uint8Array.from(data as Buffer).buffer : data.toString(),
        isBinary: binary,
      }),
    );
    ws.on("close", () => transport.onclose?.(1000, "closed"));
    void createDaemonChannel(transport, key, {
      onmessage: (raw) => {
        const value = JSON.parse(
          typeof raw === "string" ? raw : new TextDecoder().decode(raw),
        );
        if (value.type === "authenticate") {
          challengeAnswered = true;
          if (authenticate) void send({ type: "authenticated" });
          return;
        }
        calls.push(value);
        if (
          blackhole ||
          (holdSubscription && value.request.method === "session.subscribe")
        )
          return;
        void send({
          type: "response",
          id: value.id,
          result:
            value.request.method === "session.subscribe"
              ? snapshot(value.request.params.sessionId)
              : [],
        });
      },
    }).then((channel) => {
      peer = channel;
      return send({ type: "challenge", nonce: "nonce" });
    });
  });
  const remote = new RemoteClient({
    cloud: {
      relay: async () => `ws://127.0.0.1:${(server.address() as any).port}`,
    } as any,
    host: {
      id: randomUUID(),
      publicKey: exportPublicKey(key.publicKey),
    } as any,
    phoneId: randomUUID(),
    secretKey: toHex(nacl.sign.keyPair().secretKey),
    uuid: randomUUID,
    socket: (url) => {
      const ws = new WebSocket(url);
      ws.binaryType = "arraybuffer";
      return ws as any;
    },
    status: (value) => statuses.push(value),
    ready: () => {
      ready++;
    },
    snapshot: (value) => snapshots.push(value),
    events: (batch) => delivered.push(...batch),
  });
  cleanup.push(() => remote.close());
  await remote.connect();
  await until(() => (authenticate ? ready === 1 : challengeAnswered));
  return {
    remote,
    calls,
    delivered,
    snapshots,
    statuses,
    send,
    snapshot,
    get connections() {
      return connections;
    },
    get ready() {
      return ready;
    },
    blackhole: (value: boolean) => {
      blackhole = value;
    },
    holdSubscription: () => {
      holdSubscription = true;
    },
  };
}
it("does not admit RPC between the encryption handshake and phone authentication", async () => {
  const f = await fixture({ authenticate: false });
  await expect(
    f.remote.request({ method: "workspace.list", params: {} }),
  ).rejects.toThrow("尚未连接");
  expect(f.calls).toEqual([]);
});
it("drops old-session deltas while a new subscription is awaiting its snapshot", async () => {
  const f = await fixture(),
    a = randomUUID(),
    b = randomUUID();
  await f.remote.request({
    method: "session.subscribe",
    params: { sessionId: a },
  });
  f.holdSubscription();
  const next = f.remote.request({
    method: "session.subscribe",
    params: { sessionId: b },
  });
  // If a preceding assertion fails under fault injection, teardown still
  // rejects this in-flight request without creating an unhandled rejection.
  void next.catch(() => {});
  await until(() => f.calls.some((c) => c.request.params.sessionId === b));
  await f.send({
    type: "events",
    batch: [
      {
        sessionId: a,
        hostEpoch: "epoch",
        seq: 2,
        event: { type: "message_delta", delta: "old conversation" },
      },
    ],
  });
  await f.remote.request({ method: "workspace.list", params: {} });
  expect(f.delivered).toEqual([]);
  const request = f.calls.find((c) => c.request.params.sessionId === b);
  await f.send({ type: "response", id: request.id, result: f.snapshot(b) });
  await next;
  await f.send({
    type: "events",
    batch: [
      {
        sessionId: b,
        hostEpoch: "epoch",
        seq: 2,
        event: { type: "message_delta", delta: "new conversation" },
      },
    ],
  });
  await f.remote.request({ method: "workspace.list", params: {} });
  expect(f.delivered.map((e) => e.sessionId)).toEqual([b]);
});
it("recycles a silently dead OPEN socket using a read-only probe without replaying an uncertain turn", async () => {
  // Fake only deadlines, never the actual WebSocket or encryption machinery.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const f = await fixture();
  f.blackhole(true);
  const uncertain = f.remote
    .request({
      method: "turn.send",
      params: {
        sessionId: randomUUID(),
        commandId: randomUUID(),
        prompt: "execute exactly once",
      },
    })
    .catch((error) => error);
  await until(() => f.calls.some((c) => c.request.method === "turn.send"));
  await vi.advanceTimersByTimeAsync(20000);
  await until(() => f.calls.some((c) => c.request.method === "workspace.list"));
  f.blackhole(false);
  await vi.advanceTimersByTimeAsync(10000);
  await until(() => f.ready === 2);
  expect(await uncertain).toBeInstanceOf(Error);
  expect(f.connections).toBe(2);
  expect(f.calls.filter((c) => c.request.method === "turn.send")).toHaveLength(
    1,
  );
  expect(f.calls.filter((c) => c.request.method === "turn.abort")).toHaveLength(
    0,
  );
  f.remote.suspend();
  await vi.advanceTimersByTimeAsync(120000);
  expect(f.connections).toBe(2);
  expect(f.remote.resume()).toBe(true);
  await until(() => f.ready === 3);
});
