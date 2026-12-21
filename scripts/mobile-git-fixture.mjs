import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
export async function createMobileGitFixture(workspace) {
  const root = resolve(import.meta.dirname, ".."),
    output = join(root, ".tmp/mobile-git-service-fixture.mjs");
  await build({
    entryPoints: [join(root, "src/main/remote/WorkspaceGitService.ts")],
    outfile: output,
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
  });
  const { WorkspaceGitService } = await import(pathToFileURL(output).href),
    service = new WorkspaceGitService();
  const git = (...args) =>
    execFileSync(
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
      { cwd: workspace, windowsHide: true, stdio: "pipe" },
    );
  await mkdir(join(workspace, "changes"));
  await writeFile(join(workspace, "changes/tracked.txt"), "first\nbaseline\n");
  await writeFile(join(workspace, "changes/deleted.txt"), "deleted line\n");
  git("init", "-b", "main");
  git("add", "--", ".");
  git("commit", "-m", "UI baseline");
  await writeFile(
    join(workspace, "changes/tracked.txt"),
    "first\nstaged example\n",
  );
  git("add", "--", "changes/tracked.txt");
  await writeFile(
    join(workspace, "changes/tracked.txt"),
    "first\nworking example\n" +
      "// 一段需要在窄屏上自动换行的代码".repeat(8) +
      "\n",
  );
  await rm(join(workspace, "changes/deleted.txt"));
  await writeFile(join(workspace, "changes/new 中文.txt"), "new file\n");
  await writeFile(
    join(workspace, "changes/binary.dat"),
    Buffer.from([0, 255, 12]),
  );
  let legacy = false,
    notRepo = false,
    held,
    hold = false,
    markStarted;
  let started = Promise.resolve();
  return {
    setLegacy(value) {
      legacy = value;
    },
    setNotRepo(value) {
      notRepo = value;
    },
    capabilities: () =>
      legacy
        ? undefined
        : { readOnly: true, changeLimit: 500, diffLimit: 262144 },
    holdDiff() {
      hold = true;
      started = new Promise((resolve) => {
        markStarted = resolve;
      });
    },
    waitDiff: () => started,
    releaseDiff() {
      held?.();
      held = undefined;
    },
    async mutate() {
      await writeFile(
        join(workspace, "changes/tracked.txt"),
        "newer working content\n",
      );
    },
    async clean() {
      git("add", "-A");
      git("commit", "-m", "UI clean");
    },
    async request(method, params) {
      if (notRepo)
        throw Object.assign(new Error("Not a Git repository"), {
          code: "NOT_REPOSITORY",
        });
      if (method === "git.status") return service.status(params);
      if (method === "git.diff") {
        const result = await service.diff(params);
        if (hold) {
          hold = false;
          await new Promise((resolve) => {
            held = resolve;
            markStarted();
          });
        }
        return result;
      }
      throw new Error("Unexpected Git method");
    },
  };
}
