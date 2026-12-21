import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WorkspaceFileService } from "../src/main/remote/WorkspaceFileService";
import { SourceFileService } from "../src/main/workspaces/sourceFileService";
import {
  FILE_TEXT_LIMIT,
  remoteFileWriteSchema,
} from "../src/shared/remoteFiles";

const stages = vi.hoisted(() => ({
  prepared: undefined as undefined | ((file: string) => Promise<void>),
  replaceAfterLink: false,
}));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    linkSync: (source: string, destination: string) => {
      fs.linkSync(source, destination);
      if (stages.replaceAfterLink) {
        fs.unlinkSync(source);
        fs.writeFileSync(source, "unrelated");
      }
    },
  };
});
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args);
      if (args[1] === "wx") {
        const close = handle.close.bind(handle);
        handle.close = async () => {
          await close();
          await stages.prepared?.(String(args[0]));
        };
      }
      return handle;
    },
  };
});
const roots: string[] = [];
afterEach(async () => {
  stages.prepared = undefined;
  stages.replaceAfterLink = false;
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
const allow = () => true;
async function fixture(content: string | Buffer = "hello") {
  const base = await mkdtemp(join(tmpdir(), "nexus-phone-save-"));
  roots.push(base);
  const workspace = join(base, "workspace");
  await mkdir(join(workspace, "src"), { recursive: true });
  const path = "src/notes.md";
  const file = join(workspace, path);
  await writeFile(file, content);
  const service = new WorkspaceFileService();
  const query = { workspace, path };
  const first = await service.read(query);
  const version = (first.kind === "text" && first.version) || "0".repeat(64);
  const command = { ...query, content: "updated", version };
  return { base, workspace, query, file, service, first, command };
}
describe("versioned phone text edits", () => {
  it("preserves a foreign stage after desktop exclusive creation via the same publisher", async () => {
    const { workspace } = await fixture();
    const local = new SourceFileService(() => workspace);
    let temp = "";
    stages.prepared = async (path) => {
      temp = path;
    };
    stages.replaceAfterLink = true;
    await local.save({
      workspace,
      path: "new.txt",
      baseline: null,
      content: "first",
    });
    expect(await readFile(join(workspace, "new.txt"), "utf8")).toBe("first");
    expect(await readFile(temp, "utf8")).toBe("unrelated");
  });
  it("requires a scoped path, exact version, plain content and no extra request fields", async () => {
    const { command } = await fixture();
    expect(remoteFileWriteSchema.safeParse(command).success).toBe(true);
    for (const fields of [
      { version: undefined },
      { version: null },
      { version: "*" },
      { force: true },
      { path: "../foo" },
      { path: "a:stream" },
      { path: "" },
      { path: "C:/outside.txt" },
      { content: 1 },
    ]) {
      expect(
        remoteFileWriteSchema.safeParse({ ...command, ...fields }).success,
      ).toBe(false);
    }
  });
  it.each(["", "\uFEFF"])(
    "preserves original UTF-8 BOM (%j), Windows line endings, and returns the next editable version",
    async (bom) => {
      const { command, query, file, service, first } = await fixture(
        bom + "第一行\r\n第二行\r\n",
      );
      expect(first).toMatchObject({
        kind: "text",
        content: "第一行\r\n第二行\r\n",
        version: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      const changed = await service.write(
        { ...command, content: "改过了\n第二行\n" },
        allow,
      );
      expect(changed).toMatchObject({
        kind: "text",
        content: "改过了\r\n第二行\r\n",
        markdown: true,
      });
      expect(await readFile(file, "utf8")).toBe(bom + "改过了\r\n第二行\r\n");
      expect(changed).toEqual(await service.read(query));
      if (changed.kind !== "text") throw Error("expected text");
      expect(changed.version).not.toBe(command.version);
      await service.write(
        { ...command, version: changed.version, content: "" },
        allow,
      );
      expect(await readFile(file, "utf8")).toBe(bom);
    },
  );
  it("refuses stale or repeated versions including same-size external edits and never recreates a removed file", async () => {
    const { service, file, command } = await fixture();
    await writeFile(file, "other");
    await expect(service.write(command, allow)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(await readFile(file, "utf8")).toBe("other");
    await unlink(file);
    await expect(service.write(command, allow)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("does not let two phones publish different changes against the same version", async () => {
    const { service, file, command } = await fixture();
    const writes = await Promise.allSettled([
      service.write(command, allow),
      new WorkspaceFileService().write(
        { ...command, content: "parallel" },
        allow,
      ),
    ]);
    expect(writes.filter((w) => w.status === "fulfilled")).toHaveLength(1);
    expect(writes.filter((w) => w.status === "rejected")).toMatchObject([
      { reason: { code: "CONFLICT" } },
    ]);
    expect(await readFile(file, "utf8")).toBe(
      writes[0].status === "fulfilled" ? "updated" : "parallel",
    );
    await expect(service.write(command, allow)).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });
  it("does not publish a prepared edit after revocation and cleans its own stage", async () => {
    const { service, workspace, file, command } = await fixture();
    await expect(service.write(command, () => false)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    let granted = true;
    stages.prepared = async () => {
      granted = false;
    };
    await expect(service.write(command, () => granted)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(await readFile(file, "utf8")).toBe("hello");
    expect(await readdir(join(workspace, "src"))).toEqual(["notes.md"]);
  });
  it("revalidates the original immediately before publishing a staged edit", async () => {
    const { service, file, command } = await fixture();
    stages.prepared = async () => {
      await writeFile(file, "external");
    };
    await expect(service.write(command, allow)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(await readFile(file, "utf8")).toBe("external");
  });
  it("will not publish or unlink a replacement stage owned by another writer", async () => {
    const { service, file, command } = await fixture();
    let temp = "";
    stages.prepared = async (path) => {
      temp = path;
      await rename(path, path + ".moved");
      await writeFile(path, "unrelated");
    };
    await expect(service.write(command, allow)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(await readFile(file, "utf8")).toBe("hello");
    expect(await readFile(temp, "utf8")).toBe("unrelated");
  });
  it.each([
    Buffer.from([0xc3, 0x28]),
    Buffer.from([0, 1, 2]),
    "a\r\nb\nc",
    "a\rb",
    "a".repeat(FILE_TEXT_LIMIT + 1),
  ])(
    "does not edit invalid, binary, mixed-line-ending or oversized content (%#)",
    async (value) => {
      const { service, file, command, first } = await fixture(value);
      expect(first).not.toHaveProperty("version");
      await expect(service.write(command, allow)).rejects.toBeDefined();
      expect(await readFile(file)).toEqual(Buffer.from(value));
    },
  );
  it("checks UTF-8 size after conversion and rejects invalid new text", async () => {
    const { service, command, file } = await fixture("\uFEFFfirst\r\n");
    for (const content of ["a\u0000b", "\ud803", "a\u0007"]) {
      await expect(
        service.write({ ...command, content }, allow),
      ).rejects.toBeDefined();
    }
    for (const content of [
      "字".repeat(100000),
      "x".repeat(FILE_TEXT_LIMIT),
      "\n".repeat(150000),
    ]) {
      await expect(
        service.write({ ...command, content }, allow),
      ).rejects.toMatchObject({ code: "TOO_LARGE" });
    }
    expect(await readFile(file, "utf8")).toBe("\uFEFFfirst\r\n");
  });
  it("saves exactly the limit, rejects the next byte, and leaves unrelated revisions untouched", async () => {
    const { service, command, workspace, file } = await fixture("hello\n");
    await expect(
      service.write(
        { ...command, content: "x".repeat(FILE_TEXT_LIMIT + 1) },
        allow,
      ),
    ).rejects.toMatchObject({ code: "TOO_LARGE" });
    await writeFile(join(workspace, "other.md"), "hello\n");
    await expect(
      service.write({ ...command, path: "other.md" }, allow),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const unchanged = await service.write(
      { ...command, content: "hello\n" },
      allow,
    );
    expect(unchanged).toMatchObject({ version: command.version });
    const saved = await service.write(
      { ...command, content: "x".repeat(FILE_TEXT_LIMIT) },
      allow,
    );
    expect(saved.bytes).toBe(FILE_TEXT_LIMIT);
    expect((await readFile(file)).length).toBe(FILE_TEXT_LIMIT);
  });
  it("never changes an ordinary UTF-8 file into an unpreviewable format", async () => {
    const { service, command, file } = await fixture();
    for (const content of ["\uFEFFhello", "a\rb"]) {
      await expect(
        service.write({ ...command, content }, allow),
      ).rejects.toMatchObject({ code: "UNSUPPORTED_FILE" });
    }
    expect(await readFile(file, "utf8")).toBe("hello");
  });
  it("does not offer edits on protected paths, hard links, or read-only text", async () => {
    const { service, workspace, command, file, query } = await fixture();
    for (const name of [".git", ".ssh"]) {
      await mkdir(join(workspace, name));
      const path = name + "/config";
      await writeFile(join(workspace, path), "blocked");
      await expect(
        service.write({ ...command, path }, allow),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(await readFile(join(workspace, path), "utf8")).toBe("blocked");
    }
    await chmod(file, 0o444);
    try {
      expect(await service.read(query)).not.toHaveProperty("version");
      await expect(service.write(command, allow)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
    } finally {
      await chmod(file, 0o644);
    }
    await link(file, join(workspace, "hard"));
    expect(await service.read(query)).not.toHaveProperty("version");
    await expect(service.write(command, allow)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });
  it("refuses a junction pointing outside the workspace", async () => {
    const { service, workspace, base, command } = await fixture();
    const outside = join(base, "other");
    await mkdir(outside);
    await writeFile(join(outside, "notes.md"), "other");
    await symlink(
      outside,
      join(workspace, "pointer"),
      process.platform === "win32" ? "junction" : "dir",
    );
    await expect(
      service.write({ ...command, path: "pointer/notes.md" }, allow),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await readFile(join(outside, "notes.md"), "utf8")).toBe("other");
  });
});
