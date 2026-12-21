import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { remoteTurnFingerprint } from "../src/main/remote/remoteModels";
import { uploadListSchema } from "../src/shared/remoteUpload";
import { afterEach, expect, it, vi } from "vitest";
import {
  RemoteBridge,
  type RemoteHostClient,
} from "../src/main/remote/RemoteBridge";
import { GitMutationService } from "../src/main/workspaces/gitMutationService";
import { WorkspaceFileService } from "../src/main/remote/WorkspaceFileService";
import {
  remoteRequestSchema,
  type RemoteReply,
} from "../src/shared/remoteProtocol";
import type { RemoteTaskQueue } from "../src/main/remote/RemoteTaskQueue";

const workspace = process.cwd(),
  workspaceId = "granted",
  sessionId = "chat";
const version = "a".repeat(64);
const change = { area: "working", path: "local.txt", version };
const git = {
  workspace,
  workspaceId,
  action: "restore",
  change,
  operationId: randomUUID(),
};
const write = {
  workspace,
  workspaceId,
  path: "local.txt",
  version,
  content: "replacement",
};
const queue = {
  sessionId,
  workspaceId,
  operationId: randomUUID(),
  revision: 0,
  action: "enqueue",
  prompt: "review",
};
afterEach(() => vi.restoreAllMocks());

function fixture(receipt?: object) {
  const catalog = {
    projects: [{ id: "p" }],
    workspaces: [
      { id: "granted", projectId: "p", path: workspace },
      { id: "other", projectId: "p", path: workspace },
    ],
    sessionWorkspaces: { chat: workspaceId },
  };
  let read = [workspaceId, "other"],
    linked = true,
    writable = [workspaceId],
    trusted = true;
  const calls: { method: string; params: unknown }[] = [];
  const host: RemoteHostClient = {
    async ensureStarted() {},
    subscribeEvents: () => () => {},
    async call<T>(method: string, params?: unknown) {
      calls.push({ method, params });
      if (method === "workspace.catalog") return catalog as T;
      if (method === "remote.capabilities")
        return {
          taskQueue: true,
          steer: true,
          runGuard: true,
          planFeedback: true,
          writableWorkspaceIds: ["injected"],
        } as T;
      if (method === "approval") return true as T;
      if (method === "remote.receipt") return (receipt ?? null) as T;
      if (method === "remote.steer" || method === "send") return params as T;
      throw Error("unexpected " + method);
    },
  };
  const replies = new Map<string, any>();
  const request = vi.fn(async () => ({
    items: [],
    revision: 0,
    paused: false,
  }));
  const open = (legacy = false) =>
    new RemoteBridge(
      host,
      () => [workspace],
      (r: RemoteReply) => {
        if (r.type === "response") replies.set(r.id, r);
      },
      legacy ? undefined : () => read,
      legacy ? undefined : () => (linked ? writable : []),
      legacy
        ? undefined
        : {
            queue: { request } as unknown as RemoteTaskQueue,
            phoneId: "trusted",
            queueWritableWorkspaceIds: () => writable,
            trusted: () => trusted,
          },
    );
  const bridge = open();
  return {
    calls,
    request,
    bridge,
    open,
    sleep() {
      linked = false;
      bridge.close();
    },
    deny() {
      writable = [];
    },
    revoke() {
      trusted = false;
      read = [];
    },
    async send(method: string, params: object, connection = bridge) {
      const id = randomUUID();
      await connection.receive({ id, version: 1, request: { method, params } });
      return replies.get(id);
    },
  };
}
it("allows already queued files to survive socket replacement until the actual write grant is revoked", async () => {
  const f = fixture();
  await f.send("queue.list", { sessionId, workspaceId });
  const access = (f.request.mock.calls as unknown as [any][])[0][0];
  f.sleep();
  expect(access.canUpload()).toBe(true);
  const replacement = f.open();
  expect(
    (await f.send("capabilities.get", {}, replacement)).result.attachmentUpload,
  ).toBeUndefined();
  f.deny();
  expect(access.canUpload()).toBe(false);
});
it("only releases transfer memory within the authorized session and ignores late cancel after publication", async () => {
  const f = fixture(),
    scope = { sessionId, workspaceId, uploadId: randomUUID() };
  const chunk = {
    ...scope,
    name: "file.txt",
    size: 192 * 1024 + 10,
    offset: 0,
    data: "YWFh".repeat(65536),
  };
  expect((await f.send("attachment.upload", chunk)).result.received).toBe(
    192 * 1024,
  );
  expect(
    (await f.send("attachment.cancel", { ...scope, workspaceId: "other" }))
      .error.code,
  ).toBe("FORBIDDEN");
  expect((await f.send("attachment.cancel", scope)).result).toBe(true);
  expect((await f.send("attachment.cancel", scope)).result).toBe(false);
  expect((await f.send("attachment.upload", chunk)).error.code).toBe(
    "CONFLICT",
  );
});
it("recovers the matching receipt of a lost attachment send without re-opening a moved file or starting another turn", async () => {
  const id = randomUUID(),
    name = "image.png",
    mimeType = "image/png" as const,
    size = 3;
  const relativePath = "Mobile uploads/" + id + "/" + name,
    sha256 = "f".repeat(64);
  const params = {
    sessionId,
    workspaceId,
    commandId: randomUUID(),
    prompt: "check",
    uploads: [{ id, name, size, mimeType, relativePath, sha256 }],
    retryUploadReceipt: true,
  };
  const content = {
    workspace,
    prompt: "check\n\n@" + JSON.stringify(relativePath),
    attachments: [
      {
        id,
        type: "image",
        name,
        mimeType,
        size,
        path: join(workspace, relativePath),
      },
    ],
    uploadDigests: { [id]: sha256 },
  };
  const accepted = {
    runId: "run",
    userMessageId: "u",
    assistantMessageId: "a",
    timestamp: 100,
  };
  const f = fixture({
    ...accepted,
    remoteFingerprint: remoteTurnFingerprint(content),
  });
  f.deny();
  expect((await f.send("turn.send", params)).result).toEqual(accepted);
  expect(
    (await f.send("turn.send", { ...params, prompt: "changed" })).error.code,
  ).toBe("CONFLICT");
  expect(
    (
      await f.send("turn.send", {
        ...params,
        uploads: [{ ...params.uploads[0], sha256: "e".repeat(64) }],
      })
    ).error.code,
  ).toBe("CONFLICT");
  expect(f.calls.some((c) => c.method === "send")).toBe(false);
  expect(f.calls.filter((c) => c.method === "remote.receipt")).toHaveLength(3);
});
it("prevents exceeding the inline image budget before the phone can submit or enqueue", () => {
  const items = Array.from({ length: 5 }, () => {
    const id = randomUUID();
    return {
      id,
      size: 5 * 1024 * 1024,
      sha256: "a".repeat(64),
      mimeType: "image/png",
      relativePath: "Mobile uploads/" + id + "/a.png",
      name: "a.png",
    };
  });
  expect(uploadListSchema.safeParse(items.slice(0, 4)).success).toBe(true);
  expect(uploadListSchema.safeParse(items).success).toBe(false);
});
it("announces only authenticated ID grants and hides features from old connections", async () => {
  const f = fixture();
  expect((await f.send("capabilities.get", {})).result).toMatchObject({
    writableWorkspaceIds: [workspaceId],
    taskQueue: true,
  });
  const old = (await f.send("capabilities.get", {}, f.open(true))).result;
  expect(old.taskQueue).not.toBe(true);
  expect(old.writableWorkspaceIds).toBeUndefined();
  f.deny();
  expect(
    (await f.send("capabilities.get", {})).result.writableWorkspaceIds ?? [],
  ).toEqual([]);
});
it("rejects unversioned or unscoped writes and arbitrary git actions before dispatch", () => {
  for (const [method, params] of [
    ["file.write", write],
    ["git.mutate", git],
  ] as const) {
    const check = (p: object) =>
      remoteRequestSchema.safeParse({ method, params: p }).success;
    expect(check(params)).toBe(true);
    for (const patch of [
      { workspaceId: undefined },
      { workspaceId: "../a" },
      { ignored: true },
      { workspaceId: "" },
    ])
      expect(check({ ...params, ...patch })).toBe(false);
  }
  for (const patch of [
    { operationId: undefined },
    { action: "push" },
    { change: { ...change, version: "bad" } },
    { change: { ...change, path: "../x" } },
  ])
    expect(
      remoteRequestSchema.safeParse({
        method: "git.mutate",
        params: { ...git, ...patch },
      }).success,
    ).toBe(false);
});
it("never turns a same-path or path-only read grant into a write grant", async () => {
  const f = fixture();
  const mutate = vi
    .spyOn(GitMutationService.prototype, "mutate")
    .mockResolvedValue({});
  for (const method of ["git.mutate", "file.write"]) {
    const params = method === "git.mutate" ? git : write;
    expect(
      (await f.send(method, { ...params, workspaceId: "other" })).error.code,
    ).toBe("FORBIDDEN");
    expect(
      (await f.send(method, { ...params, workspace: "/other" })).error.code,
    ).toBe("FORBIDDEN");
    expect((await f.send(method, params, f.open(true))).error.code).toBe(
      "FORBIDDEN",
    );
  }
  expect(mutate).not.toHaveBeenCalled();
});
it("binds identical Git retries across links, refuses changed input, and rechecks the grant", async () => {
  const f = fixture(),
    mutate = vi
      .spyOn(GitMutationService.prototype, "mutate")
      .mockResolvedValue({});
  const a = await Promise.all([
    f.send("git.mutate", git),
    f.send("git.mutate", git, f.open()),
  ]);
  expect(a.every((r) => r.result !== undefined)).toBe(true);
  expect(mutate).toHaveBeenCalledTimes(1);
  expect(mutate.mock.calls[0][0]).not.toHaveProperty("operationId");
  expect(
    (await f.send("git.mutate", { ...git, change: { ...change, path: "x" } }))
      .error.code,
  ).toBe("CONFLICT");
  f.deny();
  expect(() => mutate.mock.calls[0][1]()).toThrow();
  expect((await f.send("git.mutate", git)).error.code).toBe("FORBIDDEN");
  expect(mutate).toHaveBeenCalledTimes(1);
});
it("passes canonical file input and checks the same grant at publication", async () => {
  const f = fixture();
  const writer = vi
    .spyOn(WorkspaceFileService.prototype, "write")
    .mockImplementation(async (input, allowed) => {
      expect(input).toEqual({
        workspace,
        path: write.path,
        version,
        content: write.content,
      });
      expect(allowed()).toBe(true);
      f.deny();
      expect(allowed()).toBe(false);
      throw Object.assign(Error("Denied"), { code: "FORBIDDEN" });
    });
  expect((await f.send("file.write", write)).error.code).toBe("FORBIDDEN");
  expect(writer).toHaveBeenCalledTimes(1);
});
it("sends feedback only for a declined plan and retains the originating run", async () => {
  const f = fixture(),
    base = {
      sessionId,
      workspaceId,
      expectedRunId: "run",
      requestId: "plan",
      approved: false,
      feedback: "  revise section two  ",
    };
  expect((await f.send("approval.respond", base)).result).toBe(true);
  expect(f.calls.find((x) => x.method === "approval")?.params).toMatchObject({
    sessionId,
    workspaceId,
    expectedRunId: "run",
    planFeedback: true,
    verdict: { approved: false, reason: "revise section two" },
  });
  for (const patch of [
    { approved: true },
    { feedback: "   " },
    { feedback: "x".repeat(2001) },
    { expectedRunId: undefined },
  ])
    expect(
      (await f.send("approval.respond", { ...base, ...patch })).error.code,
    ).toBe("INVALID_REQUEST");
});
it("routes queued tasks by host session owner and revokes the submitter when trust is lost", async () => {
  const f = fixture();
  expect(
    (await f.send("queue.update", { ...queue, workspaceId: "other" })).error
      .code,
  ).toBe("FORBIDDEN");
  expect(
    (await f.send("queue.list", { workspaceId, sessionId })).result.items,
  ).toEqual([]);
  expect((await f.send("queue.update", queue)).result.items).toEqual([]);
  const calls = f.request.mock.calls as unknown as [any, any][];
  expect(calls[1][0]).toMatchObject({
    sessionId,
    workspaceId,
    phoneId: "trusted",
    workspace,
  });
  expect(calls[1][1]).toEqual(queue);
  f.bridge.close();
  expect(calls[1][0].allowed()).toBe(true);
  f.revoke();
  expect(calls[1][0].allowed()).toBe(false);
});
it("binds live guidance to the viewed run and never forwards mode changes, paths or a second send", async () => {
  const f = fixture(),
    base = {
      sessionId,
      workspaceId,
      expectedRunId: "first",
      commandId: randomUUID(),
      prompt: "  check table 3 ",
    };
  expect((await f.send("capabilities.get", {})).result).toMatchObject({
    steer: true,
    attachmentUpload: true,
  });
  const old = (await f.send("capabilities.get", {}, f.open(true))).result;
  expect(old.steer).toBeUndefined();
  expect(old.attachmentUpload).toBeUndefined();
  for (const patch of [
    { expectedRunId: undefined },
    { workspaceId: undefined },
    { permissionMode: "bypass" },
    { commandId: "x" },
    { attachments: [{ path: "a" }] },
    { prompt: "  " },
    { model: {} },
  ])
    expect((await f.send("turn.steer", { ...base, ...patch })).error.code).toBe(
      "INVALID_REQUEST",
    );
  expect(
    (await f.send("turn.steer", { ...base, workspaceId: "other" })).error.code,
  ).toBe("FORBIDDEN");
  f.deny();
  expect((await f.send("turn.steer", base)).result).toEqual({
    ...base,
    prompt: "check table 3",
  });
  expect(f.calls.filter((c) => c.method === "remote.steer")).toHaveLength(1);
  expect(f.calls.some((c) => ["send", "abort"].includes(c.method))).toBe(false);
});
it("denies forged uploads on legacy, wrong session or revoked grants, even when a text turn is otherwise valid", async () => {
  const f = fixture();
  const chunk = {
    sessionId,
    workspaceId,
    uploadId: randomUUID(),
    name: "sample.txt",
    size: 3,
    offset: 0,
    data: "YWJj",
  };
  for (const patch of [
    { name: "../x" },
    { workspaceId: undefined },
    { path: "/tmp/a" },
  ])
    expect(
      (await f.send("attachment.upload", { ...chunk, ...patch })).error.code,
    ).toBe("INVALID_REQUEST");
  expect(
    (await f.send("attachment.upload", { ...chunk, sessionId: "unknown" }))
      .error.code,
  ).toBe("FORBIDDEN");
  expect(
    (await f.send("attachment.upload", chunk, f.open(true))).error.code,
  ).toBe("FORBIDDEN");
  const scope = { sessionId, workspaceId };
  await f.send("queue.list", scope);
  const access = (f.request.mock.calls as unknown as [any][])[0][0];
  expect(access.canUpload()).toBe(true);
  f.deny();
  expect(access.canUpload()).toBe(false);
  expect(
    (await f.send("capabilities.get", {})).result.attachmentUpload,
  ).toBeUndefined();
  expect((await f.send("attachment.upload", chunk)).error.code).toBe(
    "FORBIDDEN",
  );
  const id = chunk.uploadId;
  const uploads = [
    {
      id,
      relativePath: "Mobile uploads/" + id + "/sample.txt",
      size: 3,
      name: chunk.name,
      sha256: "0".repeat(64),
    },
  ];
  for (const method of ["turn.steer", "turn.send"]) {
    const params = {
      ...scope,
      ...(method === "turn.steer" ? { expectedRunId: "first" } : {}),
      commandId: randomUUID(),
      prompt: "ask",
      uploads,
    };
    expect((await f.send(method, params)).error.code).toBe("FORBIDDEN");
    expect(
      (
        await f.send(method, {
          ...params,
          uploads: [{ ...uploads[0], path: "C:/bad" }],
        })
      ).error.code,
    ).toBe("INVALID_REQUEST");
  }
  expect(
    f.calls.some((c) => c.method === "send" || c.method === "remote.steer"),
  ).toBe(false);
});
