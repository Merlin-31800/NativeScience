// @vitest-environment jsdom
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { describe, expect, it, vi, afterEach } from "vitest";
import {
  getCapabilities,
  useRemoteHistory,
} from "../apps/mobile/src/historyWindow";
import { turnPage, TURN_HISTORY } from "../src/shared/turnPages";
import type { ChatState } from "../src/shared/chatReducer";
import type {
  RemoteClient,
  RemoteSubscribeRequest,
} from "../src/shared/RemoteClient";
import type {
  RemoteRequest,
  RemoteSnapshot,
} from "../src/shared/remoteProtocol";

// The mobile app and root package have separate React installations.
const mobileRequire = createRequire(resolve("apps/mobile/package.json"));
const { act, createElement, useState } = mobileRequire(
  "react",
) as typeof import("react");
const { createRoot } = mobileRequire(
  "react-dom/client",
) as typeof import("react-dom/client");
const roots: ReturnType<typeof createRoot>[] = [];
afterEach(async () => {
  await act(() => {
    for (const root of roots.splice(0)) root.unmount();
  });
  vi.unstubAllGlobals();
});

function harness(count = 120) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const current = { hostEpoch: "epoch", seq: 9, count };
  const sessionRef = { current: "a" };
  const workspaceRef: { current: { id?: string; path?: string } | undefined } =
    {
      current: { id: "ws", path: "workspace" },
    };
  const record = () => ({
    id: sessionRef.current,
    title: "test",
    workspaceId: workspaceRef.current?.id,
    workspacePath: "workspace",
    createdAt: 1,
    updatedAt: 1,
    messages: Array.from({ length: current.count }, (_, i) => ({
      id: "m" + i,
      role: i % 2 ? ("assistant" as const) : ("user" as const),
      timestamp: i,
      content: "text " + i,
    })),
  });
  const request = vi.fn(async (req: RemoteRequest): Promise<unknown> => {
    if (req.method === "capabilities.get")
      return {
        history: TURN_HISTORY,
        workspaceCatalog: true,
        sessionRevision: true,
      };
    if (req.method === "session.revision")
      return { hostEpoch: current.hostEpoch, seq: current.seq };
    if (req.method === "session.history")
      return turnPage(record(), current.hostEpoch, req.params);
    if (req.method !== "session.subscribe") throw new Error(req.method);
    const { messages, history } = turnPage(record(), current.hostEpoch);
    const snapshot: RemoteSnapshot = {
      session: {
        ...record(),
        messages: req.params.turns ? messages : record().messages,
      },
      hostEpoch: current.hostEpoch,
      seq: current.seq,
      history: req.params.turns ? history : undefined,
    };
    hook.onSnapshot(snapshot, req);
    return snapshot;
  });
  const remote = { request } as unknown as RemoteClient;
  const client = { current: remote };
  const onError = vi.fn();
  const onSyncing = vi.fn();
  const onSyncFailed = vi.fn();
  let chat!: ChatState,
    setChat!: React.Dispatch<React.SetStateAction<ChatState>>;
  let hook!: ReturnType<typeof useRemoteHistory>;
  function TestHistory() {
    [chat, setChat] = useState<ChatState>({ messages: [], activeTurnId: null });
    hook = useRemoteHistory({
      client,
      sessionRef,
      workspaceRef,
      sessionId: sessionRef.current,
      workspaceId: workspaceRef.current?.id,
      chat,
      setChat,
      onError,
      onSyncing,
      onSyncFailed,
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  roots.push(root);
  act(() => root.render(createElement(TestHistory)));
  return {
    client,
    request,
    sessionRef,
    workspaceRef,
    current,
    record,
    remote,
    onError,
    onSyncing,
    onSyncFailed,
    get chat() {
      return chat;
    },
    get hook() {
      return hook;
    },
    get setChat() {
      return setChat;
    },
    async subscribe() {
      await act(async () => {
        await hook.subscribe(
          remote,
          sessionRef.current,
          workspaceRef.current?.id,
        );
      });
    },
  };
}

const envelope = (prevSeq: number | undefined, seq: number) => ({
  sessionId: "a",
  hostEpoch: "epoch",
  prevSeq,
  seq,
  event: { type: "message_delta" as const, delta: "coalesced" },
});

describe("mobile revision probes for an otherwise silent stream", () => {
  it("keeps old hosts and pending snapshots free of revision requests", async () => {
    const f = harness();
    f.request.mockResolvedValueOnce({});
    await f.subscribe();
    await f.hook.checkRevision();
    expect(f.request).toHaveBeenCalledTimes(2);
    await getCapabilities(f.remote, true);
    await act(async () => {
      const pending = f.hook.subscribe(f.remote, "a", "ws");
      await f.hook.checkRevision();
      await pending;
    });
    expect(f.request).toHaveBeenCalledTimes(4);
  });
  it("joins concurrent probes and compares with the cursor at response time", async () => {
    const f = harness();
    const check = f.hook.checkRevision;
    await check();
    expect(f.request).not.toHaveBeenCalled();
    await f.subscribe();
    expect(f.hook.checkRevision).toBe(check);
    let finish!: (revision: unknown) => void;
    f.request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const first = check(),
      second = check();
    expect(f.request).toHaveBeenCalledTimes(3);
    expect(f.request).toHaveBeenLastCalledWith({
      method: "session.revision",
      params: { sessionId: "a", workspaceId: "ws" },
    });
    const delta = envelope(9, 14);
    expect(f.hook.onEvents([delta])).toEqual([delta]);
    finish({ hostEpoch: "epoch", seq: 13 });
    await Promise.all([first, second]);
    expect(f.onSyncing).not.toHaveBeenCalled();
    expect(f.request).toHaveBeenCalledTimes(3);
  });
  it.each(["missed terminal event", "host restart"])(
    "only resubscribes once for %s",
    async (reason) => {
      const f = harness();
      await f.subscribe();
      const check = f.hook.checkRevision;
      await check();
      expect(f.onSyncing).not.toHaveBeenCalled();
      f.current.seq = reason === "host restart" ? 0 : 10;
      if (reason === "host restart") f.current.hostEpoch = "other";
      f.current.count = 124;
      await act(async () => {
        await Promise.all([check(), check()]);
      });
      expect(f.onSyncing).toHaveBeenCalledOnce();
      expect(f.request.mock.calls.map(([r]) => r.method)).toEqual([
        "capabilities.get",
        "session.subscribe",
        "session.revision",
        "session.revision",
        "session.subscribe",
      ]);
      expect(f.chat.messages.at(-1)?.id).toBe("m123");
      expect(f.hook.checkRevision).toBe(check);
      const next = {
        ...envelope(f.current.seq, f.current.seq + 1),
        hostEpoch: f.current.hostEpoch,
      };
      expect(f.hook.onEvents([next])).toEqual([next]);
    },
  );
  it.each(["late mismatch", "late denial"])(
    "ignores a %s after A/B/A",
    async (result) => {
      const f = harness();
      await f.subscribe();
      let finish!: () => void;
      f.request.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finish = () =>
              result === "late denial"
                ? reject(
                    Object.assign(new Error("revoked"), { code: "FORBIDDEN" }),
                  )
                : resolve({ hostEpoch: "old", seq: 100 });
          }),
      );
      const pending = f.hook.checkRevision();
      f.sessionRef.current = "b";
      await f.subscribe();
      f.sessionRef.current = "a";
      await f.subscribe();
      await f.hook.checkRevision();
      finish();
      await pending;
      expect(f.onSyncing).not.toHaveBeenCalled();
      expect(f.onSyncFailed).not.toHaveBeenCalled();
      expect(f.request).toHaveBeenCalledTimes(6);
      expect(f.hook.onEvents([envelope(9, 10)])).toEqual([envelope(9, 10)]);
    },
  );
  it.each(["FORBIDDEN", "NOT_FOUND", "ACCESS_DENIED"])(
    "invalidates the active subscription on %s",
    async (code) => {
      const f = harness();
      await f.subscribe();
      const denied = Object.assign(new Error("revoked"), { code });
      f.request.mockRejectedValueOnce(denied);
      await act(async () => f.hook.checkRevision());
      expect(f.onSyncing).toHaveBeenCalledOnce();
      expect(f.onSyncFailed).toHaveBeenCalledExactlyOnceWith(denied);
      expect(f.onSyncing.mock.invocationCallOrder[0]).toBeLessThan(
        f.onSyncFailed.mock.invocationCallOrder[0],
      );
      expect(f.hook.hasOlder).toBe(false);
      expect(f.hook.onEvents([envelope(9, 10)])).toBe(false);
      await f.hook.checkRevision();
      expect(f.request).toHaveBeenCalledTimes(3);
    },
  );
  it("leaves a transient failure to the connection health check and releases the probe", async () => {
    const f = harness();
    f.workspaceRef.current = { path: "workspace" };
    f.request.mockResolvedValueOnce({ sessionRevision: true });
    await f.subscribe();
    f.request.mockRejectedValueOnce(new Error("offline"));
    await f.hook.checkRevision();
    await f.hook.checkRevision();
    expect(f.request).toHaveBeenCalledTimes(4);
    expect(f.request).toHaveBeenLastCalledWith({
      method: "session.revision",
      params: { sessionId: "a" },
    });
    expect(f.onSyncing).not.toHaveBeenCalled();
    expect(f.onSyncFailed).not.toHaveBeenCalled();
    expect(f.onError).not.toHaveBeenCalled();
  });
});

describe("mobile history negotiated with the Host", () => {
  it("shares a single capability probe and falls back to an unmodified legacy subscription", async () => {
    const f = harness();
    f.request.mockRejectedValueOnce(
      Object.assign(new Error("old host"), { code: "INVALID_REQUEST" }),
    );
    await getCapabilities(f.remote);
    await f.subscribe();
    expect(f.request).toHaveBeenCalledTimes(2);
    expect(f.request).toHaveBeenLastCalledWith({
      method: "session.subscribe",
      params: { sessionId: "a" },
    });
    expect(f.chat.messages).toHaveLength(120);
    expect(f.hook.hasOlder).toBe(false);
    await getCapabilities(f.remote, true);
    await f.subscribe();
    expect(f.request).toHaveBeenLastCalledWith({
      method: "session.subscribe",
      params: { sessionId: "a", turns: true, workspaceId: "ws" },
    });
    expect(f.chat.messages).toHaveLength(40);
  });
  it("prepends once without replacing live text or the active turn, even on a double tap", async () => {
    const f = harness();
    await f.subscribe();
    const anchor = vi.fn();
    await act(async () => {
      const a = f.hook.loadOlder(anchor),
        b = f.hook.loadOlder(anchor);
      f.setChat((prev) => ({
        ...prev,
        activeTurnId: "m119",
        messages: prev.messages.map((m) =>
          m.id === "m119" ? { ...m, content: "still streaming" } : m,
        ),
      }));
      await Promise.all([a, b]);
    });
    expect(anchor).toHaveBeenCalledTimes(1);
    expect(anchor).toHaveBeenCalledWith("m40");
    expect(f.chat.messages).toHaveLength(80);
    expect(f.chat.activeTurnId).toBe("m119");
    expect(f.chat.messages.at(-1)?.content).toBe("still streaming");
    expect(f.request).toHaveBeenLastCalledWith({
      method: "session.history",
      params: {
        sessionId: "a",
        workspaceId: "ws",
        hostEpoch: "epoch",
        before: "m80",
      },
    });
  });
  it("fills a multi-page reconnect gap then discards the prefix when the host epoch changes", async () => {
    const f = harness(60);
    await f.subscribe();
    f.current.count = 198;
    await f.subscribe();
    expect(
      f.request.mock.calls
        .filter(([r]) => r.method === "session.history")
        .map(([r]) => r.params),
    ).toEqual(
      [
        { after: "m59" },
        { after: "m99" },
        { after: "m139" },
        { after: "m179" },
      ].map((p) => ({
        ...p,
        workspaceId: "ws",
        sessionId: "a",
        hostEpoch: "epoch",
      })),
    );
    expect(f.chat.messages).toEqual(f.record().messages.slice(20));
    f.current.hostEpoch = "restarted";
    await f.subscribe();
    expect(f.chat.messages).toEqual(f.record().messages.slice(-40));
  });
  it("deduplicates overlapping page IDs without replacing the live tail", async () => {
    const f = harness();
    await f.subscribe();
    const record = f.record();
    const older = turnPage(record, "epoch", {
      sessionId: "a",
      hostEpoch: "epoch",
      before: "m80",
    });
    older.messages.splice(1, 0, { ...older.messages[0] });
    older.messages.push(record.messages[80], {
      ...record.messages[119],
      content: "stale page",
    });
    f.request.mockResolvedValueOnce(older);
    const anchor = vi.fn();
    await act(async () => f.hook.loadOlder(anchor));
    expect(anchor).toHaveBeenCalledExactlyOnceWith("m40");
    expect(f.chat.messages.map((m) => m.id)).toEqual(
      record.messages.slice(40).map((m) => m.id),
    );
    expect(f.chat.messages.at(-1)?.content).toBe("text 119");
  });
  it("does not move the history cursor when a page starts inside the current window", async () => {
    const f = harness();
    await f.subscribe();
    const before = f.chat;
    f.request.mockResolvedValueOnce({
      sessionId: "a",
      hostEpoch: "epoch",
      history: { firstId: "m81", hasOlder: true, hasNewer: true },
      messages: f.record().messages.slice(81),
    });
    const anchor = vi.fn();
    await act(async () => f.hook.loadOlder(anchor));
    expect(f.chat).toBe(before);
    expect(anchor).not.toHaveBeenCalled();
    expect(f.onError).toHaveBeenCalledOnce();
    await act(async () => f.hook.loadOlder(anchor));
    expect(anchor).toHaveBeenCalledExactlyOnceWith("m40");
  });
  it("deduplicates an inclusive after cursor during reconnect catch-up", async () => {
    const f = harness(60);
    await f.subscribe();
    f.current.count = 104;
    const record = f.record();
    const after = turnPage(record, "epoch", {
      sessionId: "a",
      hostEpoch: "epoch",
      after: "m59",
    });
    after.messages.unshift(record.messages[59]);
    f.request
      .mockImplementationOnce(f.request.getMockImplementation()!)
      .mockResolvedValueOnce(after);
    await f.subscribe();
    expect(f.chat.messages).toEqual(record.messages.slice(20));
  });
  it("retains earlier live messages when an initially empty conversation reconnects", async () => {
    const f = harness(0);
    await f.subscribe();
    f.current.count = 60;
    act(() => f.setChat({ messages: f.record().messages, activeTurnId: null }));
    f.current.count = 82;
    await f.subscribe();
    expect(f.chat.messages).toHaveLength(82);
    expect(f.chat.messages).toEqual(f.record().messages);
    expect(f.hook.hasOlder).toBe(false);
  });
  it("resets instead of prepending from another epoch if the host restarts mid-read", async () => {
    const f = harness(90);
    await f.subscribe();
    f.current.hostEpoch = "restarted";
    f.current.count = 64;
    const anchor = vi.fn();
    await act(async () => {
      await f.hook.loadOlder(anchor);
    });
    expect(anchor).not.toHaveBeenCalled();
    expect(f.chat.messages).toEqual(f.record().messages.slice(-40));
    expect(f.request.mock.calls.at(-1)?.[0].method).toBe("session.subscribe");
    expect(f.onSyncing).toHaveBeenCalledOnce();
  });
  it("distinguishes coalesced deltas from lost envelopes and repairs from a fresh authoritative snapshot", async () => {
    const f = harness(70);
    await f.subscribe();
    await act(async () => {
      expect(f.hook.onEvents([envelope(9, 14)])).toEqual([envelope(9, 14)]);
    });
    expect(f.request).toHaveBeenCalledTimes(2);
    f.current.seq = 17;
    await act(async () => {
      expect(f.hook.onEvents([envelope(15, 16), envelope(16, 17)])).toBe(false);
    });
    expect(f.request).toHaveBeenCalledTimes(3);
    expect(f.request.mock.calls.at(-1)?.[0].method).toBe("session.subscribe");
    expect(f.chat.messages).toEqual(f.record().messages.slice(-40));
  });
  it.each([true, false])(
    "applies an entire continuous batch or none, paging=%s",
    async (paged) => {
      const f = harness();
      if (!paged) f.request.mockResolvedValueOnce({});
      await f.subscribe();
      const a = envelope(9, 14);
      const b = envelope(14, 20);
      expect(f.hook.onEvents([a, a, { ...b, sessionId: "b" }, b])).toEqual([
        a,
        b,
      ]);
      expect(f.hook.onEvents([b, a])).toBe(false);
      // Legacy hosts omit prevSeq. Skipped numbers alone are not proof of loss.
      const legacy = envelope(undefined, 26);
      expect(f.hook.onEvents([legacy])).toEqual([legacy]);
      const before = f.chat;
      const denied = new Error("FORBIDDEN");
      f.request.mockRejectedValueOnce(denied);
      await act(async () => {
        expect(f.hook.onEvents([envelope(26, 30), envelope(31, 32)])).toBe(
          false,
        );
        expect(f.onSyncing).toHaveBeenCalledOnce();
        expect(f.hook.onEvents([envelope(32, 33)])).toBe(false);
      });
      expect(f.onSyncFailed).toHaveBeenCalledExactlyOnceWith(denied);
      expect(f.chat).toBe(before);
      expect(f.hook.onEvents([envelope(33, 34)])).toBe(false);
      expect(f.request).toHaveBeenCalledTimes(3);
      f.current.seq = 34;
      await f.subscribe();
      expect(f.hook.onEvents([envelope(34, 35)])).toEqual([envelope(34, 35)]);
    },
  );
  it("accepts a restarted host with a lower cursor and drops the old prefix", async () => {
    const f = harness();
    await f.subscribe();
    await act(async () => f.hook.loadOlder(vi.fn()));
    expect(f.chat.messages).toHaveLength(80);
    f.current.hostEpoch = "new";
    f.current.seq = 1;
    const restart = { ...envelope(0, 1), hostEpoch: "new" };
    await act(async () => {
      expect(f.hook.onEvents([envelope(9, 10), restart])).toBe(false);
      expect(f.hook.onEvents([restart])).toBe(false);
    });
    expect(f.onSyncing).toHaveBeenCalledOnce();
    expect(f.chat.messages).toHaveLength(40);
    const next = { ...envelope(1, 2), hostEpoch: "new" };
    expect(f.hook.onEvents([next])).toEqual([next]);
  });
  it("ignores an earlier A request through A/B/A, even during capability lookup and after acceptance", async () => {
    const f = harness();
    await f.subscribe();
    const obsolete = f.request.mock.calls.at(-1)![0] as RemoteSubscribeRequest;
    const stale = { session: f.record(), hostEpoch: "epoch", seq: 100 };
    f.sessionRef.current = "b";
    await f.subscribe();
    const before = f.chat;
    f.sessionRef.current = "a";
    await act(async () => {
      const pending = f.hook.subscribe(f.remote, "a", "ws");
      expect(f.hook.onSnapshot(stale, obsolete)).toBe(false);
      expect(f.chat).toBe(before);
      expect(await pending).toBe(true);
    });
    const latest = f.request.mock.calls.at(-1)![0] as RemoteSubscribeRequest;
    expect(obsolete).toEqual(latest);
    expect(obsolete).not.toBe(latest);
    expect(f.hook.onSnapshot(stale, obsolete)).toBe(false);
    expect(f.hook.onSnapshot(stale, latest)).toBe(false);
    expect(f.hook.onEvents([envelope(9, 10)])).toEqual([envelope(9, 10)]);
  });
  it.each(["wrong id", "wrong legacy path", "regressed cursor"])(
    "rejects a snapshot with a %s without unlocking the session",
    async (fault) => {
      const f = harness();
      if (fault === "wrong legacy path") {
        f.workspaceRef.current = { path: "workspace" };
        f.request.mockResolvedValueOnce({});
      }
      await f.subscribe();
      const old = f.chat;
      let accepted: boolean | undefined;
      f.request.mockImplementationOnce(async (req) => {
        if (req.method !== "session.subscribe") throw new Error(req.method);
        const snapshot = {
          session: {
            ...f.record(),
            ...(fault === "wrong id" && { workspaceId: "different" }),
            ...(fault === "wrong legacy path" && {
              workspacePath: "different",
            }),
          },
          hostEpoch: "epoch",
          seq: fault === "regressed cursor" ? 8 : 99,
        };
        accepted = f.hook.onSnapshot(snapshot, req);
        return snapshot;
      });
      await act(async () => {
        await expect(
          f.hook.subscribe(f.remote, "a", f.workspaceRef.current?.id),
        ).rejects.toThrow();
      });
      expect(accepted).toBe(false);
      expect(f.chat).toBe(old);
      expect(f.hook.onEvents([envelope(99, 100)])).toBe(false);
    },
  );
  it("does not report a superseded request as successful after the next snapshot", async () => {
    const f = harness();
    await f.subscribe();
    let deliver!: () => void;
    let pending!: Promise<boolean>;
    let accepted: boolean | undefined;
    f.request.mockImplementationOnce(async (req) => {
      if (req.method !== "session.subscribe") throw new Error(req.method);
      const snapshot = { session: f.record(), hostEpoch: "epoch", seq: 12 };
      await new Promise<void>((resolve) => {
        deliver = resolve;
      });
      accepted = f.hook.onSnapshot(snapshot, req);
      return snapshot;
    });
    await act(async () => {
      pending = f.hook.subscribe(f.remote, "a", "ws");
    });
    f.current.seq = 13;
    await f.subscribe();
    const current = f.chat;
    await act(async () => {
      deliver();
      expect(await pending).toBe(false);
    });
    expect(accepted).toBe(false);
    expect(f.chat).toBe(current);
  });
  it("rebuilds just once when the old branch disappears during prefix catch-up", async () => {
    const f = harness(60);
    await f.subscribe();
    f.current.count = 160;
    const original = f.request.getMockImplementation()!;
    f.request.mockImplementationOnce(original).mockResolvedValueOnce({
      ...turnPage(f.record(), "epoch"),
      history: { reset: true, hasOlder: true, hasNewer: false },
    });
    await f.subscribe();
    expect(f.onSyncing).toHaveBeenCalledOnce();
    expect(f.request.mock.calls.map(([req]) => req.method)).toEqual([
      "capabilities.get",
      "session.subscribe",
      "session.subscribe",
      "session.history",
      "session.subscribe",
    ]);
    expect(f.chat.messages).toEqual(f.record().messages.slice(-40));
  });
  it("ignores a superseded repair failure after another subscription to the same session", async () => {
    const f = harness();
    await f.subscribe();
    let reject!: (error: Error) => void;
    f.request.mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        }),
    );
    await act(async () => {
      expect(f.hook.onEvents([envelope(11, 12)])).toBe(false);
    });
    f.current.seq = 13;
    await f.subscribe();
    await act(async () => reject(new Error("stale")));
    expect(f.onSyncFailed).not.toHaveBeenCalled();
    expect(f.onError).not.toHaveBeenCalled();
    expect(f.hook.onEvents([envelope(13, 14)])).toEqual([envelope(13, 14)]);
  });
  it("ignores an obsolete page response after a session switch", async () => {
    const f = harness();
    await f.subscribe();
    let deliver!: (page: unknown) => void;
    const stale = turnPage(f.record(), "epoch", {
      sessionId: "a",
      hostEpoch: "epoch",
      before: "m80",
    });
    f.request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          deliver = resolve;
        }),
    );
    let inflight!: Promise<void>;
    const anchor = vi.fn();
    act(() => {
      inflight = f.hook.loadOlder(anchor);
    });
    f.sessionRef.current = "b";
    await f.subscribe();
    await act(async () => {
      deliver(stale);
      await inflight;
    });
    expect(anchor).not.toHaveBeenCalled();
    expect(f.chat.messages).toEqual(f.record().messages.slice(-40));
  });
  it("discards pending reads when the same session loses its workspace grant", async () => {
    const f = harness();
    await f.subscribe();
    const anchor = vi.fn();
    await act(async () => {
      const inflight = f.hook.loadOlder(anchor);
      f.workspaceRef.current = undefined;
      f.setChat({ messages: [], activeTurnId: null });
      await inflight;
    });
    expect(f.chat.messages).toEqual([]);
    expect(anchor).not.toHaveBeenCalled();
  });
  it("replaces a streaming placeholder from durable history when a disconnect spans multiple pages", async () => {
    const f = harness(48);
    await f.subscribe();
    await act(async () => {
      f.setChat((previous) => ({
        ...previous,
        activeTurnId: "m47",
        messages: previous.messages.map((m) =>
          m.id === "m47"
            ? { ...m, isStreaming: true, content: "unfinished" }
            : m,
        ),
      }));
    });
    f.current.count = 104;
    await f.subscribe();
    expect(f.chat.messages).toEqual(f.record().messages.slice(8));
    expect(f.chat.activeTurnId).toBeNull();
  });
  it("surfaces denied history reads and allows a retry without discarding current messages", async () => {
    const f = harness();
    await f.subscribe();
    f.request.mockRejectedValueOnce(new Error("FORBIDDEN"));
    await act(async () => {
      await f.hook.loadOlder(vi.fn());
    });
    expect(f.onError).toHaveBeenCalledWith("FORBIDDEN");
    expect(f.chat.messages).toHaveLength(40);
    expect(f.hook.loadingOlder).toBe(false);
    await act(async () => {
      await f.hook.loadOlder(vi.fn());
    });
    expect(f.chat.messages).toHaveLength(80);
  });
});
