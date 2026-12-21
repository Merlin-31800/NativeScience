import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { EncryptedChannel, type Transport } from "@getpaseo/relay/e2ee";
import nacl from "tweetnacl";
import { RemoteBridge } from "../src/main/remote/RemoteBridge";
import { encodeRemoteReply } from "../src/main/remote/remoteReply";
import { RemoteClient } from "../src/shared/RemoteClient";
import { toHex } from "../src/shared/remoteIdentity";
import type { HostEventEnvelope } from "../src/shared/agentHostProtocol";

const create = vi.hoisted(() => vi.fn());
vi.mock("@getpaseo/relay/e2ee", async (actual) => ({
  ...(await actual<typeof import("@getpaseo/relay/e2ee")>()),
  createClientChannel: create,
}));

// The relay measures ciphertext, including NaCl nonce/tag and Base64.
const channel = new EncryptedChannel(
  { send() {}, close() {}, onmessage: null, onclose: null, onerror: null },
  new Uint8Array(32),
);
const huge = "界".repeat(525000);
const subscribe = {
  method: "session.subscribe",
  params: { sessionId: "a" },
} as const;
const snapshot = {
  session: { id: "a", workspacePath: process.cwd(), messages: [] },
  hostEpoch: "epoch",
  seq: 1,
};
const delta: HostEventEnvelope = {
  sessionId: "a",
  hostEpoch: "epoch",
  seq: 2,
  event: { type: "message_delta", delta: huge },
};

it("admits the exact 2 MiB encrypted boundary and bounds even oversized errors", async () => {
  const reply = { type: "response", id: randomUUID(), result: "界" } as const;
  const exact = {
    ...reply,
    result:
      reply.result +
      "a".repeat(1572824 - Buffer.byteLength(JSON.stringify(reply))),
  };
  const wire = encodeRemoteReply(exact, channel, false)!;
  expect(channel.outboundWireByteLength(wire)).toBe(2 * 1024 * 1024);
  expect(wire).toBe(JSON.stringify(exact));
  expect(() =>
    encodeRemoteReply({ ...exact, result: exact.result + "x" }, channel, false),
  ).toThrow(expect.objectContaining({ code: "PAYLOAD_TOO_LARGE" }));
  for (const id of [reply.id, huge]) {
    const error = encodeRemoteReply(
      { type: "response", id, error: { code: "FAILED", message: huge } },
      channel,
      false,
    )!;
    expect(JSON.parse(error)).toMatchObject({
      id: id === reply.id ? reply.id : "",
      error: { code: "PAYLOAD_TOO_LARGE" },
    });
    expect(channel.outboundWireByteLength(error)).toBeLessThan(1024);
  }
});

it("reports the original request ID, releases the failed bridge subscription and allows retry", async () => {
  const sent: any[] = [];
  let publish!: (batch: HostEventEnvelope[]) => void;
  const call = vi.fn(async (method: string) =>
    method === "session.get"
      ? snapshot.session
      : { ...snapshot, content: huge },
  );
  const bridge = new RemoteBridge(
    {
      ensureStarted: async () => {},
      call: call as any,
      subscribeEvents(listener) {
        publish = listener;
        return () => {};
      },
    },
    () => [process.cwd()],
    (reply) => sent.push(JSON.parse(encodeRemoteReply(reply, channel, true)!)),
  );
  const id = randomUUID();
  await bridge.receive({ version: 1, id, request: subscribe });
  publish([delta]);
  expect(sent).toEqual([
    expect.objectContaining({
      id,
      error: expect.objectContaining({ code: "PAYLOAD_TOO_LARGE" }),
    }),
  ]);
  call
    .mockResolvedValueOnce(snapshot.session)
    .mockResolvedValueOnce(snapshot as any);
  await bridge.receive({ version: 1, id: randomUUID(), request: subscribe });
  expect(sent.at(-1)).toMatchObject({ result: snapshot });
  bridge.close();
});

it("requires resync of a whole oversize batch, with a disconnect fallback for old phones", async () => {
  const batch = [
    delta,
    {
      ...delta,
      seq: 3,
      event: { type: "status_change", status: "idle" } as const,
    },
  ];
  const reply = {
    type: "events",
    subscriptionId: randomUUID(),
    batch,
  } as const;
  expect(encodeRemoteReply(reply, channel, false)).toBeUndefined();
  expect(JSON.parse(encodeRemoteReply(reply, channel, true)!)).toEqual({
    type: "syncRequired",
    sessionId: "a",
    subscriptionId: reply.subscriptionId,
  });
});

let client: RemoteClient | undefined;
afterEach(() => {
  client?.close();
  client = undefined;
  vi.useRealTimers();
});

async function fixture(boundedReplies = true) {
  vi.useFakeTimers();
  const sent: any[] = [];
  const syncRequired = vi.fn(),
    events = vi.fn(),
    status = vi.fn();
  let deliver!: (message: unknown) => void;
  let dropped!: () => void;
  create.mockImplementation(async (_transport, _key, listeners) => {
    deliver = (message) => listeners.onmessage(JSON.stringify(message));
    return {
      isOpen: () => true,
      send: async (data: string) => {
        sent.push(JSON.parse(data));
      },
    };
  });
  const remote = new RemoteClient({
    cloud: { relay: async () => "unused" } as any,
    host: { id: "host" } as any,
    phoneId: "phone",
    secretKey: toHex(nacl.sign.keyPair().secretKey),
    uuid: randomUUID,
    status,
    syncRequired,
    events,
    snapshot() {},
    ready() {},
    socket: () => ({
      readyState: 1,
      send() {},
      close() {},
      addEventListener(type, listener) {
        if (type === "open") listener({});
        if (type === "close") dropped = () => listener({});
      },
    }),
  });
  client = remote;
  const authenticate = (modern = boundedReplies) => {
    deliver({
      type: "challenge",
      nonce: "test",
      ...(modern && { boundedReplies: true }),
    });
    deliver({ type: "authenticated" });
  };
  await remote.connect();
  authenticate();
  return {
    remote,
    syncRequired,
    events,
    status,
    sent,
    deliver: (value: unknown) => deliver(value),
    respond: (result: unknown) =>
      deliver({ type: "response", id: sent.at(-1).id, result }),
    async disconnectDuringSync(modern = boundedReplies) {
      const pending = remote.request(subscribe).catch((err) => err);
      dropped();
      expect(await pending).toBeInstanceOf(Error);
      await vi.advanceTimersByTimeAsync(1000);
      authenticate(modern);
    },
  };
}

it("invalidates a matched stream once and holds mutations until a successful snapshot", async () => {
  const f = await fixture();
  expect(f.sent[0]).toMatchObject({ type: "authenticate", syncRequired: true });
  const opening = f.remote.request(subscribe);
  f.respond(snapshot);
  await opening;
  const reset = { type: "syncRequired", sessionId: "a" };
  f.deliver({ ...reset, subscriptionId: "stale" });
  expect(f.syncRequired).not.toHaveBeenCalled();
  f.deliver(reset);
  f.deliver(reset);
  f.deliver({ type: "events", batch: [delta] });
  expect(f.events).not.toHaveBeenCalled();
  expect(f.syncRequired).toHaveBeenCalledExactlyOnceWith("a");
  const retry = f.remote.request(subscribe);
  f.deliver({
    type: "response",
    id: f.sent.at(-1).id,
    error: { code: "PAYLOAD_TOO_LARGE", message: "Too large" },
  });
  await expect(retry).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
  const abort = { method: "turn.abort", params: { sessionId: "a" } } as const;
  await expect(f.remote.request(abort)).rejects.toMatchObject({
    code: "SYNC_INTERRUPTED",
  });
  const retry2 = f.remote.request(subscribe);
  f.respond({ ...snapshot, seq: 3 });
  await retry2;
  const accepted = f.remote.request(abort);
  f.respond(true);
  expect(await accepted).toBe(true);
  expect(f.status).toHaveBeenLastCalledWith("connected");
});

it("stops repeated legacy snapshot disconnects, leaves other reads available and lets the user retry", async () => {
  const f = await fixture(false);
  expect(f.sent[0]).not.toHaveProperty("syncRequired");
  await f.disconnectDuringSync();
  await f.disconnectDuringSync();
  const count = f.sent.length;
  await expect(f.remote.request(subscribe)).rejects.toMatchObject({
    code: "SYNC_INTERRUPTED",
  });
  expect(f.sent).toHaveLength(count);
  const list = f.remote.request({ method: "workspace.list", params: {} });
  f.respond([]);
  await list;
  const manual = f.remote.request(subscribe);
  f.respond(snapshot);
  expect(await manual).toEqual(snapshot);
});

it("does not pause modern subscriptions or reconnect after a bounded health check error", async () => {
  const f = await fixture();
  await f.disconnectDuringSync();
  await f.disconnectDuringSync();
  const retry = f.remote.request(subscribe);
  f.respond(snapshot);
  expect(await retry).toEqual(snapshot);
  await vi.advanceTimersByTimeAsync(20000);
  expect(f.sent.at(-1).request.method).toBe("workspace.list");
  f.deliver({
    type: "response",
    id: f.sent.at(-1).id,
    error: { code: "PAYLOAD_TOO_LARGE", message: "Too large" },
  });
  await vi.advanceTimersByTimeAsync(20000);
  expect(
    f.sent.filter((v) => v.request?.method === "workspace.list"),
  ).toHaveLength(2);
});

it("recovers a brief legacy outage and discards old strikes after a snapshot or host upgrade", async () => {
  const f = await fixture(false);
  await f.disconnectDuringSync();
  const recovered = f.remote.request(subscribe);
  f.respond(snapshot);
  await expect(recovered).resolves.toEqual(snapshot);
  await f.disconnectDuringSync();
  await f.disconnectDuringSync(true);
  const upgraded = f.remote.request(subscribe);
  f.respond(snapshot);
  await expect(upgraded).resolves.toEqual(snapshot);
});

it("holds only the affected session after an oversized initial snapshot", async () => {
  const f = await fixture();
  const pending = f.remote.request(subscribe);
  f.deliver({
    type: "response",
    id: f.sent.at(-1).id,
    error: { code: "PAYLOAD_TOO_LARGE", message: "Too large" },
  });
  await expect(pending).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
  const sent = f.sent.length;
  for (const request of [
    {
      method: "turn.send",
      params: { sessionId: "a", prompt: "test", commandId: randomUUID() },
    },
    { method: "turn.abort", params: { sessionId: "a" } },
    {
      method: "approval.respond",
      params: { sessionId: "a", requestId: "approve", approved: true },
    },
  ] as const) {
    await expect(f.remote.request(request)).rejects.toMatchObject({
      code: "SYNC_INTERRUPTED",
    });
  }
  expect(f.sent).toHaveLength(sent);
  const other = f.remote.request({
    method: "turn.abort",
    params: { sessionId: "b" },
  });
  f.respond(true);
  await expect(other).resolves.toBe(true);
});

it("uses the real encrypted wire length for Unicode and does not leak plaintext via resync", async () => {
  const relay = await vi.importActual<typeof import("@getpaseo/relay/e2ee")>(
    "@getpaseo/relay/e2ee",
  );
  const keys = relay.generateKeyPair();
  const frames: string[] = [];
  const link = (destination: () => Transport): Transport => ({
    send(data) {
      queueMicrotask(() =>
        destination().onmessage?.({ data, isBinary: typeof data !== "string" }),
      );
    },
    close() {},
    onmessage: null,
    onclose: null,
    onerror: null,
  });
  const upstream = link(() => downstream);
  const downstream = link(() => upstream);
  const open = relay.createDaemonChannel(upstream, keys);
  const received: any[] = [];
  const phone = await relay.createClientChannel(
    downstream,
    relay.exportPublicKey(keys.publicKey),
    {
      onmessage(data) {
        received.push(JSON.parse(data as string));
      },
    },
  );
  const computer = await open;
  const forward = upstream.send;
  upstream.send = (data) => {
    frames.push(data as string);
    return forward(data);
  };
  const reply = { type: "response", id: randomUUID(), result: "界" } as const;
  const exact = {
    ...reply,
    result:
      reply.result +
      "a".repeat(1572824 - Buffer.byteLength(JSON.stringify(reply))),
  };
  await computer.send(encodeRemoteReply(exact, computer, true)!);
  await computer.send(
    encodeRemoteReply({ type: "events", batch: [delta] }, computer, true)!,
  );
  expect(Buffer.byteLength(frames[0])).toBe(2 * 1024 * 1024);
  expect(frames[1]).not.toContain("syncRequired");
  expect(frames[1].length).toBeLessThan(1024);
  expect(received).toEqual([exact, { type: "syncRequired", sessionId: "a" }]);
  phone.close();
  computer.close();
});
