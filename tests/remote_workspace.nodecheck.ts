import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RemoteBridge,
  type RemoteHostClient,
} from "../src/main/remote/RemoteBridge";
import { remoteEnvelopeSchema } from "../src/shared/remoteProtocol";

const workspace = process.cwd();
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((fulfill) => {
    resolve = fulfill;
  });
  return { promise, resolve };
}
function snapshot(id: string, workspaceId = id.toUpperCase(), seq = 4) {
  return {
    session: { id, workspaceId, workspacePath: workspace, messages: [] },
    hostEpoch: "epoch",
    seq,
  };
}
const event = (sessionId: string, seq: number) => ({
  sessionId,
  seq,
  hostEpoch: "epoch",
  event: { type: "message_delta", delta: sessionId } as const,
});
function fixture(ids = ["A"], paths: string[] = []) {
  const replies: any[] = [];
  const calls: Array<{ method: string; params: any }> = [];
  const catalog = {
    hostId: "computer",
    projects: [
      { id: "p", name: "project", projectKey: "one", root: workspace },
      {
        id: "hidden",
        name: "secret",
        projectKey: "two",
        root: dirname(workspace),
      },
    ],
    workspaces: [
      { id: "A", name: "public", projectId: "p", path: workspace },
      { id: "B", name: "private", projectId: "p", path: workspace },
      {
        id: "C",
        name: "archived",
        projectId: "hidden",
        path: dirname(workspace),
        archivedAt: 1,
      },
    ],
    sessionWorkspaces: { a: "A", b: "B", c: "C" },
  };
  const custom = new Map<string, (p: any) => any>();
  let emit!: Parameters<RemoteHostClient["subscribeEvents"]>[0];
  const host: RemoteHostClient = {
    ensureStarted: async () => {},
    subscribeEvents: (fn) => {
      emit = fn;
      return () => {};
    },
    call: async <T>(method: string, params: any): Promise<T> => {
      calls.push({ method, params });
      if (custom.has(method)) return custom.get(method)!(params);
      switch (method) {
        case "remote.capabilities":
          return { files: { readOnly: true }, git: { readOnly: true } } as T;
        case "workspace.catalog":
          return structuredClone(catalog) as T;
        case "session.list":
          return [
            snapshot("a").session,
            snapshot("b").session,
            snapshot("orphan").session,
          ] as T;
        case "session.get":
          return snapshot(params.id).session as T;
        case "session.create":
          return snapshot("new", params.workspaceId).session as T;
        case "remote.snapshot":
          return snapshot(params.id) as T;
        default:
          return true as T;
      }
    },
  };
  const bridge = new RemoteBridge(
    host,
    () => paths,
    (reply) => replies.push(reply),
    () => ids,
  );
  cleanup.push(() => bridge.close());
  const request = async (
    method: string,
    params: unknown = {},
    id = randomUUID(),
  ) => {
    await bridge.receive({ version: 1, id, request: { method, params } });
    return replies.find((r) => r.id === id);
  };
  return { calls, catalog, ids, custom, replies, emit, request };
}
describe("workspace-scoped phone access", () => {
  it("requires a live directory and an explicit session binding even when an ID was once granted", async () => {
    const f = fixture(["A", "B"]);
    f.catalog.workspaces[0].path = join(workspace, "package.json");
    f.catalog.workspaces[1].path = join(workspace, randomUUID());
    expect((await f.request("workspace.catalog")).result.workspaces).toEqual(
      [],
    );
    for (const sessionId of ["a", "b", "orphan", "constructor"]) {
      expect((await f.request("turn.abort", { sessionId })).error.code).toBe(
        "FORBIDDEN",
      );
    }
    expect(f.calls.some((c) => c.method === "abort")).toBe(false);
  });
  it("drops reads if the host supplies the correct ID with another path, or a stale path-only session", async () => {
    const f = fixture();
    const mismatch = {
      ...snapshot("a").session,
      workspacePath: dirname(workspace),
    };
    f.custom.set("session.list", () => [mismatch]);
    f.custom.set("session.get", () => mismatch);
    f.custom.set("session.create", () => mismatch);
    f.custom.set("remote.snapshot", () => ({
      ...snapshot("a"),
      session: mismatch,
    }));
    const scope = { workspace, workspaceId: "A" };
    expect((await f.request("session.list", scope)).result).toEqual([]);
    expect(
      (await f.request("session.get", { sessionId: "a" })).error.code,
    ).toBe("FORBIDDEN");
    expect(
      (await f.request("session.create", { ...scope, title: "new" })).error
        .code,
    ).toBe("FORBIDDEN");
    expect(
      (await f.request("session.subscribe", { sessionId: "a", multi: true }))
        .error.code,
    ).toBe("FORBIDDEN");
    f.emit([event("a", 5)]);
    expect(f.replies.filter((r) => r.type === "events")).toEqual([]);
    const legacy = fixture([], [workspace]);
    legacy.catalog.workspaces[1].archivedAt = 1;
    expect(
      (await legacy.request("workspace.catalog")).result.workspaces,
    ).toEqual([]);
    expect(
      (await legacy.request("session.get", { sessionId: "a" })).error.code,
    ).toBe("FORBIDDEN");
  });
  it("binds paged history to the same trusted owner and refuses mixed cursors", async () => {
    const f = fixture();
    f.custom.set("remote.history", (p) => ({
      sessionId: p.sessionId,
      hostEpoch: "epoch",
      messages: [],
    }));
    const params = { sessionId: "a", hostEpoch: "epoch", before: "anchor" };
    expect(
      (await f.request("session.history", { ...params, sessionId: "b" })).error
        .code,
    ).toBe("FORBIDDEN");
    expect(
      (await f.request("session.history", { ...params, after: "other" })).error
        .code,
    ).toBe("INVALID_REQUEST");
    expect((await f.request("session.history", params)).result.sessionId).toBe(
      "a",
    );
    expect(f.calls.filter((c) => c.method === "remote.history")).toEqual([
      { method: "remote.history", params: { ...params, workspaceId: "A" } },
    ]);
    await f.request("session.subscribe", { sessionId: "a", turns: true });
    expect(f.calls.find((c) => c.method === "remote.snapshot")?.params).toEqual(
      { id: "a", workspaceId: "A", turns: true },
    );
    expect(f.calls.some((c) => c.method === "session.get")).toBe(false);
    f.custom.set("remote.history", () => ({
      sessionId: "b",
      messages: ["private"],
    }));
    expect((await f.request("session.history", params)).error.code).toBe(
      "FORBIDDEN",
    );
  });
  it("negotiates independent v1 extensions and only lists visible workspaces, projects and session mappings", async () => {
    const f = fixture(["A", "C"]);
    expect((await f.request("capabilities.get")).result).toEqual({
      files: { readOnly: true },
      git: { readOnly: true },
      workspaceCatalog: true,
      multiSession: true,
    });
    expect((await f.request("workspace.catalog")).result).toEqual({
      hostId: "computer",
      projects: [f.catalog.projects[0]],
      workspaces: [f.catalog.workspaces[0]],
      sessionWorkspaces: { a: "A" },
    });
    expect((await f.request("workspace.list")).result).toEqual([]);
    for (const method of [
      "workspace.create",
      "file.write",
      "git.commit",
      "terminal.open",
    ]) {
      expect(
        remoteEnvelopeSchema.safeParse({
          version: 1,
          id: randomUUID(),
          request: { method, params: {} },
        }).success,
      ).toBe(false);
    }
  });
  it("denies ambiguous legacy paths, spoofed ids, mismatched paths and cross-workspace session commands", async () => {
    const f = fixture(["A"], [workspace]);
    const blocked = [
      ["file.read", { workspace, path: "x" }],
      ["file.read", { workspace, workspaceId: "B", path: "x" }],
      ["git.status", { workspace: dirname(workspace), workspaceId: "A" }],
      ["session.list", { workspace }],
      ["session.create", { workspace, title: "cross" }],
      ["session.subscribe", { sessionId: "b" }],
      ["session.get", { sessionId: "b", workspaceId: "A" }],
      ["session.get", { sessionId: "a", workspaceId: "B" }],
      ["turn.abort", { sessionId: "b" }],
      [
        "turn.send",
        { sessionId: "b", commandId: randomUUID(), prompt: "task" },
      ],
      [
        "approval.respond",
        {
          sessionId: "b",
          approved: true,
          requestId: "pending",
          workspaceId: "A",
        },
      ],
    ] as const;
    for (const [method, params] of blocked) {
      expect((await f.request(method, params)).error.code, method).toBe(
        "FORBIDDEN",
      );
    }
    expect(
      f.calls.filter(
        (c) => !["workspace.catalog", "session.get"].includes(c.method),
      ),
    ).toEqual([]);
    expect(
      (await fixture([], [workspace]).request("workspace.catalog")).result
        .workspaces,
    ).toEqual([]);
  });
  it("routes A by trusted ownership even if desktop selected B, with shared directory read access", async () => {
    const f = fixture();
    const scope = { workspace, workspaceId: "A" };
    expect((await f.request("session.list", scope)).result).toEqual([
      snapshot("a").session,
    ]);
    expect((await f.request("session.get", { sessionId: "a" })).result).toEqual(
      snapshot("a").session,
    );
    expect(
      (await f.request("session.create", { ...scope, title: "new" })).result
        .workspaceId,
    ).toBe("A");
    expect((await f.request("file.read", { ...scope, path: "x" })).result).toBe(
      true,
    );
    expect(
      (
        await f.request("approval.respond", {
          sessionId: "a",
          workspaceId: "A",
          approved: true,
          requestId: "r",
        })
      ).result,
    ).toBe(true);
    expect(f.calls.filter((c) => c.method === "approval")).toEqual([
      {
        method: "approval",
        params: {
          sessionId: "a",
          workspaceId: "A",
          requestId: "r",
          verdict: { approved: true },
        },
      },
    ]);
    expect(
      f.calls.find((c) => c.method === "remote.file.read")?.params,
    ).toEqual({ workspace, path: "x" });
    expect(f.calls.find((c) => c.method === "session.create")?.params).toEqual({
      ...scope,
      title: "new",
    });
  });
  it("keeps single-workspace old clients working and refuses a stale or mislabeled session", async () => {
    const f = fixture([], [workspace]);
    f.catalog.workspaces.splice(1, 1);
    expect((await f.request("workspace.list")).result).toEqual([workspace]);
    expect((await f.request("session.list", { workspace })).result).toEqual([
      snapshot("a").session,
    ]);
    f.custom.set("session.get", () => snapshot("a", "B").session);
    expect(
      (await f.request("session.get", { sessionId: "a" })).error.code,
    ).toBe("FORBIDDEN");
    f.custom.delete("session.get");
    f.custom.set("remote.snapshot", () => snapshot("b"));
    expect(
      (await f.request("session.subscribe", { sessionId: "a" })).error.code,
    ).toBe("FORBIDDEN");
    f.emit([event("a", 5)]);
    expect(f.replies.filter((r) => r.type === "events")).toHaveLength(0);
  });
  it("rechecks grants after reads, drops queued events, and invalidates a revoked live subscription", async () => {
    const f = fixture(["A", "B"]);
    const file = deferred<string>(),
      hold = deferred<any>();
    f.custom.set("remote.file.read", () => file.promise);
    f.custom.set("remote.snapshot", (p) =>
      p.id === "b" ? hold.promise : snapshot("a"),
    );
    await f.request("session.subscribe", { sessionId: "a", multi: true });
    const pending = f.request("file.read", {
      workspace,
      workspaceId: "A",
      path: "x",
    });
    const subscription = f.request("session.subscribe", {
      sessionId: "b",
      multi: true,
    });
    await vi.waitFor(() => {
      expect(f.calls.some((c) => c.method === "remote.file.read")).toBe(true);
      expect(
        f.calls.some(
          (c) => c.method === "remote.snapshot" && c.params.id === "b",
        ),
      ).toBe(true);
    });
    f.emit([event("b", 5)]);
    f.ids.length = 0;
    f.emit([event("a", 6)]);
    file.resolve("secret");
    hold.resolve(snapshot("b"));
    expect((await pending).error.code).toBe("FORBIDDEN");
    expect((await subscription).error.code).toBe("FORBIDDEN");
    f.ids.push("A", "B");
    f.emit([event("b", 7), event("a", 8)]);
    expect(JSON.stringify(f.replies)).not.toContain("secret");
    expect(f.replies.filter((r) => r.type === "events")).toEqual([]);
  });
});
describe("multiplexed phone snapshots", () => {
  it("a stalled snapshot cannot close other subscriptions when its event queue overflows", async () => {
    const f = fixture(["A", "B"]);
    const b = await f.request("session.subscribe", {
      sessionId: "b",
      multi: true,
    });
    const hold = deferred<any>();
    f.custom.set("remote.snapshot", () => hold.promise);
    const pending = f.request("session.subscribe", {
      sessionId: "a",
      multi: true,
    });
    await vi.waitFor(() =>
      expect(
        f.calls.filter((c) => c.method === "remote.snapshot"),
      ).toHaveLength(2),
    );
    f.emit([
      ...Array.from({ length: 4097 }, (_, i) => event("a", i + 5)),
      event("b", 7),
    ]);
    hold.resolve(snapshot("a"));
    expect((await pending)?.error?.code).toBe("SNAPSHOT_OVERFLOW");
    f.emit([event("a", 5000), event("b", 8)]);
    expect(f.replies.filter((r) => r.type === "events")).toEqual([
      { type: "events", subscriptionId: b.id, batch: [event("b", 7)] },
      { type: "events", subscriptionId: b.id, batch: [event("b", 8)] },
    ]);
  });
  it("reserves each session before awaiting authorization, filters barriers, and retires only the matching session", async () => {
    const f = fixture(["A", "B"]);
    const hold = deferred<any>();
    f.custom.set("remote.snapshot", (p) =>
      p.id === "a" ? hold.promise : snapshot("b"),
    );
    const a = randomUUID(),
      b = randomUUID();
    const early = f.request(
      "session.subscribe",
      { sessionId: "a", multi: true },
      a,
    );
    await vi.waitFor(() =>
      expect(f.calls.some((c) => c.method === "remote.snapshot")).toBe(true),
    );
    await f.request("session.subscribe", { sessionId: "b", multi: true }, b);
    f.emit([event("a", 4), event("a", 5), event("b", 8)]);
    hold.resolve(snapshot("a"));
    await early;
    await f.request("session.unsubscribe", { sessionId: "a" });
    await f.request("session.unsubscribe", { sessionId: "a" });
    f.emit([event("a", 6), event("b", 9)]);
    expect(f.replies.filter((r) => r.type === "events")).toEqual([
      { type: "events", subscriptionId: b, batch: [event("b", 8)] },
      { type: "events", subscriptionId: a, batch: [event("a", 5)] },
      { type: "events", subscriptionId: b, batch: [event("b", 9)] },
    ]);
  });
  it("never revives a pending subscription after unsubscribe or an immediate re-subscribe", async () => {
    const f = fixture(["A", "B"]);
    const hold = deferred<any>();
    f.custom.set("remote.snapshot", () => hold.promise);
    const early = f.request("session.subscribe", {
      sessionId: "a",
      multi: true,
    });
    await vi.waitFor(() =>
      expect(f.calls.some((c) => c.method === "remote.snapshot")).toBe(true),
    );
    await f.request("session.unsubscribe", { sessionId: "a" });
    f.custom.delete("remote.snapshot");
    const latest = await f.request("session.subscribe", {
      sessionId: "a",
      multi: true,
    });
    hold.resolve(snapshot("a", "A", 999));
    expect((await early).error.code).toBe("SUPERSEDED");
    f.emit([event("a", 7)]);
    expect(f.replies.at(-1)).toEqual({
      type: "events",
      subscriptionId: latest.id,
      batch: [event("a", 7)],
    });
  });
});
