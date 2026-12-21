import { afterEach, describe, expect, it, vi } from "vitest";
import {
  mkdtemp,
  mkdir,
  writeFile,
  symlink,
  rm,
  readFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { WorkspaceFileService } from "../src/main/remote/WorkspaceFileService";
import { RemoteBridge } from "../src/main/remote/RemoteBridge";
import { remoteRequestSchema } from "../src/shared/remoteProtocol";
import {
  FILE_TEXT_LIMIT,
  FILE_IMAGE_LIMIT,
  FILE_LIST_PAGE,
  remoteFilePathSchema,
  resolveFileLink,
} from "../src/shared/remoteFiles";
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
async function fixture() {
  const base = await mkdtemp(join(tmpdir(), "nexus-file-browser-"));
  roots.push(base);
  const workspace = join(base, "workspace");
  await mkdir(workspace);
  return { base, workspace, files: new WorkspaceFileService() };
}
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ZAAAAABJRU5ErkJggg==",
  "base64",
);
describe("read-only workspace file protocol", () => {
  it("resolves local Markdown links without crossing the workspace or opening URLs", () => {
    expect(resolveFileLink("docs/guide.md", "../src/index.ts#L1")).toEqual({
      path: "src/index.ts",
      directory: false,
    });
    expect(resolveFileLink("README.md", "docs/")).toEqual({
      path: "docs",
      directory: true,
    });
    expect(resolveFileLink("docs/guide.md", "../")).toEqual({
      path: "",
      directory: true,
    });
    expect(resolveFileLink("README.md", "%E6%96%87%E6%A1%A3.md")).toEqual({
      path: "文档.md",
      directory: false,
    });
    for (const link of [
      "../../secret",
      "%2e%2e/secret",
      "/etc/passwd",
      "//evil/a",
      "file:///secret",
      "https://example.com/",
      "javascript:alert(1)",
      "C:/secret",
      "a%5cb",
      "a%00b",
      "%ZZ",
      "#local",
    ])
      expect(resolveFileLink("README.md", link), link).toBeNull();
  });
  it("rejects escape/device/ADS/control paths and refuses any write-shaped request", () => {
    for (const path of [
      "../secret",
      "/etc/passwd",
      "C:/secret",
      "C:\\secret",
      "\\\\server\\share",
      "a/../../secret",
      "a//b",
      "./a",
      "a:b",
      "a/CON.txt",
      "a\0b",
      "file.",
      "file ",
      "a/.. /secret",
    ])
      expect(remoteFilePathSchema.safeParse(path).success, path).toBe(false);
    expect(remoteFilePathSchema.safeParse("文档/产品 说明.md").success).toBe(
      true,
    );
    for (const request of [
      {
        method: "file.write",
        params: { workspace: "x", path: "a", content: "x" },
      },
      {
        method: "file.read",
        params: { workspace: "x", path: "a", absolutePath: "/etc/passwd" },
      },
    ])
      expect(remoteRequestSchema.safeParse(request).success).toBe(false);
  });
  it("paginates folders first with stable relative paths, hidden files and a directory-bound cursor", async () => {
    const { workspace, files } = await fixture();
    await Promise.all(
      Array.from({ length: FILE_LIST_PAGE + 3 }, (_, n) =>
        writeFile(join(workspace, `file-${n}.txt`), "x"),
      ),
    );
    await mkdir(join(workspace, "source"));
    await writeFile(join(workspace, ".hidden"), "hidden");
    const first = await files.list({ workspace, path: "" });
    expect(first.entries).toHaveLength(FILE_LIST_PAGE);
    expect(first.entries[0]).toMatchObject({
      path: "source",
      kind: "directory",
    });
    const next = await files.list({
      workspace,
      path: "",
      cursor: first.nextCursor,
    });
    expect(
      new Set([...first.entries, ...next.entries].map((e) => e.path)).size,
    ).toBe(FILE_LIST_PAGE + 4);
    expect(next.nextCursor).toBeUndefined();
    expect(
      (await files.list({ workspace, showHidden: true })).entries.some(
        (e) => e.name === ".hidden",
      ),
    ).toBe(true);
    await expect(
      files.list({ workspace, showHidden: true, cursor: first.nextCursor }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await writeFile(join(workspace, "new.txt"), "new");
    await expect(
      files.list({ workspace, cursor: first.nextCursor }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });
  it("reads UTF-8/Markdown/source exactly without writes, including the text size boundary", async () => {
    const { workspace, files } = await fixture();
    const content = "# 文档\n\n**保留内容**\n";
    await writeFile(join(workspace, "README.md"), content);
    expect(await files.read({ workspace, path: "README.md" })).toMatchObject({
      path: "README.md",
      kind: "text",
      content,
      language: "Markdown",
      markdown: true,
    });
    await writeFile(join(workspace, "exact.txt"), "x".repeat(FILE_TEXT_LIMIT));
    expect((await files.read({ workspace, path: "exact.txt" })).kind).toBe(
      "text",
    );
    await writeFile(
      join(workspace, "larger.txt"),
      "x".repeat(FILE_TEXT_LIMIT + 1),
    );
    expect(await files.read({ workspace, path: "larger.txt" })).toMatchObject({
      kind: "unsupported",
    });
    await writeFile(join(workspace, "page.html"), "<script>alert(1)</script>");
    expect(await files.read({ workspace, path: "page.html" })).toMatchObject({
      kind: "text",
      content: "<script>alert(1)</script>",
      markdown: false,
    });
    expect(await readFile(join(workspace, "README.md"), "utf8")).toBe(content);
  });
  it("never follows outside or inside directory junctions and preserves sensitive-file protection", async () => {
    const { base, workspace, files } = await fixture();
    const outside = join(base, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "secret.txt"), "private");
    await symlink(
      outside,
      join(workspace, "outside-link"),
      process.platform === "win32" ? "junction" : "dir",
    );
    await mkdir(join(workspace, "inside"));
    await symlink(
      join(workspace, "inside"),
      join(workspace, "inside-link"),
      process.platform === "win32" ? "junction" : "dir",
    );
    expect(
      (await files.list({ workspace })).entries.find(
        (e) => e.name === "outside-link",
      )?.kind,
    ).toBe("symlink");
    await expect(
      files.read({ workspace, path: "outside-link/secret.txt" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      files.list({ workspace, path: "inside-link" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await mkdir(join(workspace, ".ssh"));
    await writeFile(join(workspace, ".ssh", "config"), "private");
    await expect(
      files.read({ workspace, path: ".ssh/config" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
  it("sniffs images, bounds decoded dimensions, and reports binaries/large/missing files honestly", async () => {
    const { workspace, files } = await fixture();
    await writeFile(join(workspace, "pixel.dat"), png);
    expect(await files.read({ workspace, path: "pixel.dat" })).toMatchObject({
      kind: "image",
      mime: "image/png",
      width: 1,
      height: 1,
      data: png.toString("base64"),
    });
    const hugeDimensions = Buffer.from(png);
    const exactImage = Buffer.alloc(FILE_IMAGE_LIMIT);
    png.copy(exactImage);
    await writeFile(join(workspace, "exact-image.png"), exactImage);
    expect(
      await files.read({ workspace, path: "exact-image.png" }),
    ).toMatchObject({ kind: "image", bytes: FILE_IMAGE_LIMIT });
    hugeDimensions.writeUInt32BE(100000, 16);
    await writeFile(join(workspace, "large.png"), hugeDimensions);
    expect((await files.read({ workspace, path: "large.png" })).kind).toBe(
      "unsupported",
    );
    await writeFile(join(workspace, "binary.bin"), Buffer.from([0, 1, 2, 255]));
    expect((await files.read({ workspace, path: "binary.bin" })).kind).toBe(
      "unsupported",
    );
    await writeFile(
      join(workspace, "large.bin"),
      Buffer.alloc(FILE_IMAGE_LIMIT + 1),
    );
    expect((await files.read({ workspace, path: "large.bin" })).kind).toBe(
      "unsupported",
    );
    await expect(
      files.read({ workspace, path: "missing.txt" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
  it("does not dispatch reads from unopened workspaces or deliver a result after a grant is removed", async () => {
    const { base, workspace } = await fixture(),
      other = join(base, "other");
    await mkdir(other);
    let grants = [workspace],
      finish!: (value: unknown) => void;
    const calls: string[] = [],
      replies: any[] = [];
    const bridge = new RemoteBridge(
      {
        ensureStarted: async () => {},
        subscribeEvents: () => () => {},
        call: async <T>(method: string): Promise<T> => {
          calls.push(method);
          return (await new Promise((resolve) => {
            finish = resolve;
          })) as T;
        },
      },
      () => grants,
      (reply) => replies.push(reply),
    );
    await bridge.receive({
      version: 1,
      id: randomUUID(),
      request: {
        method: "file.read",
        params: { workspace: other, path: "file.txt" },
      },
    });
    expect(replies[0].error.code).toBe("FORBIDDEN");
    expect(calls).toEqual([]);
    const pending = bridge.receive({
      version: 1,
      id: randomUUID(),
      request: { method: "file.read", params: { workspace, path: "file.txt" } },
    });
    await vi.waitFor(() => expect(calls).toEqual(["remote.file.read"]));
    grants = [];
    finish({ kind: "text", content: "must not be delivered" });
    await pending;
    expect(replies.at(-1).error.code).toBe("FORBIDDEN");
    expect(replies.some((r) => r.result)).toBe(false);
    bridge.close();
  });
});
