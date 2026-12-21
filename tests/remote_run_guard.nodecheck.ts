import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  RemoteBridge,
  type RemoteHostClient,
} from "../src/main/remote/RemoteBridge";
import { SessionManager } from "../src/main/agent/SessionManager";
import { SessionStore } from "../src/main/session/sessionStore";
import { saveCrons } from "../src/main/agent/tools/cronTools";
import { WorkspaceController } from "../src/main/workspaces/WorkspaceController";
import {
  HOST_PROTOCOL_VERSION,
  type HostMessage,
  type HostEventEnvelope,
} from "../src/shared/agentHostProtocol";
import type { RemoteReply } from "../src/shared/remoteProtocol";

// Run the real Host dispatcher, SessionManager and workspace/session stores.
// Only model execution, native indexing and unrelated document tools are stubbed.
class Engine extends EventEmitter {
  finish!: (reason: string) => void;
  run() {
    return new Promise((resolve) => {
      this.finish = (reason) => resolve({ reason });
    });
  }
  abort = vi.fn(() => this.finish?.("aborted"));
  respondApproval = vi.fn();
  getStatus = () => "idle";
  getConversationHistory = () => [];
  setPermissionMode() {}
  setMaxSteps() {}
  setConversationHistory() {}
  setSessionReadOnly() {}
  setSessionCronContext() {}
  setSessionCronWriteBoundary() {}
  async afterTurn() {}
  async dispose() {}
  ask(id: string) {
    this.emit("event", {
      type: "approval_required",
      request: {
        id,
        toolCallId: id,
        toolName: "test",
        arguments: {},
        promptMessage: "Allow?",
        timestamp: Date.now(),
      },
    });
  }
}
const engines = new Map<string, Engine>();
vi.mock("../src/main/agent", () => ({
  createDefaultAgentEngine({ sessionId }: { sessionId: string }) {
    const engine = new Engine();
    engines.set(sessionId, engine);
    return engine;
  },
}));
vi.mock("../src/main/session/SQLiteIndexService", () => ({
  SQLiteIndexService: class {
    async init() {}
    async refresh() {}
    async close() {}
  },
}));
vi.mock("../src/main/agent/tools/wordTools", () => ({
  closeHeadlessSessions() {},
}));
vi.mock("../src/main/agent/tools/docxTools", () => ({}));

const hostEpoch = randomUUID();
const events: HostEventEnvelope[] = [];
const port = Object.assign(new EventEmitter(), {
  postMessage(message: HostMessage) {
    if (message.type === "response") port.emit(message.requestId, message);
    if (message.type === "events") {
      events.push(...message.batch);
      port.emit("events", message.batch);
    }
  },
});
const host: RemoteHostClient = {
  async ensureStarted() {},
  subscribeEvents(fn) {
    port.on("events", fn);
    return () => port.off("events", fn);
  },
  async call(method, params) {
    const requestId = randomUUID();
    const response = once(port, requestId);
    port.emit("message", {
      data: {
        type: "request",
        protocolVersion: HOST_PROTOCOL_VERSION,
        requestId,
        hostEpoch,
        method,
        params,
      },
    });
    const [reply] = await response;
    if (reply.error)
      throw Object.assign(new Error(reply.error.message), reply.error);
    return reply.result;
  },
};
let workspace: string;
let workspaceId: string;
let initialized = false;
const originalPort = Object.getOwnPropertyDescriptor(process, "parentPort");
beforeAll(async () => {
  workspace = await mkdtemp(join(tmpdir(), "nexus-run-guard-"));
  vi.stubEnv("NEXUS_HOST_EPOCH", hostEpoch);
  Object.assign(process, { parentPort: port });
  await import("../src/main/host/entry");
  await host.call("init", {
    sessionDir: join(workspace, "sessions"),
    indexDir: join(workspace, "index"),
    workspaceRoot: workspace,
    providerConfig: {},
  });
  initialized = true;
  workspaceId = (await host.call("workspace.catalog")).workspaces[0].id;
});
afterAll(async () => {
  if (initialized) await host.call("shutdown");
  if (originalPort) Object.defineProperty(process, "parentPort", originalPort);
  else Reflect.deleteProperty(process, "parentPort");
  vi.unstubAllEnvs();
  if (workspace) await rm(workspace, { recursive: true, force: true });
});

async function fixture() {
  const { id: sessionId } = await host.call("session.create", {
    title: "Run guard",
    workspace,
    workspaceId,
  });
  const scope = { sessionId, workspaceId };
  const send = () => host.call("send", { ...scope, workspace, prompt: "test" });
  const first = await send();
  const engine = engines.get(sessionId)!;
  const grants = [workspaceId];
  const request = async (
    method: string,
    params: object = {},
    pathOnly = false,
  ) => {
    const id = randomUUID();
    let response!: Extract<RemoteReply, { type: "response" }>;
    const bridge = new RemoteBridge(
      host,
      () => (pathOnly ? [workspace] : []),
      (reply) => {
        if (reply.type === "response" && reply.id === id) response = reply;
      },
      pathOnly ? undefined : () => grants,
    );
    try {
      await bridge.receive({ version: 1, id, request: { method, params } });
      return response;
    } finally {
      bridge.close();
    }
  };
  return { scope, send, first, engine, request, grants };
}

it("advertises run-bound actions and identifies the same live turn in snapshots and events", async () => {
  const { scope, first, request } = await fixture();
  expect((await request("capabilities.get")).result).toMatchObject({
    runGuard: true,
  });
  expect(
    events.find(
      (e) => e.sessionId === scope.sessionId && e.event.type === "turn_started",
    ),
  ).toMatchObject({
    runId: first.runId,
    event: { runId: first.runId },
  });
  for (const turns of [undefined, true]) {
    expect(
      (await request("session.subscribe", { ...scope, turns })).result,
    ).toMatchObject({
      session: { runtime: { runId: first.runId } },
    });
  }
  expect(
    await request("turn.abort", { ...scope, expectedRunId: first.runId }),
  ).toMatchObject({ result: true });
  const { runtime } = await host.call("session.get", { id: scope.sessionId });
  expect(runtime.runId).toBeUndefined();
  expect(runtime.status).toBe("idle");
  expect(
    (await request("turn.abort", { ...scope, expectedRunId: first.runId }))
      .error?.code,
  ).toBe("STALE_RUN");
});

it("rechecks after awaited workspace authorization when A finishes and B starts before A's abort executes", async () => {
  const { scope, first, engine, send, request } = await fixture();
  const checked = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const original = WorkspaceController.prototype.assertSession;
  const check = vi
    .spyOn(WorkspaceController.prototype, "assertSession")
    .mockImplementationOnce(async function (
      this: WorkspaceController,
      ...args
    ) {
      const grant = await original.apply(this, args);
      checked.resolve();
      await resume.promise;
      return grant;
    });
  const stop = host.call("abort", { ...scope, expectedRunId: first.runId });
  let second;
  try {
    await checked.promise;
    engine.finish("completed");
    await vi.waitFor(() =>
      expect(
        events.some(
          (e) =>
            e.runId === first.runId &&
            e.event.type === "status_change" &&
            e.event.status === "completed",
        ),
      ).toBe(true),
    );
    second = await send();
  } finally {
    check.mockRestore();
    resume.resolve();
  }
  await expect(stop).rejects.toMatchObject({ code: "STALE_RUN" });
  expect(
    (await request("turn.abort", { ...scope, expectedRunId: first.runId }))
      .error?.code,
  ).toBe("STALE_RUN");
  expect(engine.abort).not.toHaveBeenCalled();
  expect(
    (await host.call("session.get", { id: scope.sessionId })).runtime.runId,
  ).toBe(second.runId);
  expect(
    (await request("turn.abort", { ...scope, expectedRunId: second.runId }))
      .result,
  ).toBe(true);
  expect(engine.abort).toHaveBeenCalledTimes(1);
});

it("consumes a pending approval only once across two phones and leaves the next request intact", async () => {
  const { scope, first, engine, request } = await fixture();
  engine.ask("a");
  engine.ask("b");
  const answer = {
    ...scope,
    expectedRunId: first.runId,
    requestId: "a",
    approved: true,
  };
  const stale = { ...answer, expectedRunId: randomUUID() };
  expect((await request("approval.respond", stale)).result).toBe(false);
  expect(engine.respondApproval).not.toHaveBeenCalled();
  const replies = await Promise.all(
    [true, false].map((approved) =>
      request("approval.respond", { ...answer, approved }),
    ),
  );
  expect(replies.map((r) => r.result).sort()).toEqual([false, true]);
  expect(engine.respondApproval).toHaveBeenCalledTimes(1);
  expect(
    events.filter(
      (e) => e.runId === first.runId && e.event.type === "approval_resolved",
    ),
  ).toHaveLength(1);
  const { runtime } = await host.call("session.get", { id: scope.sessionId });
  expect(runtime.pendingApprovals).toEqual([
    expect.objectContaining({ id: "b" }),
  ]);
  expect((await request("turn.abort", scope)).result).toBe(true);
  expect(
    (await request("approval.respond", { ...answer, requestId: "b" })).result,
  ).toBe(false);
});

it("keeps identically named pending approvals scoped to the selected session", async () => {
  const a = await fixture();
  const b = await fixture();
  a.engine.ask("same-id");
  b.engine.ask("same-id");
  const verdict = { requestId: "same-id", approved: false };
  expect(
    (await a.request("approval.respond", { ...a.scope, ...verdict })).result,
  ).toBe(true);
  expect(a.engine.respondApproval).toHaveBeenCalledTimes(1);
  expect(b.engine.respondApproval).not.toHaveBeenCalled();
  expect(
    (await b.request("approval.respond", { ...b.scope, ...verdict })).result,
  ).toBe(true);
  expect(b.engine.respondApproval).toHaveBeenCalledTimes(1);
  await Promise.all([a, b].map((f) => f.request("turn.abort", f.scope)));
});

it("does not let an expired approval timer from A resolve an identically named request in B", async () => {
  const id = randomUUID();
  saveCrons(workspace, [
    {
      id,
      prompt: "test",
      paused: true,
      schedule: "0 0 * * *",
      createdAt: new Date().toISOString(),
    },
  ]);
  const scope = { sessionId: "cron-" + id, workspaceId };
  const send = () => host.call("send", { ...scope, workspace, prompt: "test" });
  const first = await send();
  const engine = engines.get(scope.sessionId)!;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    engine.ask("reused");
    engine.ask("reused");
    vi.advanceTimersByTime(1000);
    await host.call("abort", { ...scope, expectedRunId: first.runId });
    const second = await send();
    engine.ask("reused");
    const staleApproval = await host.call("approval", {
      ...scope,
      requestId: "reused",
      verdict: { approved: true },
      expectedRunId: first.runId,
    });
    expect(staleApproval).toBe(false);
    vi.advanceTimersByTime(599000);
    expect(engine.respondApproval).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(engine.respondApproval).toHaveBeenCalledTimes(1);
    expect(engine.respondApproval).toHaveBeenCalledWith(
      "reused",
      false,
      expect.any(String),
      undefined,
      undefined,
      undefined,
    );
    await host.call("abort", { ...scope, expectedRunId: second.runId });
  } finally {
    vi.useRealTimers();
  }
});

it("rejects malformed, unscoped and unauthorized actions, retaining legacy scoped abort", async () => {
  const { scope, first, engine, request } = await fixture();
  for (const expectedRunId of ["", null, 123]) {
    expect(
      (await request("turn.abort", { ...scope, expectedRunId })).error?.code,
    ).toBe("INVALID_REQUEST");
  }
  expect(
    (
      await request("turn.abort", {
        ...scope,
        workspaceId: "unavailable",
        expectedRunId: first.runId,
      })
    ).error?.code,
  ).toBe("FORBIDDEN");
  await expect(
    host.call("abort", { expectedRunId: first.runId }),
  ).rejects.toMatchObject({ code: "STALE_RUN" });
  expect(engine.abort).not.toHaveBeenCalled();
  expect((await request("turn.abort", scope)).result).toBe(true);
  expect(engine.abort).toHaveBeenCalledTimes(1);
});

it("reads the current session revision without loading a transcript, flushing or broadcasting", async () => {
  const { scope, engine, request } = await fixture();
  const { sessionId } = scope;
  expect((await request("capabilities.get")).result).toMatchObject({
    sessionRevision: true,
  });
  const before = events.length;
  const seq = events.filter((e) => e.sessionId === sessionId).at(-1)!.seq;
  const read = vi.spyOn(SessionStore.prototype, "getSession");
  const flush = vi.spyOn(SessionManager.prototype, "flushAll");
  try {
    for (const reply of [
      await request("session.revision", scope),
      await request("session.revision", { sessionId }),
      await request("session.revision", { sessionId }, true),
    ]) {
      expect(reply.result).toEqual({ hostEpoch, seq });
    }
    expect(events).toHaveLength(before);
    expect(read).not.toHaveBeenCalled();
    expect(flush).not.toHaveBeenCalled();
  } finally {
    read.mockRestore();
    flush.mockRestore();
  }

  engine.finish("completed");
  await vi.waitFor(() =>
    expect(
      events.filter((e) => e.sessionId === sessionId).at(-1)?.event,
    ).toMatchObject({ type: "status_change", status: "completed" }),
  );
  const terminal = events.filter((e) => e.sessionId === sessionId).at(-1)!;
  // The phone got the penultimate event only. There will be no further deltas.
  const lastDelivered = terminal.prevSeq!;
  const count = events.length;
  expect((await request("session.revision", scope)).result).toEqual({
    hostEpoch,
    seq: terminal.seq,
  });
  expect(terminal.seq).toBeGreaterThan(lastDelivered);
  expect(events).toHaveLength(count);
  const idle = await host.call("session.create", {
    workspace,
    workspaceId,
    title: "No events",
  });
  expect(
    (await request("session.revision", { sessionId: idle.id, workspaceId }))
      .result,
  ).toEqual({ hostEpoch, seq: 0 });
});

it("withholds a session revision if the phone loses access during the host check", async () => {
  const { scope, request, grants } = await fixture();
  const original = WorkspaceController.prototype.assertSession;
  const check = vi
    .spyOn(WorkspaceController.prototype, "assertSession")
    .mockImplementationOnce(async function (
      this: WorkspaceController,
      ...args
    ) {
      const workspace = await original.apply(this, args);
      grants.length = 0;
      return workspace;
    });
  try {
    const reply = await request("session.revision", scope);
    expect(check).toHaveBeenCalledWith(scope.sessionId, scope.workspaceId);
    expect(reply.error?.code).toBe("FORBIDDEN");
    expect(reply.result).toBeUndefined();
  } finally {
    check.mockRestore();
    await host.call("abort", scope);
  }
});

it("revalidates revision access on the host and rejects unknown or cross-workspace sessions", async () => {
  const { scope, request } = await fixture();
  for (const target of [
    { ...scope, workspaceId: "not-granted" },
    { ...scope, sessionId: randomUUID() },
  ]) {
    expect((await request("session.revision", target)).error?.code).toBe(
      "FORBIDDEN",
    );
    await expect(host.call("remote.revision", target)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  }
  expect(
    (await request("session.revision", { ...scope, turns: true })).error?.code,
  ).toBe("INVALID_REQUEST");
  expect((await request("turn.abort", scope)).result).toBe(true);
  await host.call("session.delete", { id: scope.sessionId });
  expect((await request("session.revision", scope)).error?.code).toBe(
    "FORBIDDEN",
  );
});

// Delay the response after reading real session bytes. Allows turn transitions
// in the window between a disk snapshot and its outbound event cursor.
function pauseRead() {
  const captured =
    Promise.withResolvers<Awaited<ReturnType<SessionStore["getSession"]>>>();
  const release = Promise.withResolvers<void>();
  const original = SessionStore.prototype.getSession;
  const spy = vi
    .spyOn(SessionStore.prototype, "getSession")
    .mockImplementationOnce(async function (this: SessionStore, id) {
      const record = await original.call(this, id);
      captured.resolve(record);
      await release.promise;
      return record;
    });
  return { captured: captured.promise, release: release.resolve, spy };
}

async function completeRun(engine: Engine, runId: string) {
  engine.emit("event", { type: "message_delta", delta: "durable reply" });
  engine.finish("completed");
  await vi.waitFor(() =>
    expect(events.filter((e) => e.runId === runId).at(-1)?.event).toMatchObject(
      { type: "status_change", status: "completed" },
    ),
  );
  return events.filter((e) => e.runId === runId).at(-1)!.seq;
}

it.each(["streaming", "idle"])(
  "resamples a %s snapshot if a turn commits during the read",
  async (initial) => {
    const { scope, first, engine, send, request } = await fixture();
    if (initial === "idle") await host.call("abort", scope);
    const read = pauseRead();
    try {
      const pending = request("session.subscribe", { ...scope, turns: true });
      const old = await read.captured;
      if (initial === "streaming")
        expect(old?.messages.at(-1)?.isStreaming).toBe(true);
      const active = initial === "streaming" ? first : await send();
      const seq = await completeRun(engine, active.runId);
      read.release();
      const reply = await pending;
      expect(reply.result).toMatchObject({
        hostEpoch,
        seq,
        session: {
          runtime: { status: "idle" },
          messages: expect.arrayContaining([
            expect.objectContaining({ id: active.userMessageId, role: "user" }),
            expect.objectContaining({
              id: active.assistantMessageId,
              content: "durable reply",
              isStreaming: false,
            }),
          ]),
        },
        history: { lastId: active.assistantMessageId },
      });
    } finally {
      read.release();
      read.spy.mockRestore();
    }
  },
);

it("uses the live turn during a snapshot without rereading for each emitted delta", async () => {
  const { scope, first, engine, request } = await fixture();
  const read = pauseRead();
  try {
    const pending = request("session.subscribe", scope);
    await read.captured;
    for (let i = 0; i < 12; i++) {
      engine.emit("event", { type: "message_delta", delta: "A" });
      engine.emit("event", { type: "status_change", status: "thinking" });
    }
    read.release();
    const reply = await pending;
    expect(read.spy).toHaveBeenCalledTimes(1);
    expect(reply.result).toMatchObject({
      seq: events.filter((e) => e.sessionId === scope.sessionId).at(-1)!.seq,
      session: {
        runtime: { runId: first.runId },
        messages: expect.arrayContaining([
          expect.objectContaining({
            id: first.assistantMessageId,
            isStreaming: true,
            blocks: [expect.objectContaining({ content: "A".repeat(12) })],
          }),
        ]),
      },
    });
  } finally {
    read.release();
    read.spy.mockRestore();
    await host.call("abort", scope);
  }
});

it("withholds a snapshot if the session binding was removed during the disk read", async () => {
  const { scope, request } = await fixture();
  await host.call("abort", scope);
  const read = pauseRead();
  try {
    const pending = request("session.subscribe", scope);
    await read.captured;
    await host.call("session.delete", { id: scope.sessionId });
    read.release();
    const reply = await pending;
    expect(reply.error?.code).toBe("FORBIDDEN");
    expect(reply.result).toBeUndefined();
  } finally {
    read.release();
    read.spy.mockRestore();
  }
});

it("resamples a snapshot when the reserved turn publishes its user message during the read", async () => {
  const { scope, send, request } = await fixture();
  await host.call("abort", scope);
  const reserved = Promise.withResolvers<void>();
  const start = Promise.withResolvers<void>();
  const original = SessionStore.prototype.beginTurn;
  const begin = vi
    .spyOn(SessionStore.prototype, "beginTurn")
    .mockImplementationOnce(async function (this: SessionStore, ...args) {
      reserved.resolve();
      await start.promise;
      return original.apply(this, args);
    });
  const sending = send();
  await reserved.promise;
  const read = pauseRead();
  try {
    const pending = request("session.subscribe", scope);
    await read.captured;
    start.resolve();
    const active = await sending;
    read.release();
    expect((await pending).result).toMatchObject({
      session: {
        runtime: { runId: active.runId },
        messages: expect.arrayContaining([
          expect.objectContaining({ id: active.userMessageId, role: "user" }),
          expect.objectContaining({
            id: active.assistantMessageId,
            isStreaming: true,
          }),
        ]),
      },
    });
  } finally {
    start.resolve();
    read.release();
    begin.mockRestore();
    read.spy.mockRestore();
    await host.call("abort", scope);
  }
});

it("does not expose an unpublished reservation in a snapshot when turn setup fails", async () => {
  const { scope, send, request } = await fixture();
  await host.call("abort", scope);
  const reserved = Promise.withResolvers<string>();
  const fail = Promise.withResolvers<void>();
  const original = SessionStore.prototype.beginTurn;
  const begin = vi
    .spyOn(SessionStore.prototype, "beginTurn")
    .mockImplementationOnce(async function (this: SessionStore, ...args) {
      await original.apply(this, args);
      reserved.resolve(args[2].userMessageId);
      await fail.promise;
      throw new Error("setup failed");
    });
  const sending = send();
  try {
    const unpublished = await reserved.promise;
    const reply = await request("session.subscribe", scope);
    expect(reply.result).toMatchObject({
      session: {
        runtime: { status: "idle" },
        messages: expect.not.arrayContaining([
          expect.objectContaining({ id: unpublished }),
        ]),
      },
    });
    const { session } =
      reply.result as import("../src/shared/remoteProtocol").RemoteSnapshot;
    expect(session.runtime?.runId).toBeUndefined();
    expect(session.messages.some((m) => m.isStreaming)).toBe(false);
    expect(session.activeLeafId).toBe(session.messages.at(-1)?.id);
  } finally {
    fail.resolve();
    await expect(sending).rejects.toThrow("setup failed");
    begin.mockRestore();
  }
});

it("ignores a transient streaming snapshot if setup starts and fails without any published events during a single read", async () => {
  const { scope, send, request } = await fixture();
  await host.call("abort", scope);
  const before = events.length;
  const written = Promise.withResolvers<void>();
  const fail = Promise.withResolvers<void>();
  const originalBegin = SessionStore.prototype.beginTurn;
  const originalRead = SessionStore.prototype.getSession;
  const begin = vi
    .spyOn(SessionStore.prototype, "beginTurn")
    .mockImplementationOnce(async function (this: SessionStore, ...args) {
      await originalBegin.apply(this, args);
      written.resolve();
      await fail.promise;
      throw new Error("setup failed");
    });
  const read = vi
    .spyOn(SessionStore.prototype, "getSession")
    .mockImplementationOnce(async function (this: SessionStore, id) {
      const sending = send();
      await written.promise;
      const staged = await originalRead.call(this, id);
      fail.resolve();
      await expect(sending).rejects.toThrow("setup failed");
      expect(staged?.messages.at(-1)?.isStreaming).toBe(true);
      return staged;
    });
  try {
    const reply = await request("session.subscribe", scope);
    expect(events).toHaveLength(before);
    const { session } =
      reply.result as import("../src/shared/remoteProtocol").RemoteSnapshot;
    expect(session.runtime?.status).toBe("idle");
    expect(session.messages.some((m) => m.isStreaming)).toBe(false);
  } finally {
    fail.resolve();
    read.mockRestore();
    begin.mockRestore();
  }
});
