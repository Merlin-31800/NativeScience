import { randomUUID } from "node:crypto";
import { expect, describe, it, vi, afterEach } from "vitest";
import type { RemoteHostClient } from "../src/main/remote/RemoteBridge";
import type { HostEventEnvelope } from "../src/shared/agentHostProtocol";
import { RemoteTaskQueue } from "../src/main/remote/RemoteTaskQueue";
import {
  queueUpdateSchema,
  type QueueAction,
} from "../src/shared/remoteTaskQueue";

const prepare = vi.hoisted(() =>
  vi.fn<
    typeof import("../src/main/remote/preparePhoneMessage").preparePhoneMessage
  >(),
);
vi.mock("../src/main/remote/preparePhoneMessage", () => ({
  preparePhoneMessage: prepare,
}));

const queues: RemoteTaskQueue[] = [];
afterEach(() => {
  for (const q of queues.splice(0)) q.close();
  prepare.mockReset();
});
function setup() {
  let listener: ((events: HostEventEnvelope[]) => void) | undefined;
  const state = {
    hostEpoch: "one",
    runId: "initial" as string | undefined,
    lastRunId: undefined as string | undefined,
    lastFailed: false,
  };
  const scope = {
    sessionId: "abc",
    workspaceId: "work",
    workspace: "C:/fixture",
    phoneId: "phone",
    allowed: () => true,
    canUpload: () => true,
  };
  const attempts: Record<string, unknown>[] = [];
  let pending: Promise<void> | undefined;
  const calls = vi.fn(async (method: string, p: any) => {
    if (method === "remote.queueState") return { ...state };
    if (method === "remote.queueInterrupt") {
      if (!p.confirmed || p.expectedRunId !== state.runId)
        throw Object.assign(new Error("wrong run"), { code: "STALE_RUN" });
      finish("idle");
      return { ...state, interrupted: true };
    }
    if (method !== "send") throw Error("unexpected " + method);
    attempts.push(p);
    if (pending) await pending;
    state.runId = randomUUID();
    return { runId: state.runId };
  });
  const host: RemoteHostClient = {
    ensureStarted: async () => {},
    call: calls as RemoteHostClient["call"],
    subscribeEvents(fn) {
      listener = fn;
      return () => {
        listener = undefined;
      };
    },
  };
  const queue = new RemoteTaskQueue(host);
  queues.push(queue);
  const list = () => queue.request(scope);
  const update = async (
    action: QueueAction,
    revision?: number,
    operationId = randomUUID(),
    target = scope,
  ) =>
    queue.request(target, {
      sessionId: target.sessionId,
      workspaceId: target.workspaceId,
      revision: revision ?? (await queue.request(target)).revision,
      operationId,
      ...action,
    });
  const finish = (status: "completed" | "idle" | "error" = "completed") => {
    state.lastRunId = state.runId;
    state.lastFailed = status !== "completed";
    state.runId = undefined;
    listener?.([
      {
        sessionId: scope.sessionId,
        seq: 1,
        hostEpoch: state.hostEpoch,
        event: { type: "status_change", status },
      },
    ]);
  };
  return {
    scope,
    list,
    update,
    queue,
    finish,
    state,
    attempts,
    calls,
    hold: (p: Promise<void>) => {
      pending = p;
    },
  };
}
const enqueue = (prompt: string): QueueAction => ({
  action: "enqueue",
  prompt,
});
const uploadId = randomUUID();
const upload = {
  id: uploadId,
  name: "图表.png",
  relativePath: `Mobile uploads/${uploadId}/图表.png`,
  size: 4,
  sha256: "a".repeat(64),
  mimeType: "image/png" as const,
};
const withFile = {
  action: "enqueue" as const,
  prompt: "阅读附件",
  uploads: [upload],
};
describe("queued phone uploads", () => {
  it("requires a write grant and rejects invalid or edited upload references before admission", async () => {
    const { list, update, scope, queue } = setup();
    const params = {
      sessionId: scope.sessionId,
      workspaceId: scope.workspaceId,
      operationId: randomUUID(),
      revision: 0,
      ...withFile,
    };
    expect(queueUpdateSchema.parse(params)).toEqual(params);
    for (const patch of [
      { uploads: [{ ...upload, sha256: "bad" }] },
      { uploads: Array(6).fill(upload) },
      { action: "edit", id: randomUUID() },
    ])
      expect(queueUpdateSchema.safeParse({ ...params, ...patch }).success).toBe(
        false,
      );
    for (const canUpload of [undefined, () => false]) {
      await expect(
        queue.request({ ...scope, canUpload }, params),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    expect(await list()).toEqual({ paused: false, revision: 0, items: [] });
    await update(enqueue("text"), 0, randomUUID(), {
      ...scope,
      canUpload: () => false,
    });
    expect(prepare).not.toHaveBeenCalled();
  });
  it("retains uploads across edits, isolates snapshots and dispatches the validated message once", async () => {
    const { list, update, attempts, calls, finish, scope, queue } = setup();
    const id = randomUUID();
    const queued = await update(withFile, 0, id);
    queued.items[0].uploads![0].name = "other";
    expect((await update(withFile, 0, id)).items[0].uploads).toEqual([upload]);
    await expect(
      update(
        { ...withFile, uploads: [{ ...upload, sha256: "b".repeat(64) }] },
        0,
        id,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await update({ action: "edit", id, prompt: "修改后" });
    expect((await list()).items[0].uploads).toEqual([upload]);
    expect(
      (await queue.request({ ...scope, sessionId: "other" })).items,
    ).toEqual([]);
    await vi.waitFor(() => expect(calls).toHaveBeenCalled());
    expect(prepare).not.toHaveBeenCalled();
    const message = {
      prompt: "修改后 + 路径",
      attachments: [
        {
          id: upload.id,
          type: "image" as const,
          size: 4,
          name: upload.name,
          path: upload.relativePath,
        },
      ],
    };
    prepare.mockResolvedValueOnce(message);
    finish();
    await vi.waitFor(() => expect(attempts).toHaveLength(1));
    expect(prepare).toHaveBeenCalledExactlyOnceWith(
      scope.workspace,
      "修改后",
      [upload],
      expect.any(Function),
    );
    expect(attempts[0]).toMatchObject({
      ...message,
      remoteCommandId: id,
      sessionId: scope.sessionId,
    });
    expect(attempts[0]).not.toHaveProperty("uploads");
  });
  it("prunes only upload tasks on write revocation and does not send on a later regrant", async () => {
    const { list, update, queue, scope, finish, attempts } = setup();
    let writable = true;
    await update(withFile, 0, randomUUID(), {
      ...scope,
      canUpload: () => writable,
    });
    await update(enqueue("text"));
    writable = false;
    queue.prune();
    writable = true;
    expect(await list()).toMatchObject({
      paused: true,
      items: [{ prompt: "text" }],
    });
    finish();
    await update({ action: "resume" });
    await vi.waitFor(() => expect(attempts).toHaveLength(1));
    expect(attempts[0].prompt).toBe("text");
    expect(prepare).not.toHaveBeenCalled();
  });
  it.each(["before", "after"])(
    "revalidates the file %s a confirmed interrupt",
    async (phase) => {
      const { update, list, state, calls, attempts } = setup();
      const { items } = await update(withFile);
      if (phase === "after") prepare.mockResolvedValueOnce({ prompt: "ready" });
      prepare.mockRejectedValueOnce(
        Object.assign(Error("stale"), { code: "CONFLICT" }),
      );
      await update({
        action: "interrupt",
        id: items[0].id,
        expectedRunId: "initial",
        confirmed: true,
      });
      await vi.waitFor(async () =>
        expect(await list()).toMatchObject({
          paused: true,
          items: [{ uploads: [upload] }],
          error: expect.stringContaining("附件"),
        }),
      );
      expect(state.runId).toBe(phase === "before" ? "initial" : undefined);
      expect(
        calls.mock.calls.filter(
          ([method]) => method === "remote.queueInterrupt",
        ),
      ).toHaveLength(phase === "before" ? 0 : 1);
      expect(attempts).toHaveLength(0);
    },
  );
  it.each(["revoke", "pause", "clear"])(
    "cancels a pending file check on %s before interruption",
    async (kind) => {
      const { update, scope, queue, calls, attempts } = setup();
      let writable = true;
      const gate = Promise.withResolvers<{ prompt: string }>();
      prepare.mockReturnValueOnce(gate.promise);
      const { items } = await update(withFile, 0, randomUUID(), {
        ...scope,
        canUpload: () => writable,
      });
      await update({
        action: "interrupt",
        id: items[0].id,
        expectedRunId: "initial",
        confirmed: true,
      });
      await vi.waitFor(() => expect(prepare).toHaveBeenCalled());
      if (kind === "pause") await update({ action: "pause" });
      if (kind === "clear") queue.clear();
      if (kind === "revoke") writable = false;
      expect(prepare.mock.calls[0][3]()).toBe(false);
      gate.resolve({ prompt: "late" });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(calls).not.toHaveBeenCalled();
      expect(attempts).toHaveLength(0);
    },
  );
  it("never sends a file validated after revocation during dispatch", async () => {
    const { update, scope, finish, list, attempts } = setup();
    let writable = true;
    prepare.mockImplementationOnce(async (_workspace, prompt) => {
      // Even a successful result may race revocation before the continuation.
      writable = false;
      return { prompt };
    });
    await update(withFile, 0, randomUUID(), {
      ...scope,
      canUpload: () => writable,
    });
    finish();
    await vi.waitFor(() => expect(prepare).toHaveBeenCalled());
    expect(attempts).toHaveLength(0);
    expect((await list()).items).toHaveLength(0);
  });
});
describe("mobile task queue", () => {
  it("accepts only versioned, workspace-bound actions and bounded prompts", () => {
    const params = {
      workspaceId: "abc",
      sessionId: "s",
      operationId: randomUUID(),
      revision: 0,
      action: "enqueue",
      prompt: " ok ",
    };
    expect(queueUpdateSchema.parse(params)).toMatchObject({ prompt: "ok" });
    for (const wrong of [
      { workspaceId: undefined },
      { revision: -1 },
      { id: "abc" },
      { prompt: "  " },
      { prompt: "x".repeat(20001) },
      { permissionMode: "auto" },
      { model: { apiKey: "bad" } },
      { action: "unknown" },
    ]) {
      expect(queueUpdateSchema.safeParse({ ...params, ...wrong }).success).toBe(
        false,
      );
    }
  });
  it("waits through active work and approvals, sends in user order and binds the chosen mode/model", async () => {
    const { update, list, finish, attempts, calls } = setup();
    const selected = {
      model: { providerId: "a", modelId: "b" },
      permissionMode: "ask" as const,
    };
    const first = await update({
      ...enqueue("one"),
      ...selected,
    } as QueueAction);
    const id = first.items[0].id;
    await update(enqueue("two"));
    const { items } = await update(enqueue("three"));
    await update({ action: "remove", id: items[1].id });
    await update({ action: "move", id: items[2].id, index: 0 });
    await update({ action: "edit", id, prompt: "edited" });
    expect((await list()).items.map((x) => x.prompt)).toEqual([
      "three",
      "edited",
    ]);
    await vi.waitFor(() => expect(calls).toHaveBeenCalled());
    expect(attempts).toHaveLength(0);
    finish();
    await vi.waitFor(() => expect(attempts).toHaveLength(1));
    expect(attempts[0]).toMatchObject({
      prompt: "three",
      workspace: "C:/fixture",
      workspaceId: "work",
      sessionId: "abc",
    });
    finish();
    await vi.waitFor(() => expect(attempts).toHaveLength(2));
    expect(attempts[1]).toMatchObject({
      prompt: "edited",
      remotePermissionMode: "ask",
      model: selected.model,
    });
    expect(attempts[1].remoteCommandId).not.toEqual(
      attempts[0].remoteCommandId,
    );
    expect((await list()).items).toEqual([]);
  });
  it("handles duplicate requests without repeating a mutation and rejects reused or stale commands", async () => {
    const { update, list } = setup();
    const op = randomUUID();
    const first = await update(enqueue("one"), 0, op);
    await update(enqueue("one"), 0, op);
    await expect(update(enqueue("not-one"), 0, op)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await expect(update(enqueue("stale"), 0)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await expect(
      update({ action: "move", id: first.items[0].id, index: 2 }),
    ).rejects.toBeTruthy();
    expect((await list()).items).toHaveLength(1);
    await update({ action: "remove", id: first.items[0].id });
    expect((await update(enqueue("one"), 0, op)).items).toEqual([]);
  });
  it("isolates workspaces/sessions and rechecks the original phone's grant at dispatch", async () => {
    const { update, scope, queue, attempts, finish } = setup();
    let allowed = true;
    await update(enqueue("do not execute"), 0, randomUUID(), {
      ...scope,
      allowed: () => allowed,
    });
    for (const other of [{ sessionId: "other" }, { workspaceId: "other" }])
      expect((await queue.request({ ...scope, ...other })).items).toHaveLength(
        0,
      );
    allowed = false;
    finish();
    await vi.waitFor(async () =>
      expect(
        (await queue.request({ ...scope, phoneId: "other-phone" })).items,
      ).toHaveLength(0),
    );
    expect(attempts).toHaveLength(0);
    await expect(
      queue.request({ ...scope, allowed: () => false }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
  it("rejects an oversized encrypted queue response before changing its revision", async () => {
    const { update, list } = setup();
    const large = "\u0001".repeat(20_000);
    for (let i = 0; i < 10; i++) await update(enqueue(large));
    const { items, revision } = await update(enqueue("one"));
    await expect(update(enqueue(large))).rejects.toMatchObject({
      code: "QUEUE_FULL",
    });
    await expect(
      update({ action: "edit", id: items[10].id, prompt: large }),
    ).rejects.toMatchObject({ code: "QUEUE_FULL" });
    expect(await list()).toMatchObject({ revision, items });
  });
  it("pauses a stopped queue even if a desktop turn starts before the probe", async () => {
    const { update, list, finish, state, attempts } = setup();
    await update(enqueue("pending"));
    finish("idle");
    state.runId = "other";
    await vi.waitFor(async () => expect((await list()).paused).toBe(true));
    finish();
    expect(attempts).toHaveLength(0);
  });
  it("ignores a historic stop preceding the exact active task observed at enqueue", async () => {
    const { update, finish, state, attempts, calls, list } = setup();
    state.lastRunId = "old";
    state.lastFailed = true;
    await update({
      action: "enqueue",
      prompt: "pending",
      expectedRunId: "initial",
    });
    await vi.waitFor(() => expect(calls).toHaveBeenCalled());
    expect((await list()).paused).toBe(false);
    finish();
    await vi.waitFor(() => expect(attempts).toHaveLength(1));
  });
  it("retains the command identity through a service restart for host deduplication", async () => {
    const { update, queue, finish, attempts } = setup();
    const op = randomUUID();
    await update(enqueue("send once"), 0, op);
    finish();
    await vi.waitFor(() => expect(attempts).toHaveLength(1));
    queue.clear();
    finish();
    await update(enqueue("send once"), 0, op);
    await vi.waitFor(() => expect(attempts).toHaveLength(2));
    expect(attempts[1].remoteCommandId).toBe(attempts[0].remoteCommandId);
  });
  it("requires explicit confirmation, owner and the exact live target before interrupting once", async () => {
    const { update, scope, list, finish, attempts, calls } = setup();
    await update(enqueue("later"));
    const { items, revision } = await update({
      action: "enqueue",
      prompt: "now",
      permissionMode: "plan",
    });
    const action = {
      action: "interrupt",
      id: items[1].id,
      expectedRunId: "initial",
      confirmed: true,
    } as const;
    const operationId = randomUUID();
    for (const invalid of [
      { confirmed: false },
      { confirmed: undefined },
      { expectedRunId: undefined },
      { expectedRunId: "" },
    ]) {
      expect(
        queueUpdateSchema.safeParse({
          sessionId: scope.sessionId,
          workspaceId: scope.workspaceId,
          revision,
          operationId,
          ...action,
          ...invalid,
        }).success,
      ).toBe(false);
    }
    await expect(
      update(action, revision, operationId, { ...scope, phoneId: "other" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await update(action, revision, operationId)).dispatching).toEqual(
      action.id,
    );
    await update(action, revision, operationId);
    await vi.waitFor(() => expect(attempts).toHaveLength(1));
    expect(
      calls.mock.calls.filter(([method]) => method === "remote.queueInterrupt"),
    ).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      prompt: "now",
      remotePermissionMode: "plan",
      queuePredecessor: { lastRunId: "initial" },
    });
    expect((await list()).items[0].prompt).toBe("later");
    finish();
    await vi.waitFor(() => expect(attempts).toHaveLength(2));
    expect(attempts[1].prompt).toBe("later");
  });
  it("pauses on stale interrupt and ignores replay without aborting another turn", async () => {
    const { update, state, attempts, list, calls } = setup();
    const { items, revision } = await update(enqueue("now"));
    const action = {
      action: "interrupt",
      id: items[0].id,
      expectedRunId: "stale",
      confirmed: true,
    } as const;
    const op = randomUUID();
    await update(action, revision, op);
    await vi.waitFor(async () => expect((await list()).paused).toBe(true));
    await update(action, revision, op);
    expect(state.runId).toBe("initial");
    expect(attempts).toHaveLength(0);
    expect(
      calls.mock.calls.filter(([method]) => method === "remote.queueInterrupt"),
    ).toHaveLength(1);
    expect((await list()).dispatching).toBeUndefined();
  });
  it("does not send after revocation during a confirmed stop", async () => {
    const { update, scope, calls, attempts, list } = setup();
    let trusted = true;
    const target = { ...scope, allowed: () => trusted };
    const { items, revision } = await update(
      enqueue("now"),
      0,
      randomUUID(),
      target,
    );
    calls.mockImplementationOnce(async () => {
      trusted = false;
      return {
        hostEpoch: "one",
        runId: undefined,
        lastRunId: "initial",
        lastFailed: true,
        interrupted: true,
      };
    });
    await update(
      {
        action: "interrupt",
        id: items[0].id,
        expectedRunId: "initial",
        confirmed: true,
      },
      revision,
      randomUUID(),
      target,
    );
    await vi.waitFor(() => expect(calls).toHaveBeenCalled());
    expect(attempts).toHaveLength(0);
    expect((await list()).items).toHaveLength(0);
  });
  it("pauses on a lost interruption acknowledgment, and resume never retries the stop", async () => {
    const { update, finish, attempts, list, calls } = setup();
    const { items, revision } = await update(enqueue("target"));
    calls.mockImplementationOnce(async () => {
      finish("idle");
      throw new Error("response lost");
    });
    await update(
      {
        action: "interrupt",
        id: items[0].id,
        expectedRunId: "initial",
        confirmed: true,
      },
      revision,
    );
    await vi.waitFor(async () => expect((await list()).paused).toBe(true));
    expect(attempts).toHaveLength(0);
    await update({ action: "resume" });
    await vi.waitFor(() => expect(attempts).toHaveLength(1));
    expect(
      calls.mock.calls.filter(([method]) => method === "remote.queueInterrupt"),
    ).toHaveLength(1);
  });
  it("honors pause during confirmed interruption and does not auto-dispatch on its late reply", async () => {
    const { update, finish, attempts, list, calls } = setup();
    const { items, revision } = await update(enqueue("target"));
    let confirm!: () => void;
    calls.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        confirm = resolve;
      });
      finish("idle");
      return {
        hostEpoch: "one",
        runId: undefined,
        lastRunId: "initial",
        lastFailed: true,
        interrupted: true,
      };
    });
    await update(
      {
        action: "interrupt",
        id: items[0].id,
        expectedRunId: "initial",
        confirmed: true,
      },
      revision,
    );
    await vi.waitFor(() => expect(confirm).toBeTypeOf("function"));
    await update({ action: "pause" });
    confirm();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(attempts).toHaveLength(0);
    expect(await list()).toMatchObject({
      paused: true,
      items: [{ prompt: "target" }],
    });
  });
  it("does not allow a premature resume to suppress a subsequent stop", async () => {
    const { update } = setup();
    await update(enqueue("pending"));
    await expect(update({ action: "resume" })).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });
  it("preserves explicit pause, item ownership and the queue capacity across phones", async () => {
    const { update, list, finish, scope, attempts } = setup();
    const first = await update(enqueue("first"));
    await update({ action: "pause" });
    for (let n = 2; n <= 20; n++) await update(enqueue(String(n)));
    await expect(update(enqueue("overflow"))).rejects.toMatchObject({
      code: "QUEUE_FULL",
    });
    const current = await list();
    await expect(
      update(
        { action: "edit", id: first.items[0].id, prompt: "changed" },
        current.revision,
        randomUUID(),
        { ...scope, phoneId: "second" },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    finish();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(attempts).toHaveLength(0);
    expect(await list()).toEqual(current);
    await update({ action: "resume" });
    await vi.waitFor(() => expect(attempts).toHaveLength(1));
    expect(attempts[0].prompt).toEqual("first");
  });
  it("pauses across host epoch changes until manually resumed", async () => {
    const { update, list, state, finish, calls, attempts } = setup();
    await update(enqueue("after restart"));
    await vi.waitFor(() => expect(calls).toHaveBeenCalled());
    state.hostEpoch = "new";
    finish();
    await vi.waitFor(async () => expect((await list()).paused).toBe(true));
    expect(attempts).toHaveLength(0);
    await update({ action: "resume" });
    await vi.waitFor(() => expect(attempts).toHaveLength(1));
    expect(attempts[0].queuePredecessor).toMatchObject({ hostEpoch: "new" });
  });
  it("rejects a stale authorization while checking the host", async () => {
    const { update, list, calls, scope, state, attempts } = setup();
    let allowed = true;
    calls.mockImplementationOnce(async () => {
      allowed = false;
      return { ...state, runId: undefined };
    });
    await update(enqueue("pending"), 0, randomUUID(), {
      ...scope,
      allowed: () => allowed,
    });
    await vi.waitFor(() => expect(calls).toHaveBeenCalled());
    expect(attempts).toHaveLength(0);
    expect((await list()).items).toHaveLength(0);
  });
  it.each(["idle", "error"] as const)(
    "pauses after %s until explicitly resumed",
    async (status) => {
      const { update, finish, list, attempts } = setup();
      await update(enqueue("next"));
      finish(status);
      await vi.waitFor(async () => expect((await list()).paused).toBe(true));
      expect(attempts).toHaveLength(0);
      await update({ action: "resume" });
      await vi.waitFor(() => expect(attempts).toHaveLength(1));
    },
  );
  it("does not let an edit overtake dispatch, including a delayed acknowledgment", async () => {
    const { update, finish, list, attempts, hold } = setup();
    let ack!: () => void;
    hold(
      new Promise<void>((r) => {
        ack = r;
      }),
    );
    const id = (await update(enqueue("next"))).items[0].id;
    finish();
    await vi.waitFor(() => expect(attempts).toHaveLength(1));
    expect((await list()).dispatching).toBe(id);
    await expect(update({ action: "remove", id })).rejects.toMatchObject({
      code: "CONFLICT",
    });
    ack();
    await vi.waitFor(async () => expect((await list()).items).toHaveLength(0));
  });
  it("pauses after an uncertain send and reuses the original command ID on explicit resume", async () => {
    const { update, finish, attempts, hold, list } = setup();
    let fail!: (err: Error) => void;
    hold(
      new Promise<void>((_, r) => {
        fail = r;
      }),
    );
    await update(enqueue("pending"));
    finish();
    await vi.waitFor(() => expect(attempts).toHaveLength(1));
    fail(new Error("timeout"));
    await vi.waitFor(async () => expect((await list()).paused).toBe(true));
    expect((await list()).items).toHaveLength(1);
    hold(Promise.resolve());
    await update({ action: "resume" });
    await vi.waitFor(() => expect(attempts).toHaveLength(2));
    expect(attempts[1]).toEqual(attempts[0]);
  });
  it("cancels late probes on sign out and close", async () => {
    const { queue, update, attempts, scope, state, calls } = setup();
    let gate!: () => void;
    calls.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        gate = resolve;
      });
      return { ...state, runId: undefined };
    });
    await update(enqueue("do not run"));
    await vi.waitFor(() => expect(gate).toBeTypeOf("function"));
    queue.clear();
    gate();
    await new Promise((r) => setTimeout(r, 25));
    expect(attempts).toHaveLength(0);
    expect((await queue.request(scope)).items).toHaveLength(0);
    queue.close();
    await expect(update(enqueue("no"), 0)).rejects.toBeTruthy();
  });
});
