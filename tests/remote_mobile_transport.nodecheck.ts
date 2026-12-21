import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import type { Transport } from "@getpaseo/relay/e2ee";
import { RemoteClient } from "../src/shared/RemoteClient";

const channel = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("@getpaseo/relay/e2ee", () => ({
  createClientChannel: channel.create,
}));

let client: RemoteClient;
afterEach(() => {
  client.close();
  vi.useRealTimers();
});
async function phone() {
  vi.useFakeTimers();
  let receive!: (raw: string) => void;
  let transport!: Transport;
  const send = vi.fn(async (_data: string) => {});
  channel.create.mockImplementation(async (socket, _key, handlers) => {
    transport = socket;
    receive = handlers.onmessage;
    return { send, isOpen: () => true, close: () => {} };
  });
  const close = vi.fn((code?: number, reason?: string) => {
    if (code !== undefined && code !== 1000 && !(code >= 3000 && code <= 4999))
      throw new DOMException("Invalid close code", "InvalidAccessError");
    if (reason && new TextEncoder().encode(reason).length > 123)
      throw new DOMException("Reason too long", "SyntaxError");
  });
  const snapshot = vi.fn(),
    events = vi.fn(),
    status = vi.fn();
  client = new RemoteClient({
    cloud: { relay: async () => "unused" } as any,
    host: {} as any,
    phoneId: "test",
    secretKey: "",
    uuid: randomUUID,
    socket: () => ({
      readyState: 1,
      send: () => {},
      close,
      addEventListener(type, callback) {
        if (type === "open") callback({});
      },
    }),
    status,
    snapshot,
    events,
    ready: () => {},
  });
  await client.connect();
  const deliver = (reply: unknown) => receive(JSON.stringify(reply));
  return { send, deliver, receive, close, events, status, snapshot, transport };
}

it.each(["restart", "invalid sequence"])(
  "binds the snapshot to its request and invalidates the whole batch on %s",
  async (fault) => {
    const f = await phone();
    f.deliver({ type: "authenticated" });
    const request = {
      method: "session.subscribe",
      params: { sessionId: "a" },
    } as const;
    const pending = client.request(request);
    const { id } = JSON.parse(f.send.mock.calls[0][0]);
    const result = {
      session: { id: "a", messages: [] },
      hostEpoch: "one",
      seq: 1,
    };
    f.deliver({ type: "response", id, result });
    await pending;
    expect(f.snapshot.mock.calls[0][1]).toBe(request);
    const first = { sessionId: "a", hostEpoch: "one", seq: 2, event: {} };
    f.deliver({
      type: "events",
      batch: [
        first,
        fault === "restart"
          ? { ...first, hostEpoch: "two", seq: 1 }
          : { ...first, seq: 2.5 },
      ],
    });
    // Browser close events may be delayed while the close handshake runs.
    f.deliver({ type: "events", batch: [{ ...first, seq: 3 }] });
    expect(f.events).not.toHaveBeenCalled();
    expect(f.close).toHaveBeenCalledOnce();
    expect(f.status).toHaveBeenLastCalledWith("offline");
  },
);
it.each(["timeout", "invalid message", "relay error"])(
  "uses browser-safe close parameters for %s",
  async (fault) => {
    const f = await phone();
    if (fault === "timeout") await vi.advanceTimersByTimeAsync(15_000);
    else if (fault === "invalid message") f.receive("not json");
    else f.transport.close(1011, "错误".repeat(70));
    expect(f.close).toHaveBeenCalledOnce();
  },
);

it("preserves application codes but drops oversized UTF-8 reasons", async () => {
  const f = await phone();
  f.transport.close(4002, "流".repeat(42));
  expect(f.close).toHaveBeenCalledExactlyOnceWith(4002, undefined);
});

it("settles the subscription even if snapshot decoding fails in the consumer", async () => {
  const f = await phone();
  f.deliver({ type: "authenticated" });
  const failed = new Error("invalid snapshot data");
  f.snapshot.mockImplementationOnce(() => {
    throw failed;
  });
  const pending = client
    .request({ method: "session.subscribe", params: { sessionId: "a" } })
    .catch((err) => err);
  const { id } = JSON.parse(f.send.mock.calls[0][0]);
  f.deliver({
    type: "response",
    id,
    result: { session: { id: "a" }, hostEpoch: "one", seq: 1 },
  });
  await Promise.resolve();
  expect(await Promise.race([pending, Promise.resolve("unsettled")])).toBe(
    failed,
  );
  expect(f.status).toHaveBeenLastCalledWith("offline");
});
