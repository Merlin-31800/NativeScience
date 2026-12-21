import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PhoneFileEditor,
  canEditFile,
  type EditableFile,
} from "../apps/mobile/src/PhoneFileEditor";
import type { RemoteRequest } from "../src/shared/remoteProtocol";

const original: EditableFile = {
  path: "note.md",
  kind: "text",
  version: "a".repeat(64),
  content: "a\r\nb",
  markdown: true,
  language: "markdown",
  bytes: 4,
  updatedAt: 1,
};
const scope = { workspace: "C:/docs", workspaceId: "ws" };
const caps = { files: { readOnly: true }, writableWorkspaceIds: ["ws"] };
const changed = { ...original, version: "b".repeat(64), content: "updated" };
const failure = (code: string) => Object.assign(new Error(code), { code });
function connection() {
  const requests: RemoteRequest[] = [];
  let disk = original;
  let allowed = true;
  let save = async (content: string) => ({ ...changed, content });
  const remote = {
    async request<T>(request: RemoteRequest): Promise<T> {
      requests.push(request);
      if (request.method === "capabilities.get")
        return { ...caps, writableWorkspaceIds: allowed ? ["ws"] : [] } as T;
      if (request.method === "file.read") return disk as T;
      if (request.method !== "file.write") throw new Error(request.method);
      if (!allowed) throw failure("FORBIDDEN");
      if (request.params.version !== disk.version) throw failure("CONFLICT");
      disk = await save(request.params.content);
      return disk as T;
    },
  };
  return {
    editor: new PhoneFileEditor(remote, scope, original),
    open: (workspaceId = "ws", file = original) =>
      new PhoneFileEditor(remote, { ...scope, workspaceId }, file),
    writes: () =>
      requests.filter((r) => r.method === "file.write").map((r) => r.params),
    grant: (value: boolean) => {
      allowed = value;
    },
    replace: (value: EditableFile) => {
      disk = value;
    },
    intercept: (fn: typeof save) => {
      save = fn;
    },
    requests,
  };
}
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});
describe("mobile file editor", () => {
  it("rechecks an apparently clean stale preview after a detached save already finished", async () => {
    const { editor, open } = connection();
    editor.edit("temporary");
    const writing = editor.flush();
    editor.edit("a\nb");
    editor.pause();
    await writing;
    const reopened = open();
    await vi.advanceTimersByTimeAsync(1);
    expect(reopened.snapshot()).toMatchObject({
      text: "a\nb",
      status: "conflict",
    });
    expect(reopened.comparison?.content).toBe("temporary");
  });
  it("holds an undo over a workspace switch until the original write has settled and disk has been reread", async () => {
    const { editor, open, intercept, writes, requests } = connection();
    let release!: (result: EditableFile) => void;
    intercept(
      () =>
        new Promise<EditableFile>((resolve) => {
          release = resolve;
        }),
    );
    editor.edit("temporary");
    const saving = editor.flush();
    editor.edit("a\nb");
    editor.pause();
    const reopened = open();
    expect(reopened.snapshot()).toMatchObject({
      text: "a\nb",
      status: "loading",
    });
    await vi.advanceTimersByTimeAsync(900);
    expect(requests.map((r) => r.method)).toEqual(["file.write"]);
    release({ ...changed, content: "temporary" });
    await saving;
    await vi.advanceTimersByTimeAsync(1);
    expect(reopened.snapshot()).toMatchObject({
      text: "a\nb",
      status: "conflict",
    });
    expect(reopened.comparison?.content).toBe("temporary");
    expect(requests.map((r) => r.method)).toEqual([
      "file.write",
      "capabilities.get",
      "file.read",
    ]);
    await reopened.refresh();
    expect(reopened.snapshot()).toMatchObject({
      text: "a\nb",
      status: "conflict",
    });
    expect(writes()).toHaveLength(1);
  });
  it("schedules a corrected draft even when the rejected write was still in flight", async () => {
    const { editor, intercept, writes } = connection();
    intercept(async (content) => {
      if (content === "invalid") throw failure("UNSUPPORTED_FILE");
      return { ...changed, content };
    });
    editor.edit("invalid");
    const pending = editor.flush();
    editor.edit("corrected");
    await pending;
    await vi.advanceTimersByTimeAsync(800);
    expect(editor.snapshot()).toMatchObject({
      text: "corrected",
      status: "saved",
    });
    expect(writes()[1]).toMatchObject({
      version: original.version,
      content: "corrected",
    });
  });
  it.each(["\uFEFFpasted", "with\u0000control"])(
    "leaves unsupported pasted content editable, saves after correction, and never retries it unchanged (%j)",
    async (content) => {
      const { editor, intercept, writes } = connection();
      intercept(async (value) => {
        if (value === content) throw failure("UNSUPPORTED_FILE");
        return { ...changed, content: value };
      });
      editor.edit(content);
      await editor.flush();
      expect(editor.snapshot()).toMatchObject({
        text: content,
        status: "invalid",
      });
      await editor.retry();
      await vi.advanceTimersByTimeAsync(900);
      expect(writes()).toHaveLength(1);
      editor.edit("fixed");
      await vi.advanceTimersByTimeAsync(800);
      expect(editor.snapshot()).toMatchObject({
        text: "fixed",
        status: "saved",
      });
      expect(writes()[1]).toMatchObject({
        version: original.version,
        content: "fixed",
      });
    },
  );
  it("retains an undo while an intermediate save is lost during disconnect", async () => {
    const { editor, intercept, replace } = connection();
    intercept(async (content) => {
      replace({ ...changed, content });
      throw failure("NETWORK");
    });
    editor.edit("temporary");
    const save = editor.flush();
    editor.edit("a\nb");
    await save;
    editor.pause();
    await editor.refresh();
    expect(editor.snapshot()).toMatchObject({
      text: "a\nb",
      status: "conflict",
    });
  });
  it("avoids sending content above the host character limit", async () => {
    const { editor, writes } = connection();
    editor.edit("a".repeat(256 * 1024 + 1));
    await editor.flush();
    expect(editor.snapshot().status).toBe("oversize");
    expect(writes()).toEqual([]);
  });
  it("requires an explicit workspace ID, a write grant and a versioned text file", () => {
    expect(
      canEditFile(original, scope.workspaceId, caps.writableWorkspaceIds),
    ).toBe(true);
    for (const id of ["sibling", "", undefined])
      expect(canEditFile(original, id, caps.writableWorkspaceIds)).toBe(false);
    expect(canEditFile(original, "ws", undefined)).toBe(false);
    expect(canEditFile({ ...original, version: undefined }, "ws", ["ws"])).toBe(
      false,
    );
    expect(
      canEditFile(
        { ...original, kind: "unsupported", reason: "binary" },
        "ws",
        ["ws"],
      ),
    ).toBe(false);
  });
  it("debounces for 800 ms and preserves the original line separator", async () => {
    const { editor, writes } = connection();
    expect(editor.snapshot().text).toBe("a\nb");
    editor.edit("first");
    await vi.advanceTimersByTimeAsync(500);
    editor.edit("latest\nvalue");
    await vi.advanceTimersByTimeAsync(799);
    expect(writes()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(writes()).toEqual([
      {
        ...scope,
        path: original.path,
        version: original.version,
        content: "latest\r\nvalue",
      },
    ]);
    expect(editor.snapshot()).toMatchObject({
      text: "latest\nvalue",
      status: "saved",
    });
  });
  it("an undo to the clean buffer or a disposed editor does not write", async () => {
    const { editor, writes } = connection();
    editor.edit("x");
    editor.edit("a\nb");
    await vi.advanceTimersByTimeAsync(900);
    expect(writes()).toEqual([]);
    editor.edit("x");
    editor.pause();
    await vi.advanceTimersByTimeAsync(900);
    expect(writes()).toEqual([]);
  });
  it("serializes in-flight changes and advances the version before a second write, including undo", async () => {
    const { editor, writes, intercept } = connection();
    let release!: (v: EditableFile) => void;
    intercept(
      () =>
        new Promise<EditableFile>((resolve) => {
          release = resolve;
        }),
    );
    editor.edit("first");
    await vi.advanceTimersByTimeAsync(801);
    editor.edit("second");
    editor.edit("a\nb");
    await vi.advanceTimersByTimeAsync(1000);
    expect(writes()).toHaveLength(1);
    const done = editor.flush();
    intercept(async (content) => ({
      ...changed,
      content,
      version: "c".repeat(64),
    }));
    release({ ...changed, content: "first" });
    await done;
    expect(writes()[1]).toMatchObject({
      version: changed.version,
      content: original.content,
    });
    expect(editor.snapshot().status).toBe("saved");
    expect(editor.snapshot().text).toBe("a\nb");
  });
  it("blocks automatic writes after a conflict and permits only an explicit reload", async () => {
    const { editor, writes, replace } = connection();
    editor.edit("draft");
    replace(changed);
    await vi.advanceTimersByTimeAsync(800);
    expect(editor.snapshot()).toMatchObject({
      text: "draft",
      status: "conflict",
    });
    editor.edit("my newer draft");
    await vi.advanceTimersByTimeAsync(2000);
    await editor.flush();
    expect(writes()).toHaveLength(1);
    await editor.refresh(true);
    expect(editor.snapshot()).toMatchObject({
      text: "updated",
      status: "saved",
    });
    expect(writes()).toHaveLength(1);
  });
  it("requires a reviewed version before replacing the disk during a conflict, and does not overwrite a newer edit", async () => {
    const { editor, writes, replace } = connection();
    editor.edit("local");
    replace(changed);
    await editor.flush();
    await editor.replaceReviewed();
    expect(writes()).toHaveLength(1);
    await editor.refresh();
    expect(editor.comparison?.content).toBe("updated");
    expect(writes()).toHaveLength(1);
    replace({ ...changed, content: "newest", version: "d".repeat(64) });
    await editor.replaceReviewed();
    expect(writes()[1]).toMatchObject({
      content: "local",
      version: changed.version,
    });
    expect(editor.snapshot()).toMatchObject({
      text: "local",
      status: "conflict",
    });
    expect(editor.comparison).toBeUndefined();
  });
  it("holds a recovered conflict across another workspace switch until explicitly discarded", async () => {
    const { editor, open, replace } = connection();
    editor.edit("local");
    editor.pause();
    replace(changed);
    const again = open("ws", changed);
    again.pause();
    const next = open("ws", changed);
    await next.refresh();
    expect(next.snapshot().status).toBe("conflict");
    next.abandon();
    next.pause();
    expect(open("ws", changed).snapshot()).toMatchObject({
      text: "updated",
      status: "saved",
    });
  });
  it("never reloads a still-dirty buffer on reconnect or writes after grant revocation", async () => {
    const { editor, writes, grant } = connection();
    editor.edit("local");
    editor.pause();
    grant(false);
    await editor.refresh();
    expect(editor.snapshot()).toMatchObject({
      text: "local",
      status: "denied",
    });
    await vi.advanceTimersByTimeAsync(1500);
    await editor.flush();
    expect(writes()).toEqual([]);
    grant(true);
    await editor.refresh();
    expect(editor.snapshot().text).toBe("local");
    await vi.advanceTimersByTimeAsync(1500);
    expect(writes()).toEqual([]);
    await editor.retry();
    expect(writes()).toHaveLength(1);
  });
  it("does not apply a late write response following a disconnect and an external change", async () => {
    const { editor, writes, intercept, replace } = connection();
    let release!: (v: EditableFile) => void;
    intercept(
      () =>
        new Promise<EditableFile>((resolve) => {
          release = resolve;
        }),
    );
    editor.edit("my draft");
    const done = editor.flush();
    editor.pause();
    replace(changed);
    const refreshed = editor.refresh();
    expect(editor.snapshot().status).toBe("loading");
    release(changed);
    await refreshed;
    await done;
    expect(editor.snapshot()).toMatchObject({
      text: "my draft",
      status: "conflict",
    });
    expect(writes()).toHaveLength(1);
  });
  it("reconciles a save with a lost acknowledgement without duplicate writes", async () => {
    const { editor, writes, intercept, replace } = connection();
    intercept(async (content) => {
      replace({ ...changed, content });
      throw failure("NETWORK");
    });
    editor.edit("my draft");
    await editor.flush();
    expect(editor.snapshot().status).toBe("failed");
    await editor.retry();
    expect(editor.snapshot()).toMatchObject({
      status: "saved",
      text: "my draft",
    });
    expect(writes()).toHaveLength(1);
  });
  it("recovers unsaved edits only for the original remote, workspace and path", async () => {
    const { editor, open } = connection();
    editor.edit("recover me");
    editor.pause();
    expect(open().snapshot().text).toBe("recover me");
    expect(open("other").snapshot().text).toBe("a\nb");
    expect(open("ws", { ...original, path: "other.md" }).snapshot().text).toBe(
      "a\nb",
    );
    expect(open("ws", changed).snapshot().status).toBe("conflict");
    expect(connection().editor.snapshot().text).toBe("a\nb");
  });
  it.each([
    ["FORBIDDEN", "denied"],
    ["TOO_LARGE", "oversize"],
    ["ENOENT", "conflict"],
    ["NETWORK", "failed"],
  ])("preserves unsaved text on %s", async (code, status) => {
    const { editor, intercept } = connection();
    intercept(async () => {
      throw failure(code);
    });
    editor.edit("unsaved");
    await editor.flush();
    expect(editor.snapshot()).toMatchObject({ text: "unsaved", status });
  });
});
