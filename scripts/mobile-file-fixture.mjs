// Real read-only file service; only the account/transport are simulated.
import { build } from "esbuild";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { createMobileGitFixture } from "./mobile-git-fixture.mjs";

export async function createMobileFileFixture(page) {
  const root = resolve(import.meta.dirname, "..");
  const output = join(root, ".tmp/mobile-file-service-fixture.mjs");
  await build({
    entryPoints: [join(root, "src/main/remote/WorkspaceFileService.ts")],
    outfile: output,
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
  });
  const { WorkspaceFileService } = await import(pathToFileURL(output).href);
  const service = new WorkspaceFileService();
  const workspace = await mkdtemp(join(tmpdir(), "nexus-files-ui-"));
  for (const dir of ["src", "docs", "assets", "empty", "many"])
    await mkdir(join(workspace, dir));
  await Promise.all([
    writeFile(
      join(workspace, "README.md"),
      "# 手机文件浏览\n\n这是电脑工作区中的真实 Markdown 文件。\n\n[查看源代码](src/index.ts)\n\n[查看文档](docs/)\n\n![外部图片不自动加载](https://example.invalid/tracker.png)\n\n[外部链接](https://example.invalid/)",
    ),
    writeFile(
      join(workspace, "docs", "README.md"),
      "# 项目文档\n\n[返回入口](../README.md)",
    ),
    writeFile(
      join(workspace, "src", "index.ts"),
      '// 中文与制表符\nexport const message = "真实文件预览";\n\tconsole.log(message);',
    ),
    writeFile(join(workspace, "slow.txt"), "不应覆盖新选择的迟到内容"),
    writeFile(join(workspace, ".hidden.txt"), "隐藏的工作区文件"),
    writeFile(join(workspace, "binary.bin"), Buffer.from([0, 255, 0, 12])),
    writeFile(join(workspace, "large.log"), "x".repeat(256 * 1024 + 1)),
    writeFile(
      join(workspace, "assets", "pixel.png"),
      await page.screenshot({ clip: { x: 0, y: 0, width: 24, height: 24 } }),
    ),
    ...Array.from({ length: 205 }, (_, i) =>
      writeFile(
        join(workspace, "many", `item-${String(i).padStart(3, "0")}.txt`),
        `item ${i}`,
      ),
    ),
  ]);
  const gitFixture = await createMobileGitFixture(workspace);
  let held,
    slowUsed = false,
    legacy = false;
  let markSlowStarted;
  const slowStarted = new Promise((resolve) => {
    markSlowStarted = resolve;
  });
  return {
    git: gitFixture,
    workspace,
    waitSlow: () => slowStarted,
    setLegacy(value) {
      legacy = value;
    },
    releaseSlow() {
      held?.();
      held = undefined;
    },
    async request(method, params) {
      if (method === "capabilities.get") {
        if (legacy)
          throw Object.assign(new Error("Unknown method capabilities.get"), {
            code: "INVALID_REQUEST",
          });
        return {
          files: {
            readOnly: true,
            textLimit: 262144,
            imageLimit: 524288,
            pageSize: 200,
          },
          git: gitFixture.capabilities(),
        };
      }
      if (params.workspace !== workspace)
        throw new Error("Fixture workspace not allowed");
      if (method === "file.list") return service.list(params);
      if (method.startsWith("git.")) return gitFixture.request(method, params);
      if (method === "file.read") {
        const file = await service.read(params);
        if (params.path === "slow.txt" && !slowUsed) {
          slowUsed = true;
          await new Promise((resolve) => {
            held = resolve;
            markSlowStarted();
          });
        }
        return file;
      }
      throw new Error("Unexpected file RPC " + method);
    },
    async dispose() {
      held?.();
      gitFixture.releaseDiff();
      if (
        !resolve(workspace).startsWith(resolve(tmpdir()) + sep) ||
        !workspace.split(sep).at(-1).startsWith("nexus-files-ui-")
      )
        throw new Error("Unsafe fixture cleanup");
      await rm(workspace, { recursive: true, force: true });
    },
  };
}
