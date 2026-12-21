import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { RemoteClient } from "../src/shared/RemoteClient";

const channels = vi.hoisted(
  () =>
    [] as Array<{
      calls: any[];
      deliver(reply: unknown): void;
    }>,
);
vi.mock("@getpaseo/relay/e2ee", () => ({
  createClientChannel: async (
    _transport: unknown,
    _publicKey: string,
    callbacks: any,
  ) => {
    const calls: any[] = [];
    channels.push({
      calls,
      deliver: (reply) => callbacks.onmessage(JSON.stringify(reply)),
    });
    return {
      send: async (data: string) => {
        calls.push(JSON.parse(data));
      },
      isOpen: () => true,
      close: () => {},
    };
  },
}));
const clients: RemoteClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.close();
  channels.length = 0;
});
async function fixture() {
  const snapshots: string[] = [],
    received: string[] = [];
  const remote = new RemoteClient({
    host: {} as any,
    phoneId: "phone",
    secretKey: "",
    uuid: randomUUID,
    cloud: { relay: async () => "unused" } as any,
    socket: () => ({
      readyState: 1,
      send: () => {},
      close: () => {},
      addEventListener(type, fn) {
        if (type === "open") fn({});
      },
    }),
    status: () => {},
    ready: () => {},
    snapshot: (v) => snapshots.push(v.session.id),
    events: (items) => received.push(...items.map((i) => i.sessionId + i.seq)),
  });
  clients.push(remote);
  async function authenticate() {
    await remote.connect();
    const peer = channels.at(-1)!;
    peer.deliver({ type: "authenticated" });
    return peer;
  }
  const peer = await authenticate();
  return { remote, peer, authenticate, snapshots, received };
}
const subscribe = (sessionId: string) => ({
  method: "session.subscribe" as const,
  params: { sessionId, multi: true as const },
});
const response = (id: string, sessionId: string) => ({
  type: "response",
  id,
  result: { session: { id: sessionId }, hostEpoch: "e", seq: 1 },
});
const events = (
  subscriptionId: string | undefined,
  sessionId: string,
  seq: number,
) => ({
  type: "events",
  subscriptionId,
  batch: [{ sessionId, hostEpoch: "e", seq, event: {} }],
});
it("keeps independent cursors, ignores stale snapshots, stale generation packets and cross-session packets", async () => {
  const f = await fixture();
  const a = f.remote.request(subscribe("a")),
    b = f.remote.request(subscribe("b"));
  const [one, two] = f.peer.calls;
  f.peer.deliver(response(two.id, "b"));
  f.peer.deliver(response(one.id, "a"));
  await Promise.all([a, b]);
  f.peer.deliver(events(two.id, "b", 2));
  f.peer.deliver(events(one.id, "a", 2));
  f.peer.deliver(events(two.id, "b", 2));
  f.peer.deliver(events(one.id, "b", 3));
  f.peer.deliver(events(undefined, "b", 4));
  expect(f.received).toEqual(["b2", "a2"]);
  const pending = f.remote.request(subscribe("a")).catch((e) => e);
  const stale = f.peer.calls.at(-1);
  const off = f.remote.request({
    method: "session.unsubscribe",
    params: { sessionId: "a" },
  });
  f.peer.deliver({
    type: "response",
    id: f.peer.calls.at(-1).id,
    result: true,
  });
  await off;
  const active = f.remote.request(subscribe("a"));
  const next = f.peer.calls.at(-1);
  f.peer.deliver(response(next.id, "a"));
  await active;
  f.peer.deliver(response(stale.id, "a"));
  expect(await pending).toMatchObject({ code: "SUPERSEDED" });
  f.peer.deliver(events(one.id, "a", 99));
  f.peer.deliver(events(next.id, "a", 3));
  f.peer.deliver(events(two.id, "b", 3));
  expect(f.received).toEqual(["b2", "a2", "a3", "b3"]);
  expect(f.snapshots).toEqual(["b", "a", "a"]);
});
it("re-negotiates and restores only desired subscriptions after disconnect without replaying mutations", async () => {
  const f = await fixture();
  for (const sid of ["a", "b", "c"]) {
    const task = f.remote.request(subscribe(sid));
    f.peer.deliver(response(f.peer.calls.at(-1).id, sid));
    await task;
  }
  const send = f.remote
    .request({ method: "turn.abort", params: { sessionId: "a" } })
    .catch((e) => e);
  f.remote.suspend();
  expect(await send).toBeInstanceOf(Error);
  await f.remote
    .request({ method: "session.unsubscribe", params: { sessionId: "b" } })
    .catch(() => {});
  f.remote.resume();
  await vi.waitFor(() => expect(channels.length).toBe(2));
  const next = channels.at(-1)!;
  next.deliver({ type: "authenticated" });
  expect(next.calls[0]?.request.method).toBe("capabilities.get");
  next.deliver({
    type: "response",
    id: next.calls[0].id,
    result: { multiSession: true },
  });
  await vi.waitFor(() => expect(next.calls).toHaveLength(3));
  expect(next.calls.slice(1).map((c) => c.request)).toEqual([
    subscribe("a"),
    subscribe("c"),
  ]);
  for (const call of next.calls.slice(1))
    next.deliver(response(call.id, call.request.params.sessionId));
  f.peer.deliver(events(f.peer.calls[0].id, "a", 90));
  next.deliver(events(next.calls[2].id, "c", 2));
  expect(f.received).toEqual(["c2"]);
  expect(f.snapshots).toEqual(["a", "b", "c", "a", "c"]);
});
it("rejects an incorrect snapshot identity and never subscribes on an older host without multi support", async () => {
  const f = await fixture();
  const wrong = f.remote.request(subscribe("a"));
  f.peer.deliver(response(f.peer.calls[0].id, "b"));
  await expect(wrong).rejects.toMatchObject({ code: "INVALID_SNAPSHOT" });
  const ok = f.remote.request(subscribe("b"));
  f.peer.deliver(response(f.peer.calls[1].id, "b"));
  await ok;
  const next = await f.authenticate();
  expect(next.calls[0].request.method).toEqual("capabilities.get");
  next.deliver({
    type: "response",
    id: next.calls[0].id,
    result: { files: { readOnly: true } },
  });
  await Promise.resolve();
  expect(next.calls).toHaveLength(1);
  expect(f.snapshots).toEqual(["b"]);
});
it("pins a restored session to its original workspace and ignores a canceled restore while re-negotiating", async () => {
  const f = await fixture();
  for (const sessionId of ["a", "b"]) {
    const pending = f.remote.request(subscribe(sessionId));
    const reply = response(f.peer.calls.at(-1).id, sessionId);
    f.peer.deliver({
      ...reply,
      result: {
        ...reply.result,
        session: { id: sessionId, workspaceId: "first" },
      },
    });
    await pending;
  }
  const next = await f.authenticate();
  const off = f.remote.request({
    method: "session.unsubscribe",
    params: { sessionId: "b" },
  });
  next.deliver({ type: "response", id: next.calls[1].id, result: true });
  await off;
  next.deliver({
    type: "response",
    id: next.calls[0].id,
    result: { multiSession: true, workspaceCatalog: true },
  });
  await vi.waitFor(() => expect(next.calls).toHaveLength(3));
  const restore = next.calls[2];
  expect(restore.request.params).toEqual({
    sessionId: "a",
    multi: true,
    workspaceId: "first",
  });
  const moved = response(restore.id, "a");
  next.deliver({
    ...moved,
    result: { ...moved.result, session: { id: "a", workspaceId: "other" } },
  });
  next.deliver(events(restore.id, "a", 3));
  expect(f.snapshots).toEqual(["a", "b"]);
  expect(f.received).toEqual([]);
});
