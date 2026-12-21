import { afterEach, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  rm,
  rename,
  symlink,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { WorkspaceGitService } from "../src/main/remote/WorkspaceGitService";
import { diffLines, type GitChange } from "../src/shared/remoteGit";
import { remoteRequestSchema } from "../src/shared/remoteProtocol";
import { RemoteBridge } from "../src/main/remote/RemoteBridge";
import { randomUUID } from "node:crypto";
import { getRuntimeProcesses } from "../src/main/agent/runtime/ProcessSupervisor";
const roots: string[] = [];
afterEach(async () => {
  for (const dir of roots.splice(0)) {
    expect(resolve(dir).startsWith(resolve(tmpdir()))).toBe(true);
    await rm(dir, { recursive: true, force: true });
  }
});
function git(cwd: string, ...args: string[]) {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=QA",
      "-c",
      "user.email=qa@example.invalid",
      "-c",
      "core.autocrlf=false",
      ...args,
    ],
    { cwd, windowsHide: true, stdio: "pipe" },
  ).toString();
}
async function fixture(commit = true) {
  const workspace = await mkdtemp(join(tmpdir(), "nexus-git-test-"));
  roots.push(workspace);
  git(workspace, "init", "-b", "main");
  await writeFile(join(workspace, "tracked.txt"), "first\nsecond\n");
  if (commit) {
    git(workspace, "add", "--", ".");
    git(workspace, "commit", "-m", "baseline");
  }
  const service = new WorkspaceGitService();
  const preview = (change: GitChange) =>
    service.diff({
      workspace,
      path: change.path,
      area: change.area,
      version: change.version,
    });
  return { workspace, service, preview };
}
it("separates index and worktree changes, includes untracked/empty files, and never writes the index", async () => {
  const { workspace, service, preview } = await fixture();
  await writeFile(join(workspace, "tracked.txt"), "first\nstaged\n");
  git(workspace, "add", "--", "tracked.txt");
  await writeFile(join(workspace, "tracked.txt"), "first\nworking\n");
  await writeFile(join(workspace, "new 中文 [x].txt"), "new\n");
  await writeFile(join(workspace, "empty.txt"), "");
  const index = await readFile(join(workspace, ".git/index"));
  const status = await service.status({ workspace });
  expect(status.branch).toBe("main");
  expect(
    status.changes.filter((c) => c.path === "tracked.txt").map((c) => c.area),
  ).toEqual(["staged", "working"]);
  const staged = await preview(
    status.changes.find((c) => c.area === "staged")!,
  );
  expect(staged).toMatchObject({ kind: "patch", additions: 1, deletions: 1 });
  expect(staged.patch).toContain("+staged");
  expect(staged.patch).not.toContain("+working");
  const working = await preview(
    status.changes.find((c) => c.area === "working")!,
  );
  expect(working.patch).toContain("-staged\n+working");
  expect(
    (await preview(status.changes.find((c) => c.path === "new 中文 [x].txt")!))
      .patch,
  ).toContain("+new");
  expect(
    await preview(status.changes.find((c) => c.path === "empty.txt")!),
  ).toMatchObject({ kind: "patch", additions: 0 });
  expect(await readFile(join(workspace, ".git/index"))).toEqual(index);
});
it("handles deletion, staged rename, unborn/detached HEAD and linked worktrees", async () => {
  const { workspace, service, preview } = await fixture();
  await rename(join(workspace, "tracked.txt"), join(workspace, "renamed.txt"));
  git(workspace, "add", "-A");
  const renamed = (await service.status({ workspace })).changes.find(
    (c) => c.path === "renamed.txt",
  )!;
  expect(renamed).toMatchObject({
    status: "R",
    oldPath: "tracked.txt",
    area: "staged",
  });
  expect((await preview(renamed)).patch).toContain("rename from tracked.txt");
  git(workspace, "commit", "-m", "rename");
  await rm(join(workspace, "renamed.txt"));
  const removed = (await service.status({ workspace })).changes[0];
  expect(removed.status).toBe("D");
  expect(await preview(removed)).toMatchObject({ additions: 0, deletions: 2 });
  const empty = await fixture(false);
  expect(
    (await empty.service.status({ workspace: empty.workspace })).changes[0]
      .area,
  ).toBe("untracked");
  git(workspace, "checkout", "--detach");
  expect((await service.status({ workspace })).branch).toContain("分离 HEAD");
  const linked = join(workspace, "linked");
  git(workspace, "worktree", "add", "-b", "linked-test", linked);
  await writeFile(join(linked, "renamed.txt"), "linked\n");
  expect(
    (await service.status({ workspace: linked })).changes.some(
      (c) => c.path === "renamed.txt",
    ),
  ).toBe(true);
});
it("scopes a subdirectory workspace and refuses stale versions and arbitrary write/ref requests", async () => {
  const { workspace, service } = await fixture();
  const inside = join(workspace, "inside");
  await mkdir(inside);
  await writeFile(join(inside, "a.txt"), "inside");
  await writeFile(join(workspace, "outside.txt"), "outside");
  const status = await service.status({ workspace: inside });
  expect(status.changes.map((c) => c.path)).toEqual(["a.txt"]);
  const entry = status.changes[0];
  await writeFile(join(inside, "a.txt"), "changed bigger");
  await expect(
    service.diff({
      workspace: inside,
      path: entry.path,
      area: entry.area,
      version: entry.version,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  for (const request of [
    {
      method: "git.diff",
      params: {
        workspace,
        path: "../outside.txt",
        area: "working",
        version: "a".repeat(64),
      },
    },
    {
      method: "git.diff",
      params: {
        workspace,
        path: "a",
        area: "working",
        version: "a".repeat(64),
        ref: "HEAD~3",
      },
    },
    { method: "git.commit", params: { workspace } },
  ])
    expect(remoteRequestSchema.safeParse(request).success).toBe(false);
});
it("does not run configured clean/process/fsmonitor/external diff or textconv programs", async () => {
  const { workspace, service, preview } = await fixture();
  await writeFile(
    join(workspace, ".gitattributes"),
    "*.txt filter=hostile diff=hostile\n",
  );
  // Every command would create this sentinel if invoked, including status clean filters.
  const command = "echo executed > side-effect.txt";
  for (const key of [
    "filter.hostile.clean",
    "filter.hostile.process",
    "core.fsmonitor",
    "diff.external",
    "diff.hostile.textconv",
  ])
    git(workspace, "config", key, command);
  git(workspace, "config", "filter.hostile.required", "true");
  await writeFile(join(workspace, "tracked.txt"), "changed\n");
  const entry = (await service.status({ workspace })).changes.find(
    (c) => c.path === "tracked.txt",
  )!;
  expect((await preview(entry)).patch).toContain("+changed");
  await expect(
    readFile(join(workspace, "side-effect.txt")),
  ).rejects.toMatchObject({ code: "ENOENT" });
});
it("reports binary/large/protected/link files and non-repositories without pretending clean", async () => {
  const { workspace, service, preview } = await fixture();
  await writeFile(join(workspace, "binary.dat"), Buffer.from([0, 255, 0]));
  await writeFile(join(workspace, "large.txt"), "x".repeat(262145));
  await mkdir(join(workspace, ".ssh"));
  await writeFile(join(workspace, ".ssh/config"), "private");
  await symlink(
    join(workspace, ".ssh"),
    join(workspace, "link"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const status = await service.status({ workspace });
  expect(
    await preview(status.changes.find((c) => c.path === "binary.dat")!),
  ).toMatchObject({ kind: "unavailable" });
  expect(
    await preview(status.changes.find((c) => c.path === "large.txt")!),
  ).toMatchObject({ kind: "unavailable" });
  expect(
    status.changes.find((c) => c.path === ".ssh/config")?.blocked,
  ).toBeTruthy();
  const notRepo = await mkdtemp(join(tmpdir(), "nexus-git-test-"));
  roots.push(notRepo);
  await expect(service.status({ workspace: notRepo })).rejects.toMatchObject({
    code: "NOT_REPOSITORY",
  });
});
it("uses literal tracked pathspecs and handles conflicts/non-UTF8/oversized patches", async () => {
  const { workspace, service, preview } = await fixture();
  await writeFile(join(workspace, "a[1].txt"), "before\n");
  await writeFile(join(workspace, "a1.txt"), "other\n");
  git(workspace, "add", "-A");
  git(workspace, "commit", "-m", "names");
  await writeFile(join(workspace, "a[1].txt"), "literal only\n");
  await writeFile(join(workspace, "a1.txt"), "should not appear\n");
  await writeFile(
    join(workspace, "tracked.txt"),
    Buffer.from([255, 254, 97, 10]),
  );
  await writeFile(join(workspace, "many-lines.txt"), "line\n".repeat(5001));
  let status = await service.status({ workspace });
  const literal = await preview(
    status.changes.find((c) => c.path === "a[1].txt")!,
  );
  expect(literal.patch).toContain("+literal only");
  expect(literal.patch).not.toContain("should not appear");
  await writeFile(join(workspace, "a1.txt"), "GIT binary patch\n");
  const literalBinaryMarker = (
    await service.status({ workspace })
  ).changes.find((c) => c.path === "a1.txt")!;
  expect(await preview(literalBinaryMarker)).toMatchObject({
    kind: "patch",
    additions: 1,
  });
  expect(
    await preview(status.changes.find((c) => c.path === "tracked.txt")!),
  ).toMatchObject({
    kind: "unavailable",
    reason: expect.stringContaining("UTF-8"),
  });
  expect(
    await preview(status.changes.find((c) => c.path === "many-lines.txt")!),
  ).toMatchObject({
    kind: "unavailable",
    reason: expect.stringContaining("5000"),
  });
  git(workspace, "reset", "--hard", "HEAD");
  git(workspace, "checkout", "-b", "other");
  await writeFile(join(workspace, "tracked.txt"), "branch other\n");
  git(workspace, "add", "tracked.txt");
  git(workspace, "commit", "-m", "other");
  git(workspace, "checkout", "main");
  await writeFile(join(workspace, "tracked.txt"), "branch main\n");
  git(workspace, "add", "tracked.txt");
  git(workspace, "commit", "-m", "main");
  expect(() => git(workspace, "merge", "--no-edit", "other")).toThrow();
  status = await service.status({ workspace });
  const conflict = status.changes.find((c) => c.path === "tracked.txt")!;
  expect(conflict.status).toBe("U");
  expect(await preview(conflict)).toMatchObject({
    kind: "unavailable",
    reason: expect.stringContaining("冲突"),
  });
  expect(getRuntimeProcesses()).toEqual([]);
});
it("bounds change rows and does not disclose an outside rename source", async () => {
  const { workspace, service } = await fixture();
  const inside = join(workspace, "inside");
  await mkdir(inside);
  await rename(join(workspace, "tracked.txt"), join(inside, "moved.txt"));
  git(workspace, "add", "-A");
  const moved = (await service.status({ workspace: inside })).changes[0];
  expect(moved.oldPath).toBeUndefined();
  const movedDiff = await service.diff({
    workspace: inside,
    path: moved.path,
    area: moved.area,
    version: moved.version,
  });
  expect(movedDiff.kind).toBe("patch");
  expect(movedDiff.patch).toContain("+first");
  expect(movedDiff.patch).not.toContain("tracked.txt");
  await Promise.all(
    Array.from({ length: 502 }, (_, i) =>
      writeFile(join(inside, `new-${i}.txt`), "x"),
    ),
  );
  const status = await service.status({ workspace: inside });
  expect(status.changes).toHaveLength(500);
  expect(status.limited).toBe(true);
});
it("checks Git workspace grants before dispatch and again after a pending query", async () => {
  const { workspace } = await fixture();
  let grants: string[] = [],
    finish!: (value: any) => void;
  const calls: string[] = [],
    replies: any[] = [];
  const bridge = new RemoteBridge(
    {
      ensureStarted: async () => {},
      subscribeEvents: () => () => {},
      call: async <T>(method: string): Promise<T> => {
        calls.push(method);
        return new Promise((resolve) => {
          finish = resolve as any;
        });
      },
    },
    () => grants,
    (reply) => replies.push(reply),
  );
  await bridge.receive({
    version: 1,
    id: randomUUID(),
    request: { method: "git.status", params: { workspace } },
  });
  expect(calls).toEqual([]);
  expect(replies[0].error.code).toBe("FORBIDDEN");
  grants = [workspace];
  const pending = bridge.receive({
    version: 1,
    id: randomUUID(),
    request: { method: "git.status", params: { workspace } },
  });
  const deadline = Date.now() + 1000;
  while (!finish && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 5));
  expect(calls).toEqual(["remote.git.status"]);
  grants = [];
  finish({ branch: "private", changes: [] });
  await pending;
  expect(replies.at(-1).error.code).toBe("FORBIDDEN");
  expect(replies.some((r) => r.result)).toBe(false);
  bridge.close();
});
it("numbers additions/removals correctly even when source lines resemble file headers", () => {
  expect(
    diffLines(
      "--- a/a\n+++ b/a\n@@ -1,2 +1,2 @@\n--- old literal\n+++ new literal\n context\n",
    ),
  ).toEqual([
    { type: "meta", text: "--- a/a" },
    { type: "meta", text: "+++ b/a" },
    { type: "hunk", text: "@@ -1,2 +1,2 @@" },
    { type: "delete", text: "-- old literal", old: 1 },
    { type: "add", text: "++ new literal", next: 1 },
    { type: "context", text: "context", old: 2, next: 2 },
  ]);
});
