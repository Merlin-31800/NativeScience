import { afterEach, expect, it, vi } from "vitest";
import {
  mkdtemp,
  mkdir,
  writeFile,
  rename,
  symlink,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const hooks = vi.hoisted(() => ({
  beforeOpen: undefined as undefined | (() => Promise<void>),
  afterRead: undefined as undefined | (() => Promise<void>),
  beforeDirectory: undefined as undefined | (() => Promise<void>),
}));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      await hooks.beforeOpen?.();
      const handle = await fs.open(...args),
        read = handle.read.bind(handle);
      handle.read = (async (...params: any[]) => {
        const result = await (read as any)(...params);
        await hooks.afterRead?.();
        return result;
      }) as any;
      return handle;
    },
    opendir: async (...args: Parameters<typeof fs.opendir>) => {
      await hooks.beforeDirectory?.();
      return fs.opendir(...args);
    },
  };
});
import { WorkspaceFileService } from "../src/main/remote/WorkspaceFileService";
const bases: string[] = [];
async function fixture() {
  const base = await mkdtemp(join(tmpdir(), "nexus-file-race-"));
  bases.push(base);
  const workspace = join(base, "workspace"),
    outside = join(base, "outside");
  await mkdir(join(workspace, "src"), { recursive: true });
  await mkdir(outside);
  await writeFile(join(workspace, "src", "a.txt"), "inside");
  await writeFile(join(outside, "a.txt"), "outside-content");
  return { base, workspace, outside, service: new WorkspaceFileService() };
}
afterEach(async () => {
  hooks.beforeOpen = hooks.afterRead = hooks.beforeDirectory = undefined;
  for (const base of bases.splice(0))
    await rm(base, { recursive: true, force: true });
});
it("rejects a file changed during an actual descriptor read", async () => {
  const { workspace, service } = await fixture();
  hooks.afterRead = async () => {
    hooks.afterRead = undefined;
    await writeFile(join(workspace, "src", "a.txt"), "changed and larger");
  };
  await expect(
    service.read({ workspace, path: "src/a.txt" }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
});
it("does not read bytes after a parent is replaced with an outside junction", async () => {
  const { workspace, outside, service } = await fixture();
  const read = vi.fn();
  hooks.afterRead = read;
  hooks.beforeOpen = async () => {
    hooks.beforeOpen = undefined;
    await rename(join(workspace, "src"), join(workspace, "original"));
    await symlink(
      outside,
      join(workspace, "src"),
      process.platform === "win32" ? "junction" : "dir",
    );
  };
  await expect(
    service.read({ workspace, path: "src/a.txt" }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(read).not.toHaveBeenCalled();
});
it("does not publish directory names when the directory becomes a junction during listing", async () => {
  const { workspace, outside, service } = await fixture();
  hooks.beforeDirectory = async () => {
    hooks.beforeDirectory = undefined;
    await rename(join(workspace, "src"), join(workspace, "original"));
    await symlink(
      outside,
      join(workspace, "src"),
      process.platform === "win32" ? "junction" : "dir",
    );
  };
  await expect(service.list({ workspace, path: "src" })).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
});
