import { createHash, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import type { RemoteHostClient } from "../src/main/remote/RemoteBridge";
import { remoteTurnFingerprint } from "../src/main/remote/remoteModels";
import { SessionStore } from "../src/main/session/sessionStore";
import { WorkspaceController } from "../src/main/workspaces/WorkspaceController";
import {
  HOST_PROTOCOL_VERSION,
  type HostMessage,
  type HostEventEnvelope,
} from "../src/shared/agentHostProtocol";
import type { PermissionMode } from "../src/shared/types";

// Run the real Host dispatcher, SessionManager and workspace/session stores.
// Only model execution, native indexing and unrelated document tools are stubbed.
class Engine extends EventEmitter {
  finish!: (reason: string) => void;
  run = vi.fn(() => {
    return new Promise((resolve) => {
      this.finish = (reason) => resolve({ reason });
    });
  });
  abort = vi.fn(() => this.finish?.("aborted"));
  respondApproval = vi.fn();
  getStatus = () => "idle";
  getConversationHistory = () => [];
  mode: PermissionMode = "ask";
  readonlySession = false;
  getPermissionMode() {
    return this.mode;
  }
  setPermissionMode(mode: PermissionMode) {
    this.mode = mode;
  }
  setMaxSteps() {}
  setConversationHistory() {}
  setSessionReadOnly(readonly: boolean) {
    this.readonlySession = readonly;
  }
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
  workspace = await mkdtemp(join(tmpdir(), "nexus-permission-turn-"));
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

afterEach(async () => {
  vi.restoreAllMocks();
  await host.call("abort");
  await host.call("permission.set", "ask");
});
const modes = ["plan", "ask", "guarded", "bypass"] as const;
async function scope() {
  const { id: sessionId } = await host.call("session.create", {
    workspace,
    workspaceId,
    title: "Permissions",
  });
  return {
    sessionId,
    workspaceId,
    workspace,
    prompt: "Read the current folder",
    remoteCommandId: randomUUID(),
  };
}
const unavailable = { code: "PERMISSION_MODE_UNAVAILABLE" };

it("routes plan revisions only to the matching pending request without approving it", async () => {
  expect(await host.call("remote.capabilities")).toMatchObject({ planFeedback: true });
  const target = await scope();
  const { sessionId, workspaceId } = target;
  const { runId } = await host.call("send", target);
  const engine = engines.get(sessionId)!;
  await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(1));
  engine.ask("ordinary");
  engine.emit("event", {
    type: "approval_required",
    request: {
      id: "plan", toolCallId: "p", toolName: "ExitPlanMode",
      arguments: { plan: "# Analyze" }, promptMessage: "Plan?", timestamp: Date.now(),
    },
  });
  const revise = (requestId: string, reason: string, approved = false) =>
    host.call("approval", { sessionId, workspaceId, expectedRunId: runId, requestId,
      planFeedback: true, verdict: { approved, reason } });
  expect(await revise("ordinary", "try again")).toBe(false);
  expect(await revise("missing", "try again")).toBe(false);
  expect(await revise("plan", "   ")).toBe(false);
  expect(await revise("plan", "x".repeat(2001))).toBe(false);
  expect(await revise("plan", "try again", true)).toBe(false);
  expect(await host.call("approval", {
    sessionId, workspaceId, requestId: "plan", planFeedback: true, verdict: { approved: false, reason: "stale" },
  })).toBe(false);
  expect(engine.respondApproval).not.toHaveBeenCalled();
  expect(await revise("plan", "try again")).toBe(true);
  expect(await revise("plan", "try again")).toBe(false);
  expect(engine.respondApproval).toHaveBeenCalledTimes(1);
  expect(engine.respondApproval.mock.calls[0].slice(0, 3)).toEqual(["plan", false, "try again"]);
});

it("rejects stale queue admission if another turn finished between the probe and send", async () => {
  const target = await scope();
  const { sessionId, workspaceId } = target;
  const probe = await host.call("remote.queueState", {
    sessionId,
    workspaceId,
  });
  await host.call("send", target);
  const engine = engines.get(sessionId)!;
  await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(1));
  engine.finish("completed");
  await vi.waitFor(async () =>
    expect(
      (await host.call("remote.queueState", { sessionId, workspaceId })).runId,
    ).toBeUndefined(),
  );
  await expect(
    host.call("send", {
      ...target,
      remoteCommandId: randomUUID(),
      queuePredecessor: {
        hostEpoch: probe.hostEpoch,
        lastRunId: probe.lastRunId,
      },
    }),
  ).rejects.toMatchObject({ code: "STALE_RUN" });
  expect(engine.run).toHaveBeenCalledTimes(1);
});

it("interrupts only a confirmed matching turn and deduplicates the queued send across reconnects", async () => {
  const { RemoteTaskQueue } = await import(
    "../src/main/remote/RemoteTaskQueue"
  );
  const queue = new RemoteTaskQueue(host);
  const target = await scope();
  const { sessionId, workspaceId } = target;
  const access = {
    sessionId,
    workspaceId,
    workspace,
    phoneId: "one",
    allowed: () => true,
  };
  const { runId } = await host.call("send", target);
  const engine = engines.get(sessionId)!;
  try {
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(1));
    const command = {
      sessionId,
      workspaceId,
      expectedRunId: runId,
      confirmed: true,
    };
    await expect(
      host.call("remote.queueInterrupt", { ...command, confirmed: false }),
    ).rejects.toBeTruthy();
    await expect(
      host.call("remote.queueInterrupt", {
        ...command,
        expectedRunId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "STALE_RUN" });
    await expect(
      host.call("remote.queueInterrupt", {
        ...command,
        remotePermissionMode: "bypass",
      }),
    ).rejects.toMatchObject(unavailable);
    engine.ask("review-first");
    await expect(
      host.call("remote.queueInterrupt", command),
    ).rejects.toMatchObject({ code: "APPROVAL_PENDING" });
    expect(engine.abort).not.toHaveBeenCalled();
    expect(
      await host.call("approval", {
        sessionId,
        workspaceId,
        expectedRunId: runId,
        requestId: "review-first",
        verdict: { approved: true },
      }),
    ).toBe(true);
    const queued = {
      action: "enqueue",
      sessionId,
      workspaceId,
      operationId: randomUUID(),
      revision: 0,
      prompt: "next",
      permissionMode: "plan",
    } as const;
    const first = await queue.request(access, queued);
    await queue.request(access, {
      action: "interrupt",
      ...command,
      confirmed: true,
      operationId: randomUUID(),
      id: first.items[0].id,
      revision: first.revision,
    });
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(2), {
      timeout: 5500,
    });
    expect(engine.abort).toHaveBeenCalledTimes(1);
    expect(engine.mode).toBe("plan");
    engine.finish("completed");
    await vi.waitFor(async () =>
      expect(
        (await host.call("remote.queueState", { sessionId, workspaceId }))
          .runId,
      ).toBeUndefined(),
    );
    queue.clear();
    await queue.request(access, queued);
    await vi.waitFor(async () =>
      expect((await queue.request(access)).items).toHaveLength(0),
    );
    expect(engine.run).toHaveBeenCalledTimes(2);
  } finally {
    queue.close();
  }
});

it("advances phone queue after a committed turn, holds at approval, and pauses when stopped", async () => {
  const { RemoteTaskQueue } = await import(
    "../src/main/remote/RemoteTaskQueue"
  );
  const queue = new RemoteTaskQueue(host);
  const target = await scope();
  const { sessionId, workspaceId } = target;
  const access = {
    sessionId,
    workspaceId,
    workspace,
    phoneId: "queue-phone",
    allowed: () => true,
  };
  try {
    expect(await host.call("remote.capabilities")).toMatchObject({
      taskQueue: true,
    });
    await host.call("send", target);
    const engine = engines.get(sessionId)!;
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(1));
    engine.ask("queue-action");
    const add = async (prompt: string) =>
      queue.request(access, {
        sessionId,
        workspaceId,
        revision: (await queue.request(access)).revision,
        operationId: randomUUID(),
        action: "enqueue",
        prompt,
        permissionMode: "plan",
      });
    await add("second");
    await add("third");
    expect(
      (await host.call("remote.queueState", { sessionId, workspaceId })).runId,
    ).toBeTruthy();
    expect(
      await host.call("approval", {
        sessionId,
        requestId: "queue-action",
        verdict: { approved: true },
      }),
    ).toBe(true);
    expect(engine.run).toHaveBeenCalledTimes(1);
    engine.finish("completed");
    await vi.waitFor(() => expect(engine.run).toHaveBeenCalledTimes(2), {
      timeout: 5500,
    });
    expect(engine.mode).toBe("plan");
    expect(engine.readonlySession).toBe(true);
    await host.call("abort", { sessionId, workspaceId });
    await vi.waitFor(
      async () =>
        expect(await queue.request(access)).toMatchObject({
          paused: true,
          items: [{ prompt: "third" }],
        }),
      { timeout: 5500 },
    );
    expect(engine.run).toHaveBeenCalledTimes(2);
  } finally {
    queue.close();
  }
});

it.each(modes)(
  "advertises and enforces desktop ceiling %s",
  async (ceiling) => {
    await host.call("permission.set", ceiling);
    const permissionModes = modes.slice(0, modes.indexOf(ceiling) + 1);
    expect(await host.call("remote.capabilities")).toMatchObject({
      desktopPermissionMode: ceiling,
      permissionModes,
    });
    for (const remotePermissionMode of modes) {
      const request = await scope();
      const send = host.call("send", { ...request, remotePermissionMode });
      if (!permissionModes.includes(remotePermissionMode)) {
        await expect(send).rejects.toMatchObject(unavailable);
        expect(engines.has(request.sessionId)).toBe(false);
        expect(
          (await host.call("session.get", { id: request.sessionId })).messages,
        ).toEqual([]);
        continue;
      }
      await send;
      const engine = engines.get(request.sessionId)!;
      expect(engine.mode).toBe(remotePermissionMode);
      expect(engine.readonlySession).toBe(remotePermissionMode === "plan");
      expect(await host.call("permission.get")).toBe(ceiling);
      await host.call("abort", request);
      expect(engine.mode).toBe(ceiling);
      expect(engine.readonlySession).toBe(false);
    }
  },
);
it.each([
  { remotePermissionMode: "auto" },
  { remotePermissionMode: "plan", remoteCommandId: undefined },
  { remotePermissionMode: "plan", permissionMode: "auto" },
  { remotePermissionMode: "ask", writeAccess: "readonly" },
])(
  "rejects invalid or ambiguous authority before writing a journal %#",
  async (patch) => {
    const request = await scope();
    await expect(host.call("send", { ...request, ...patch })).rejects.toThrow();
    expect(
      (await host.call("session.get", { id: request.sessionId })).messages,
    ).toEqual([]);
  },
);

it("pins selected modes across desktop increases and only tightens active remote turns", async () => {
  await host.call("permission.set", "guarded");
  const a = await scope(),
    b = await scope(),
    c = await scope();
  await Promise.all([
    host.call("send", { ...a, remotePermissionMode: "ask" }),
    host.call("send", { ...b, remotePermissionMode: "guarded" }),
    host.call("send", { ...c, remoteCommandId: undefined }),
  ]);
  const states = () => [a, b, c].map((s) => engines.get(s.sessionId)!.mode);
  await host.call("permission.set", "bypass");
  expect(states()).toEqual(["ask", "guarded", "bypass"]);
  await host.call("permission.set", "ask");
  expect(states()).toEqual(["ask", "ask", "ask"]);
  await host.call("permission.set", "plan");
  expect(states()).toEqual(["plan", "plan", "plan"]);
  await host.call("permission.set", "bypass");
  expect(states()).toEqual(["plan", "plan", "bypass"]);
  expect(engines.get(b.sessionId)!.readonlySession).toBe(true);
  await host.call("abort", b);
  await host.call("send", { ...b, remoteCommandId: randomUUID() });
  expect(engines.get(b.sessionId)!.mode).toBe("bypass");
  expect(engines.get(b.sessionId)!.readonlySession).toBe(false);
});
it("marks explicit approvals in live events and snapshots and rejects an ambiguous desktop approval", async () => {
  await host.call("permission.set", "bypass");
  const a = await scope(),
    b = await scope();
  const turn = await host.call("send", { ...a, remotePermissionMode: "ask" });
  await host.call("send", { ...b, remoteCommandId: undefined });
  const first = engines.get(a.sessionId)!,
    second = engines.get(b.sessionId)!;
  first.ask("same");
  second.ask("same");
  const approval = (id: string) =>
    events.find(
      (e) => e.sessionId === id && e.event.type === "approval_required",
    )?.event;
  await vi.waitFor(() =>
    expect(approval(a.sessionId)).toMatchObject({
      request: { skipDesktopAutoApproval: true, expectedRunId: turn.runId },
    }),
  );
  expect(approval(b.sessionId)).not.toHaveProperty(
    "request.skipDesktopAutoApproval",
  );
  const snapshot = await host.call("remote.snapshot", {
    id: a.sessionId,
    workspaceId,
  });
  expect(snapshot.session.runtime.pendingApprovals).toMatchObject([
    { id: "same", skipDesktopAutoApproval: true, expectedRunId: turn.runId },
  ]);
  const answer = { requestId: "same", verdict: { approved: true } };
  expect(await host.call("approval", answer)).toBe(false);
  expect(first.respondApproval).not.toHaveBeenCalled();
  expect(second.respondApproval).not.toHaveBeenCalled();
  expect(
    await host.call("approval", { ...answer, sessionId: b.sessionId }),
  ).toBe(true);
  expect(await host.call("approval", answer)).toBe(false);
  expect(
    await host.call("approval", {
      ...answer,
      sessionId: a.sessionId,
      expectedRunId: turn.runId,
    }),
  ).toBe(true);
  expect(first.respondApproval).toHaveBeenCalledTimes(1);
  expect(second.respondApproval).toHaveBeenCalledTimes(1);
});
it("does not allow an old manual click to accept the same request ID in a new phone turn", async () => {
  const s = await scope();
  const old = await host.call("send", { ...s, remotePermissionMode: "ask" });
  engines.get(s.sessionId)!.ask("repeat");
  await host.call("abort", s);
  const next = await host.call("send", {
    ...s,
    remoteCommandId: randomUUID(),
    remotePermissionMode: "ask",
  });
  engines.get(s.sessionId)!.ask("repeat");
  const answer = {
    sessionId: s.sessionId,
    requestId: "repeat",
    verdict: { approved: true },
  };
  expect(
    await host.call("approval", { ...answer, expectedRunId: old.runId }),
  ).toBe(false);
  expect(await host.call("approval", answer)).toBe(false);
  expect(
    await host.call("approval", { ...answer, expectedRunId: next.runId }),
  ).toBe(true);
});
it("binds retries to the selected permission mode while preserving legacy fingerprints", async () => {
  const request = await scope();
  const legacy = createHash("sha256")
    .update(JSON.stringify([workspace, request.prompt]))
    .digest("hex");
  expect(remoteTurnFingerprint(request)).toBe(legacy);
  const hashes = modes.map((remotePermissionMode) =>
    remoteTurnFingerprint({ ...request, remotePermissionMode }),
  );
  expect(new Set([legacy, ...hashes]).size).toBe(5);
  await host.call("permission.set", "bypass");
  const input = { ...request, remotePermissionMode: "guarded" };
  const first = await host.call("send", input);
  await host.call("abort", request);
  await host.call("permission.set", "plan");
  await expect(host.call("send", input)).resolves.toEqual(first);
  await expect(host.call("send", request)).rejects.toMatchObject({
    code: "CONFLICT",
  });
  await expect(
    host.call("send", { ...input, remotePermissionMode: "plan" }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(engines.get(request.sessionId)!.run).toHaveBeenCalledTimes(1);
});
it("rechecks the ceiling after workspace admission before writing the turn", async () => {
  const request = { ...(await scope()), remotePermissionMode: "ask" };
  const admit = WorkspaceController.prototype.admit;
  vi.spyOn(WorkspaceController.prototype, "admit").mockImplementationOnce(
    async function (this: WorkspaceController, ...args) {
      const result = await admit.apply(this, args);
      await host.call("permission.set", "plan");
      return result;
    },
  );
  await expect(host.call("send", request)).rejects.toMatchObject(unavailable);
  expect(
    (await host.call("session.get", { id: request.sessionId })).messages,
  ).toEqual([]);
});
it("applies a stricter ceiling if a change races the final journal write", async () => {
  const request = { ...(await scope()), remotePermissionMode: "ask" };
  const begin = SessionStore.prototype.beginTurn;
  vi.spyOn(SessionStore.prototype, "beginTurn").mockImplementationOnce(
    async function (this: SessionStore, ...args) {
      await begin.apply(this, args);
      await host.call("permission.set", "plan");
    },
  );
  const result = await host.call("send", request);
  const engine = engines.get(request.sessionId)!;
  expect(engine.mode).toBe("plan");
  expect(engine.readonlySession).toBe(true);
  await expect(host.call("send", request)).resolves.toEqual(result);
  expect(engine.run).toHaveBeenCalledTimes(1);
});
it("resets an explicit turn on failure before publication", async () => {
  await host.call("permission.set", "guarded");
  const request = await scope();
  vi.spyOn(Engine.prototype, "setPermissionMode").mockImplementation(function (
    this: Engine,
    mode: PermissionMode,
  ) {
    this.mode = mode;
    if (mode === "plan") throw new Error("injected failure");
  });
  await expect(
    host.call("send", { ...request, remotePermissionMode: "plan" }),
  ).rejects.toThrow("injected failure");
  const engine = engines.get(request.sessionId)!;
  expect(engine.mode).toBe("guarded");
  expect(engine.readonlySession).toBe(false);
  expect(engine.run).not.toHaveBeenCalled();
});

it("revokes outstanding approvals when the desktop lowers the ceiling", async () => {
  const request = await scope();
  await host.call("send", { ...request, remotePermissionMode: "ask" });
  const engine = engines.get(request.sessionId)!;
  engine.ask("edit");
  engine.ask("delete");
  await host.call("permission.set", "plan");
  expect(
    engine.respondApproval.mock.calls.map((call) => call.slice(0, 2)),
  ).toEqual([
    ["edit", false],
    ["delete", false],
  ]);
  await host.call("permission.set", "bypass");
  expect(
    await host.call("approval", {
      sessionId: request.sessionId,
      requestId: "edit",
      verdict: { approved: true },
    }),
  ).toBe(false);
  expect(engine.mode).toBe("plan");
  expect(engine.readonlySession).toBe(true);
});

it("evicts an engine if restoring its permission fails before publication", async () => {
  const request = await scope();
  const set = vi
    .spyOn(Engine.prototype, "setPermissionMode")
    .mockImplementation(function (this: Engine, mode: PermissionMode) {
      if (this.readonlySession) throw new Error("permission change failed");
      this.mode = mode;
    });
  await expect(
    host.call("send", { ...request, remotePermissionMode: "plan" }),
  ).rejects.toThrow("permission change failed");
  const oldEngine = engines.get(request.sessionId)!;
  set.mockRestore();
  await host.call("send", { ...request, remoteCommandId: randomUUID() });
  const freshEngine = engines.get(request.sessionId)!;
  expect(freshEngine).not.toBe(oldEngine);
  expect(freshEngine.mode).toBe("ask");
  expect(freshEngine.readonlySession).toBe(false);
});

it("evicts a stale engine if restoring its permission fails on completion", async () => {
  const request = await scope();
  await host.call("send", { ...request, remotePermissionMode: "plan" });
  const engine = engines.get(request.sessionId)!;
  vi.spyOn(engine, "setPermissionMode").mockImplementation(() => {
    throw new Error("restore failed");
  });
  await host.call("abort", request);
  await host.call("send", { ...request, remoteCommandId: randomUUID() });
  const freshEngine = engines.get(request.sessionId)!;
  expect(freshEngine).not.toBe(engine);
  expect(freshEngine.mode).toBe("ask");
  expect(freshEngine.readonlySession).toBe(false);
});
