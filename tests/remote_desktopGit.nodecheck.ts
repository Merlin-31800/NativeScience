import { afterEach, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { WorkspaceGitService } from "../src/main/remote/WorkspaceGitService";
import type { GitChange } from "../src/shared/remoteGit";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    expect(resolve(root).startsWith(join(resolve(tmpdir()), "ns-git-base-"))).toBe(true);
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
});

async function fixture(initial = "main") {
  const workspace = await mkdtemp(join(tmpdir(), "ns-git-base-"));
  roots.push(workspace);
  const git = (...args: string[]) =>
    execFileSync("git", [
      "-c", "user.name=QA", "-c", "user.email=qa@example.invalid",
      "-c", "commit.gpgsign=false", "-c", "core.hooksPath=.hooks-disabled",
      "-c", "core.autocrlf=false", ...args,
    ], { cwd: workspace, windowsHide: true, stdio: "pipe" }).toString().trim();
  const save = (name: string, value: string | Buffer) => writeFile(join(workspace, name), value);
  const commit = (message: string) => {
    git("add", "-A");
    git("commit", "-m", message);
  };
  git("init", "-b", initial);
  await save("example.txt", "original\n");
  commit("initial");
  const fork = git("rev-parse", "HEAD");
  git("checkout", "-b", "feature");
  const service = new WorkspaceGitService();
  const input = ({ path, version, area }: GitChange, dir = workspace) => ({
    workspace: dir, path, version, area,
  });
  return { workspace, git, save, commit, fork, service, input };
}

it("distinguishes base, all and uncommitted on diverged branches without changing the index", async () => {
  const { workspace, save, commit, fork, git, service, input } = await fixture();
  await save("example.txt", "committed\n");
  commit("feature");
  git("checkout", "main");
  await save("unrelated.txt", "main-only\n");
  commit("advance main");
  git("checkout", "feature");
  await save("example.txt", "staged\n");
  git("add", "--", "example.txt");
  await save("example.txt", "latest\n");
  await save("new [中文].txt", "untracked\n");
  const before = await readFile(join(workspace, ".git/index"));
  const base = await service.desktopStatus({ workspace }, "base");
  expect(base).toMatchObject({ baseBranch: "main", branch: "feature", mergeBase: fork });
  expect(base.changes.map(c => c.path)).toEqual(["example.txt"]);
  expect((await service.desktopDiff(input(base.changes[0]), "base")).patch).toContain("-original\n+committed");
  const all = await service.desktopStatus({ workspace }, "all", "main");
  expect(all.changes.map(c => c.area)).toEqual(["working", "untracked"]);
  expect((await service.desktopDiff(input(all.changes[0]), "all", "main")).patch).toContain("-original\n+latest");
  expect((await service.desktopDiff(input(all.changes[1]), "all", "main")).patch).toContain("+untracked");
  const dirty = await service.desktopStatus({ workspace }, "uncommitted");
  expect(dirty).toEqual(await service.status({ workspace }));
  expect(dirty.changes.map(c => c.area)).toEqual(["staged", "working", "untracked"]);
  expect(await readFile(join(workspace, ".git/index"))).toEqual(before);
});

it("limits nested checkouts and keeps old names for renamed files", async () => {
  const { workspace, save, commit, git, service, input } = await fixture("master");
  const inside = join(workspace, "inside");
  await mkdir(inside);
  await save("inside/a.md", "usable file\n");
  commit("seed");
  git("branch", "compare/local");
  git("mv", "inside/a.md", "inside/b.md");
  await save("sibling.txt", "outside\n");
  commit("move");
  await save("inside/untracked.txt", "inside\n");
  await save("outside.txt", "outside\n");
  const status = await service.desktopStatus({ workspace: inside }, "all", "compare/local");
  expect(status.changes.map(c => c.path)).toEqual(["b.md", "untracked.txt"]);
  expect(status.changes[0]).toMatchObject({ oldPath: "a.md", status: "R" });
  const diff = await service.desktopDiff(input(status.changes[0], inside), "all", "compare/local");
  expect(diff.patch).toContain("rename from a.md");
  expect(diff.patch).not.toContain("outside");
  expect((await service.desktopStatus({ workspace }, "base")).baseBranch).toBe("master");
});

it("refuses revision expressions and unknown bases, detects stale refs, and leaves remote inputs strict", async () => {
  const { workspace, save, commit, git, service, input } = await fixture("trunk");
  await save("example.txt", "next\n");
  commit("next");
  for (const name of [undefined, "--help", "HEAD~1", "refs/tags/ignored", "trunk...feature", "trunk\0", "missing"]) {
    await expect(service.desktopStatus({ workspace }, "base", name)).rejects.toMatchObject({ code: "GIT_BASE" });
  }
  await expect(service.status({ workspace, base: "trunk" })).rejects.toThrow();
  await expect(service.desktopStatus({ workspace }, "write" as "base")).rejects.toThrow();
  const status = await service.desktopStatus({ workspace }, "base", "trunk");
  const request = input(status.changes[0]);
  await expect(service.desktopDiff(request, "all", "trunk")).rejects.toMatchObject({ code: "CONFLICT" });
  git("update-ref", "refs/heads/trunk", "HEAD");
  await expect(service.desktopDiff(request, "base", "trunk")).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(service.diff({ ...request, base: "trunk" })).rejects.toThrow();
});

it("supports remote tracking names locally, protects binary and oversized committed files and ignores configured diff programs", async () => {
  const { workspace, save, commit, fork, git, service, input } = await fixture("trunk");
  git("update-ref", "refs/remotes/origin/trunk", fork);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
  await save("bad.dat", Buffer.from([0, 255, 1]));
  await save("large.txt", "x".repeat(262145));
  await save("example.txt", "ok\n");
  commit("data");
  await save("large.txt", "small\n");
  git("config", "diff.external", "echo executed > side-effect.txt");
  const status = await service.desktopStatus({ workspace }, "base");
  expect(status.baseBranch).toBe("origin/trunk");
  for (const path of ["bad.dat", "large.txt"]) {
    const row = status.changes.find(c => c.path === path)!;
    expect(await service.desktopDiff(input(row), "base", "origin/trunk")).toMatchObject({ kind: "unavailable" });
  }
  const ok = status.changes.find(c => c.path === "example.txt")!;
  expect((await service.desktopDiff(input(ok), "base", "origin/trunk")).patch).toContain("+ok");
  await expect(readFile(join(workspace, "side-effect.txt"))).rejects.toMatchObject({ code: "ENOENT" });
});
