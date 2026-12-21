import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { RemoteBridge } from "../src/main/remote/RemoteBridge";
import {
  MobileDraftStore,
  type PendingSend,
} from "../apps/mobile/src/MobileDraftStore";
import { bindBrowserNetwork } from "../apps/mobile/src/mobileLifecycle";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};
const command = (sessionId: string): PendingSend => ({
  hostId: "computer",
  sessionId,
  commandId: randomUUID(),
  prompt: `task for ${sessionId}`,
  model: { providerId: "p", modelId: "m" },
});
function memoryStorage() {
  let content: string | null = null;
  return {
    getItemAsync: async () => content,
    setItemAsync: vi.fn(async (_key: string, value: string) => {
      content = value;
    }),
  };
}
describe("mobile command ownership", () => {
  it("keeps uncertain sends for multiple conversations and hosts across reload, retaining original IDs and models", async () => {
    const storage = memoryStorage(),
      store = new MobileDraftStore(storage, "device");
    const a = command("a"),
      b = command("b"),
      other = { ...command("a"), hostId: "other-computer" };
    store.setDraft("computer", "a", a.prompt);
    store.setDraft("computer", "b", b.prompt);
    await store.prepare(a);
    await store.prepare(b);
    await store.prepare(other);
    const loaded = new MobileDraftStore(storage, "device");
    await loaded.hydrate();
    expect(
      await loaded.prepare({
        ...a,
        commandId: randomUUID(),
        model: { providerId: "changed", modelId: "changed" },
      }),
    ).toEqual(a);
    await store.complete(a);
    expect(store.pendingFor("computer", "a")).toBeUndefined();
    expect(store.pendingFor("computer", "b")).toEqual(b);
    expect(store.pendingFor("other-computer", "a")).toEqual(other);
    expect(store.draft("computer", "b")).toBe(b.prompt);
    expect(store.draft("computer", "a")).toBe("");
  });
  it("does not send a duplicate prepare before its secure-storage write has completed", async () => {
    const disk = deferred<void>(),
      storage = memoryStorage();
    storage.setItemAsync.mockImplementationOnce(() => disk.promise);
    const store = new MobileDraftStore(storage, "device"),
      a = command("a");
    let admitted = 0;
    const first = store.prepare(a).then(() => admitted++);
    const second = store.prepare(a).then(() => admitted++);
    await Promise.resolve();
    await Promise.resolve();
    expect(admitted).toBe(0);
    disk.resolve();
    await Promise.all([first, second]);
    expect(admitted).toBe(2);
  });
  it("retains a pending command on storage failure and never clears another conversation or a newer draft", async () => {
    const storage = memoryStorage(),
      store = new MobileDraftStore(storage, "device"),
      a = command("a");
    store.setDraft("computer", "a", a.prompt);
    await store.prepare(a);
    storage.setItemAsync.mockRejectedValueOnce(new Error("disk full"));
    await expect(store.complete(a)).rejects.toThrow("disk full");
    expect(store.pendingFor("computer", "a")).toEqual(a);
    store.setDraft("computer", "a", "a newer draft");
    await store.complete(a);
    expect(store.draft("computer", "a")).toBe("a newer draft");
  });
  it("migrates the legacy single uncertain command without creating a different command ID", async () => {
    const storage = memoryStorage(),
      a = command("a");
    await storage.setItemAsync("device", JSON.stringify(a));
    const store = new MobileDraftStore(storage, "device");
    await store.hydrate();
    expect(store.pendingFor(a.hostId, a.sessionId)).toEqual(a);
  });
});
describe("latest mobile subscription owns delivery", () => {
  async function fixture() {
    const workspace = await mkdtemp(join(tmpdir(), "nexus-subscription-"));
    cleanup.push(() => rm(workspace, { recursive: true, force: true }));
    const a = randomUUID(),
      b = randomUUID(),
      replies: any[] = [];
    let emit: (batch: any[]) => void = () => {};
    const snapshots = new Map([
      [a, deferred<any>()],
      [b, deferred<any>()],
    ]);
    const snapshotCalls: string[] = [];
    const bridge = new RemoteBridge(
      {
        ensureStarted: async () => {},
        call: async <T>(method: string, params: any): Promise<T> => {
          if (method === "session.get")
            return { id: params.id, workspacePath: workspace } as T;
          if (method === "remote.snapshot") {
            snapshotCalls.push(params.id);
            return snapshots.get(params.id)!.promise;
          }
          throw new Error(method);
        },
        subscribeEvents: (fn) => {
          emit = fn;
          return () => {};
        },
      },
      () => [workspace],
      (reply) => replies.push(reply),
    );
    cleanup.push(() => bridge.close());
    const subscribe = (sessionId: string) =>
      bridge.receive({
        version: 1,
        id: randomUUID(),
        request: { method: "session.subscribe", params: { sessionId } },
      });
    const snapshot = (id: string) => ({
      session: { id, messages: [] },
      hostEpoch: "epoch",
      seq: 4,
    });
    const event = (id: string, seq: number) => ({
      sessionId: id,
      hostEpoch: "epoch",
      seq,
      event: { type: "message_delta", delta: id },
    });
    return {
      a,
      b,
      replies,
      snapshots,
      snapshotCalls,
      subscribe,
      snapshot,
      event,
      emit: (batch: any[]) => emit(batch),
    };
  }
  it("ignores a late old snapshot and continues delivering the newly selected session", async () => {
    const f = await fixture();
    const first = f.subscribe(f.a);
    await vi.waitFor(() => expect(f.snapshotCalls).toContain(f.a));
    const second = f.subscribe(f.b);
    await vi.waitFor(() => expect(f.snapshotCalls).toContain(f.b));
    f.snapshots.get(f.b)!.resolve(f.snapshot(f.b));
    await second;
    f.snapshots.get(f.a)!.resolve(f.snapshot(f.a));
    await first;
    f.emit([f.event(f.a, 5), f.event(f.b, 6)]);
    expect(
      f.replies.filter((r) => r.result).map((r) => r.result.session.id),
    ).toEqual([f.b]);
    expect(
      f.replies
        .filter((r) => r.type === "events")
        .flatMap((r) => r.batch)
        .map((e) => e.sessionId),
    ).toEqual([f.b]);
  });
  it("does not let old authorization finishing last replace a newer subscription", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "nexus-subscription-auth-"));
    cleanup.push(() => rm(workspace, { recursive: true, force: true }));
    const gate = deferred<void>(),
      replies: any[] = [],
      calls: string[] = [];
    let started = 0,
      emit: (batch: any[]) => void = () => {};
    const a = randomUUID(),
      b = randomUUID();
    const bridge = new RemoteBridge(
      {
        ensureStarted: async () => {
          if (++started === 1) await gate.promise;
        },
        call: async <T>(method: string, p: any): Promise<T> => {
          if (method === "session.get")
            return { id: p.id, workspacePath: workspace } as T;
          calls.push(p.id);
          return { session: { id: p.id }, hostEpoch: "e", seq: 1 } as T;
        },
        subscribeEvents: (fn) => {
          emit = fn;
          return () => {};
        },
      },
      () => [workspace],
      (reply) => replies.push(reply),
    );
    cleanup.push(() => bridge.close());
    const subscribe = (sessionId: string) =>
      bridge.receive({
        version: 1,
        id: randomUUID(),
        request: { method: "session.subscribe", params: { sessionId } },
      });
    const first = subscribe(a);
    await subscribe(b);
    gate.resolve();
    await first;
    emit([
      {
        sessionId: b,
        hostEpoch: "e",
        seq: 2,
        event: { type: "status_change", status: "thinking" },
      },
    ]);
    expect(calls).toEqual([b]);
    expect(replies.at(-1).batch[0].sessionId).toBe(b);
  });
});
it("reconnects on browser network recovery, preserves hidden suspension, and removes listeners", () => {
  const events = new EventTarget(),
    client = {
      suspend: vi.fn(),
      resume: vi.fn(() => false),
      reconnect: vi.fn(),
    };
  let visible = true;
  const off = bindBrowserNetwork(
    () => client,
    events,
    () => visible,
  );
  events.dispatchEvent(new Event("offline"));
  events.dispatchEvent(new Event("online"));
  expect(client.suspend).toHaveBeenCalledTimes(1);
  expect(client.reconnect).toHaveBeenCalledTimes(1);
  visible = false;
  events.dispatchEvent(new Event("online"));
  expect(client.resume).toHaveBeenCalledTimes(1);
  off();
  events.dispatchEvent(new Event("offline"));
  expect(client.suspend).toHaveBeenCalledTimes(1);
});
