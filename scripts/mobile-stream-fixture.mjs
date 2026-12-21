// One simulated Host run. The rendered App and both sides of the relay use
// the real protocol. Missing packets advance only the Host's snapshot.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { build } from "esbuild";

// TypeScript modules use extensionless imports. Bundle in memory so concurrent
// browser runs never overwrite a build in the application or evidence tree.
const { outputFiles } = await build({
  entryPoints: [
    path.resolve(import.meta.dirname, "../src/shared/chatReducer.ts"),
  ],
  bundle: true,
  format: "esm",
  platform: "node",
  write: false,
});
const { chatReducer } = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].contents).toString("base64")
);

export const status = (status) => ({ type: "status_change", status });
export const delta = (delta) => ({ type: "message_delta", delta });

// Exercise the real task scheduler and its wire schema. Only the model runner,
// project catalogue and account are simulated. No real commands are executed.
let scheduler;
async function queueModule() {
  const { outputFiles } = await build({
    stdin: {
      contents: [
        'export { RemoteTaskQueue } from "./main/remote/RemoteTaskQueue";',
        'export { queueListSchema, queueUpdateSchema } from "./shared/remoteTaskQueue";',
      ].join("\n"),
      resolveDir: path.resolve(import.meta.dirname, "../src"),
    },
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
  });
  return import(
    "data:text/javascript;base64," +
      Buffer.from(outputFiles[0].contents).toString("base64")
  );
}

export function createQueuedStream(record, send) {
  const workspaceId = "study-1";
  const sessionId = record.id;
  const workspace = record.workspacePath;
  const scope = {
    workspaceId,
    workspace,
    sessionId,
    allowed: () => true,
    phoneId: randomUUID(),
  };
  record.workspaceId = workspaceId;
  const listeners = new Set();
  const dispatched = [];
  const interrupts = [];
  let lastRunId,
    lastFailed = false,
    queue,
    interrupt;
  const stream = createMobileStream(record, async (envelope) => {
    for (const { runId, event } of envelope.batch) {
      if (
        event.type === "status_change" &&
        ["completed", "idle", "error"].includes(event.status)
      ) {
        lastRunId = runId;
        lastFailed = event.status !== "completed";
      }
    }
    await send(envelope);
    for (const fn of listeners) fn(envelope.batch);
  });
  function check(p) {
    assert.equal(p.workspaceId, workspaceId);
    assert.equal(p.sessionId, sessionId);
  }
  const host = {
    async ensureStarted() {},
    subscribeEvents(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async call(method, p) {
      check(p);
      if (method === "remote.queueState")
        return {
          hostEpoch: "qa-stream",
          runId: stream.runId,
          lastRunId,
          lastFailed,
        };
      if (method === "remote.queueInterrupt") {
        assert.ok(stream.runId);
        assert.equal(p.expectedRunId, stream.runId);
        assert.equal(p.confirmed, true);
        interrupts.push(p);
        await stream.publish(status("idle"));
        return {
          hostEpoch: "qa-stream",
          lastRunId,
          interrupted: true,
          lastFailed,
        };
      }
      assert.equal(method, "send");
      assert.equal(p.workspace, workspace);
      assert.deepEqual(p.queuePredecessor, {
        hostEpoch: "qa-stream",
        lastRunId,
      });
      assert.ok(
        !stream.runId,
        "A queued turn must not interrupt an active task",
      );
      dispatched.push(p);
      return stream.rpc["turn.send"](p);
    },
  };
  const caps = stream.rpc["capabilities.get"];
  Object.assign(stream.rpc, {
    "capabilities.get": () => ({
      ...caps(),
      workspaceCatalog: true,
      taskQueue: true,
    }),
    "workspace.catalog": () => ({
      hostId: "qa",
      projects: [
        {
          id: "study",
          name: "研究项目",
          root: workspace,
          projectKey: "study",
          createdAt: record.createdAt,
        },
      ],
      workspaces: [
        {
          id: workspaceId,
          projectId: "study",
          name: "研究数据",
          path: workspace,
          createdAt: record.createdAt,
          isolation: "local",
        },
      ],
      sessionWorkspaces: { [sessionId]: workspaceId },
    }),
    "session.list": ({ workspaceId: id, workspace: path }) => {
      assert.equal(id, workspaceId);
      assert.equal(path, workspace);
      const { runtime, messages, ...summary } = record;
      return [{ ...summary, messageCount: messages.length }];
    },
    async "queue.list"(params) {
      const { RemoteTaskQueue, queueListSchema } = await (scheduler ??=
        queueModule());
      check(queueListSchema.parse(params));
      queue ??= new RemoteTaskQueue(host);
      return queue.request(scope);
    },
    async "queue.update"(params) {
      const { RemoteTaskQueue, queueUpdateSchema } = await (scheduler ??=
        queueModule());
      const command = queueUpdateSchema.parse(params);
      check(command);
      queue ??= new RemoteTaskQueue(host);
      if (interrupt) {
        const competing = interrupt;
        interrupt = undefined;
        await queue.request(
          { ...scope, phoneId: randomUUID() },
          queueUpdateSchema.parse({
            sessionId,
            workspaceId,
            operationId: randomUUID(),
            revision: command.revision,
            ...competing,
          }),
        );
      }
      return queue.request(scope, command);
    },
  });
  return Object.assign(stream, {
    workspaceId,
    dispatched,
    interrupts,
    state: () => queue.request(scope),
    raceNextUpdate(action) {
      interrupt = action;
    },
    close() {
      queue?.close();
    },
  });
}

export function createMobileStream(record, send) {
  const hostEpoch = "qa-stream";
  let seq = 1,
    last,
    gate;
  let chat = { messages: record.messages, activeTurnId: null };
  function apply(event, count = 1) {
    const prevSeq = seq;
    seq += count;
    chat = chatReducer(chat, event);
    record.messages = chat.messages;
    const runtime = record.runtime;
    if (event.type === "turn_started") runtime.runId = event.runId;
    const runId = runtime.runId;
    if (event.type === "status_change") {
      runtime.status = event.status;
      if (["idle", "completed", "error"].includes(event.status)) {
        runtime.pendingApprovals = [];
        delete runtime.runId;
      }
    }
    if (event.type === "approval_required")
      runtime.pendingApprovals.push(event.request);
    if (event.type === "approval_resolved")
      runtime.pendingApprovals = runtime.pendingApprovals.filter(
        (r) => r.id !== event.requestId,
      );
    return { sessionId: record.id, hostEpoch, runId, prevSeq, seq, event };
  }
  async function publish(...events) {
    last = {
      type: "events",
      batch: events.map((event) =>
        apply(event, event.type === "message_delta" ? 4 : 1),
      ),
    };
    await send(last);
  }
  function begin(prompt) {
    return {
      type: "turn_started",
      prompt,
      timestamp: Date.now(),
      runId: randomUUID(),
      userMessageId: randomUUID(),
      assistantMessageId: randomUUID(),
    };
  }
  function verifyRun(params) {
    assert.equal(params.sessionId, record.id);
    assert.ok(record.runtime.runId);
    assert.equal(params.expectedRunId, record.runtime.runId);
  }
  return {
    get runId() {
      return record.runtime.runId;
    },
    get assistant() {
      return chat.messages.at(-1);
    },
    begin,
    publish,
    replay: () => send(last),
    miss(...events) {
      for (const event of events) apply(event);
    },
    holdNextSnapshot() {
      assert.ok(!gate);
      gate = Promise.withResolvers();
      return gate;
    },
    rpc: {
      "capabilities.get": () => ({ runGuard: true, sessionRevision: true }),
      "session.revision": ({ sessionId }) => {
        assert.equal(sessionId, record.id);
        return { hostEpoch, seq };
      },
      async "session.subscribe"({ sessionId }) {
        assert.equal(sessionId, record.id);
        const snapshot = structuredClone({ session: record, seq, hostEpoch });
        const pending = gate;
        gate = undefined;
        if (pending) await pending.promise;
        return snapshot;
      },
      async "turn.send"({ sessionId, prompt }) {
        assert.equal(sessionId, record.id);
        assert.ok(!record.runtime.runId);
        await publish(begin(prompt), status("thinking"));
        return { runId: record.runtime.runId };
      },
      async "approval.respond"(params) {
        verifyRun(params);
        const { requestId, approved } = params;
        assert.ok(
          record.runtime.pendingApprovals.some((r) => r.id === requestId),
        );
        await publish({ type: "approval_resolved", requestId, approved });
        if (!record.runtime.pendingApprovals.length)
          await publish(status("thinking"));
        return true;
      },
      async "turn.abort"(params) {
        verifyRun(params);
        await publish(status("idle"));
        return true;
      },
    },
  };
}
