// Expo Web + real RemoteBridge, file and git services. Run with Node 22.18+.
// node scripts/test-mobile-workflow.mjs [expo-export-directory] [evidence-directory]
// NEXUS_WORKFLOW_CASES can restrict reruns to comma-separated scenario names.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect as playwrightExpect } from "@playwright/test";
import { installMobileUiFixture } from "./mobile-ui-fixture.mjs";
import { delta, status } from "./mobile-stream-fixture.mjs";
import {
  workflowServices,
  createWorkflowWorkspace,
} from "./mobile-workflow-fixture.mjs";

const expect = playwrightExpect.configure({ timeout: 12000 });
const { chromium } = createRequire(import.meta.url)(
  process.env.NEXUS_PLAYWRIGHT_MODULE || "playwright-core",
);
const output = path.resolve(
  process.argv[2] ||
    path.join(import.meta.dirname, "../.tmp/mobile-review-web"),
);
const evidence = path.resolve(
  process.argv[3] || path.join(output, "../workflow-evidence"),
);
await access(path.join(output, "index.html"));
await mkdir(evidence, { recursive: true });
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, "http://localhost");
    const target = path.resolve(
      output,
      "." +
        (url.pathname === "/"
          ? "/index.html"
          : decodeURIComponent(url.pathname)),
    );
    assert.ok(target.startsWith(output + path.sep));
    const bytes = await readFile(target);
    response.setHeader(
      "Content-Type",
      {
        ".js": "text/javascript",
        ".html": "text/html",
        ".json": "application/json",
        ".png": "image/png",
        ".woff2": "font/woff2",
        ".ttf": "font/ttf",
        ".css": "text/css",
      }[path.extname(target)] || "application/octet-stream",
    );
    response.end(bytes);
  } catch {
    response.writeHead(404).end();
  }
});
const services = await workflowServices();
const browser = await chromium.launch({ channel: "msedge", headless: true });
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + server.address().port;
const selected = process.env.NEXUS_WORKFLOW_CASES?.split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const report = {
  output,
  passed: false,
  environment:
    "Expo Web, mobile Edge emulation, local account and simulated model, encrypted relay, actual RemoteBridge, RemoteTaskQueue and workspace services, separate temporary phone directory and Git repository per case",
  cases: {},
};

async function expectSyntaxColors(view) {
  await expect
    .poll(() =>
      view.evaluate((node) => {
        const spans = node.querySelectorAll("span");
        return new Set([...spans].map((span) => getComputedStyle(span).color))
          .size;
      }),
    )
    .toBeGreaterThanOrEqual(3);
}

async function scenario(name, test, options = {}) {
  if (selected?.length && !selected.includes(name)) return;
  const result = (report.cases[name] = {
    passed: false,
    errors: [],
    screenshots: [],
  });
  const ws = await createWorkflowWorkspace(services, {
    legacy: name === "legacy",
    ...options,
  });
  let page, fixture;
  try {
    page = await browser.newPage({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: process.env.NEXUS_PHONE_3X==="1"?3:1,
      isMobile: true,
      hasTouch: true,
    });
    page.setDefaultTimeout(12000);
    page.on("pageerror", (err) => result.errors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") result.errors.push(msg.text());
    });
    fixture = await installMobileUiFixture(page, origin, {
      createStream: ws.createStream,
    });
    const id = (key) => page.getByTestId(key);
    const button = (name) => page.getByRole("button", { name, exact: true });
    const calls = (method) =>
      fixture.calls
        .filter((req) => req.method === method)
        .map((req) => req.params);
    const tab = (name) => page.getByRole("tab", { name, exact: true }).click();
    const peer = page.getByText("本地测试电脑", { exact: true });
    const connect = async () => {
      await peer.click();
      await button("号码一致，连接电脑").click();
      await button("打开会话：会话 A").click();
      if(name==="continuous"||name==="nested"){
        await button("‹ 会话").click();
        await id("toggle-theme").tap();
        await id("session-drawer").getByRole("button",{name:"关闭",exact:true}).tap();
        await id("session-drawer").waitFor({state:"hidden"});
      }
      await button("工作区工具").click();
    };
    const width = async (size) => {
      await page.setViewportSize({
        width: size,
        height: size === 320 ? 568 : 844,
      });
    };
    const shot = async (label) => {
      const file =
        name + "-" + label + "-" + page.viewportSize().width + ".png";
      // React Native Animated drives sheet entry via requestAnimationFrame.
      // Finish the transition before collecting visual review evidence.
      await page.waitForTimeout(400);
      await expect
        .poll(() =>
          page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        )
        .toBe(true);
      await page.screenshot({
        path: path.join(evidence, file),
        animations: "disabled",
      });
      result.screenshots.push(file);
    };
    const files = async () => {
      await tab("文件");
      await button("预览文件：analysis.ts").click();
      await expect(id("file-source")).toContainText("followup");
    };
    const changes = async () => {
      await tab("变更");
      await button("查看暂存区差异：results.ts").waitFor();
    };
    const working = async () => {
      await button("查看工作区差异：analysis.ts").click();
      await expect(id("git-diff-lines")).toContainText(
        "+export const sampleSize = 64;",
      );
    };
    const reviewRestore = async () => {
      await id("git-actions-trigger").tap();
      await id("git-pick-working-analysis.ts").tap();
      await id("git-restore").tap();
      await expect(id("git-confirm-files")).toContainText("analysis.ts");
    };
    await page.goto(origin + "/");
    await connect();
    await test({
      page,
      id,
      button,
      ws,
      calls,
      result,
      fixture,
      connect,
      width,
      shot,
      files,
      changes,
      working,
      reviewRestore,
      stream: fixture.stream,
    });
    await ws.settle();
    if (!options.live)
      assert.deepEqual(calls("turn.send"), [], "Unexpected task submission");
    assert.deepEqual(calls("turn.abort"), [], "Unexpected task interruption");
    assert.deepEqual(fixture.errors, []);
    assert.deepEqual(result.errors, []);
    result.passed = true;
    console.log(name, "PASS");
  } catch (error) {
    result.failure = String(error.stack || error).slice(0, 1600);
    if (page && !page.isClosed()) {
      result.visibleText = (
        await page
          .locator("body")
          .innerText()
          .catch(() => "")
      ).slice(-850);
      await page
        .screenshot({ path: path.join(evidence, name + "-failure.png") })
        .catch(() => {});
    }
    console.error(
      name,
      "FAIL",
      result.failure,
      result.visibleText,
      fixture?.errors,
      ws.failures,
    );
  } finally {
    result.rpc = fixture?.calls.map((call) => call.method);
    if (fixture?.stream?.turns)
      result.model = {
        starts: fixture.stream.turns.length,
        fromQueue: fixture.stream.dispatched.length,
        steering: fixture.stream.guidance.length,
      };
    result.hostErrors = ws.failures;
    result.fixtureErrors = fixture?.errors;
    fixture?.stream?.close?.();
    try {
      await page?.close();
    } finally {
      await ws.dispose();
    }
    await writeFile(
      path.join(evidence, "browser.json"),
      JSON.stringify(report, null, 2),
    );
  }
}

const documentFile = "随访 记录.md";
const chart = "分组图.png";
const promptOnlyFiles = "请查看附件。";

// Check the actual touch surface, including occlusion by the bottom sheet or
// adjacent stop and queue controls. Playwright scrolling could hide clipping.
async function touchTarget(control, result) {
  await expect(control).toBeEnabled();
  await expect(control).toBeInViewport({ ratio: 1 });
  await expect
    .poll(() =>
      control.evaluate((node) => {
        const r = node.getBoundingClientRect();
        return node.contains(
          document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
        );
      }),
    )
    .toBe(true);
  const box = await control.boundingBox();
  const name = await control.evaluate(
    (el) => el.dataset.testid || el.getAttribute("aria-label"),
  );
  if(name==="发送任务")assert.deepEqual([box.width,box.height],[36,36]);
  else assert.ok(Math.min(box.width, box.height) >= 44, JSON.stringify(box));
  (result.targets ??= []).push({
    name,
    viewport: control.page().viewportSize().width,
    ...box,
  });
  return box;
}

async function liveScenario(name, test, options = {}) {
  await scenario(
    name,
    async (ctx) => {
      const { page, id, ws, calls, button, stream, result } = ctx;
      const input = page.getByLabel("任务消息", { exact: true });
      const stop = button("停止当前任务");
      const steer = id("steer-send");
      const enqueue = id("queue-enqueue");
      const toChat = async () => {
        await button("关闭").tap({ position: { x: 40, y: 120 } });
        await expect(id("workspace-sheet")).toBeHidden();
      };
      const tools = button("工作区工具");
      await expect(id("workspace-sheet")).toBeInViewport();
      const target = (control) => touchTarget(control, result);
      async function start(text) {
        await input.fill(text);
        await button("发送任务").tap();
        await expect(stop).toBeEnabled();
        await expect(input).toHaveValue("");
        assert.ok(stream.runId);
        return stream.runId;
      }
      async function choose(files) {
        const before = calls("attachment.upload").length;
        const paths = [];
        for (const file of files) {
          const source = path.join(ws.phone, file);
          // The Markdown crosses a chunk boundary. Use a real PNG captured
          // from this local page, not a remote URL or a spoofed file extension.
          const bytes =
            file === chart
              ? await page.screenshot({
                  clip: { x: 0, y: 0, width: 96, height: 96 },
                })
              : Buffer.from(
                  "# 样本记录\n\n" + "第一组样本完成复核。\n".repeat(6800),
                );
          await writeFile(source, bytes);
          paths.push(source);
        }
        await tools.tap();
        const pick = id("attachment-pick");
        await target(pick);
        const [chooser] = await Promise.all([
          page.waitForEvent("filechooser"),
          pick.tap(),
        ]);
        await chooser.setFiles(paths);
        for (const file of files)
          await expect(id("attachment-confirm-sheet")).toContainText(file);
        assert.equal(calls("attachment.upload").length, before);
      }
      async function upload(files, label) {
        await choose(files);
        if (label) await ctx.shot(label);
        await target(id("attachment-confirm"));
        await id("attachment-confirm").tap();
        for (const [index, file] of files.entries())
          await expect(id("attachment-draft-" + index)).toContainText(file);
        await expect(id("attachment-confirm-sheet")).toBeHidden();
        for (const file of files) {
          const chunks = calls("attachment.upload").filter(
            (q) => q.name === file,
          );
          const latest = chunks.filter(
            (q) => q.uploadId === chunks.at(-1).uploadId,
          );
          assert.deepEqual(
            latest.map((q) => q.offset),
            file === chart ? [0] : [0, 192 * 1024],
          );
          assert.ok(
            latest.every(
              (q) =>
                q.workspaceId === ws.workspaceId &&
                q.sessionId === ctx.fixture.sessions[0].id,
            ),
          );
          const saved = path.join(
            ws.workspace,
            "Mobile uploads",
            latest[0].uploadId,
            file,
          );
          const source = await readFile(path.join(ws.phone, file));
          assert.ok(
            source.equals(await readFile(saved)),
            "Uploaded bytes changed",
          );
          (result.uploads ??= []).push({
            file,
            bytes: source.length,
            chunks: latest.length,
          });
        }
      }
      async function verifyDelivery(request, host, prompt, files) {
        assert.equal(request.workspaceId, ws.workspaceId);
        assert.equal(request.sessionId, ctx.fixture.sessions[0].id);
        assert.equal(request.prompt, prompt);
        assert.deepEqual(
          request.uploads.map((item) => item.name),
          files,
        );
        const references = [];
        for (const item of request.uploads) {
          const source = await readFile(path.join(ws.phone, item.name));
          assert.equal(item.size, source.length);
          assert.equal(
            item.sha256,
            createHash("sha256").update(source).digest("hex"),
          );
          assert.equal(
            item.relativePath,
            ["Mobile uploads", item.id, item.name].join("/"),
          );
          references.push("@" + JSON.stringify(item.relativePath));
        }
        assert.equal(host.prompt, prompt + "\n\n" + references.join("\n"));
        const images = request.uploads.filter((item) => item.name === chart);
        assert.equal(host.attachments?.length ?? 0, images.length);
        const inputs = await services.loadImageInputs(
          host.attachments ?? [],
          ws.workspace,
          false,
        );
        assert.equal(inputs.length, images.length);
        for (const [i, image] of images.entries()) {
          const attachment = host.attachments[i];
          assert.equal(attachment.id, image.id);
          assert.equal(attachment.type, "image");
          assert.equal(attachment.name, image.name);
          assert.equal(attachment.size, image.size);
          assert.equal(attachment.mimeType, "image/png");
          assert.equal(
            attachment.path,
            path.join(ws.workspace, image.relativePath),
          );
          assert.equal(attachment.dataUrl, undefined);
          const bytes = await readFile(path.join(ws.phone, image.name));
          assert.equal(
            inputs[i].dataUrl,
            "data:image/png;base64," + bytes.toString("base64"),
          );
        }
      }
      await test({
        ...ctx,
        input,
        steer,
        enqueue,
        stop,
        toChat,
        target,
        start,
        choose,
        upload,
        verifyDelivery,
      });
      assert.deepEqual(calls("git.mutate"), []);
      assert.deepEqual(calls("file.write"), []);
      if (!["steer-reconnect", "upload-revoked"].includes(name))
        assert.deepEqual(ws.failures, []);
    },
    { ...options, live: true },
  );
}

try {
  await scenario(
    "editor",
    async ({ ws, files, id, button, shot, calls, width }) => {
      await files();
      await expectSyntaxColors(id("file-source"));
      await shot("source");
      await id("file-edit").tap();
      const input = id("file-editor-input"),
        status = id("file-editor-status");
      await expect(input).toHaveValue(ws.staging);
      const content = ws.staging.replace("64", "79");
      await input.fill(content);
      await expect.poll(() => ws.read("analysis.ts")).toBe(content);
      await expect(status).toContainText("已保存");
      assert.equal(calls("file.write").length, 1);
      assert.equal(calls("file.write")[0].workspaceId, ws.workspaceId);
      await shot("saved");
      const desktop = content.replace("79", "82"),
        mobile = content.replace("79", "102");
      await ws.write("analysis.ts", desktop);
      await input.fill(mobile);
      await id("file-editor-copy").waitFor();
      await expect(input).toHaveValue(mobile);
      assert.equal(await ws.read("analysis.ts"), desktop);
      assert.notEqual(
        calls("file.write")[1].version,
        calls("file.write")[0].version,
      );
      await width(320);
      await shot("conflict");
      await id("file-editor-review").tap();
      await expect(id("file-editor-dialog")).toContainText("82;");
      await expect(id("file-editor-dialog")).toContainText("102;");
      await shot("compare");
      await id("file-editor-replace").tap();
      const newer = desktop.replace("82", "84");
      await ws.write("analysis.ts", newer);
      await id("file-editor-confirm-replace").tap();
      await expect.poll(() => ws.failures.length).toBe(2);
      assert.deepEqual(
        ws.failures.map((e) => e.code),
        ["CONFLICT", "CONFLICT"],
      );
      assert.equal(await ws.read("analysis.ts"), newer);
      await expect(input).toHaveValue(mobile);
      await id("file-editor-reload").tap();
      await id("file-editor-confirm-reload").tap();
      await expect(input).toHaveValue(newer);
      await expect(status).toContainText("已保存");
      const final = newer.replace("84", "91");
      await input.fill(final);
      await id("file-editor-done").tap();
      await expect(id("file-source")).toContainText("91;");
      assert.equal(await ws.read("analysis.ts"), final);
      await button("跳转目录：工作区").click();
      await button("预览文件：report.md").click();
      await expect(id("file-markdown")).toContainText("样本分析");
      await id("file-edit").tap();
      await expect(input).toHaveValue(await ws.read("report.md"));
      assert.equal(calls("file.write").length, 4);
    },
  );
  await scenario("nested",async ({page,id,changes,shot})=>{
    const showcase=process.env.NEXUS_PASEO_DEMO==="1";
    if(showcase)await page.getByRole("tab",{name:"变更",exact:true}).click();
    else await changes();
    await id("git-continuous-open").tap();
    await expect(id("git-continuous-file-0")).toContainText("Changelog");
    await id("git-continuous-jump").tap();
    const tree=id("git-file-switch"), folder=tree.getByText("packages/client/src",{exact:true});
    const leaf=tree.getByText("reconnect-delay.ts",{exact:true});
    await expect(leaf).toBeVisible();
    await expect(tree.getByText("daemon-client.ts",{exact:true})).toBeVisible();
    if(showcase){
      await expect(tree).toContainText("+66-11");
      await expect(tree).toContainText("+47-0");
    }
    await shot("tree");
    await folder.tap();
    await expect(leaf).toHaveCount(0);
    await shot("folded");
    await folder.tap();
    await leaf.tap();
    await expect(tree).toHaveCount(0);
    await expect(page.getByText("reconnect-delay.ts",{exact:true}).first()).toBeInViewport();
    await shot("selected");
    if(showcase && process.env.NEXUS_PHONE_3X==="1"){
      await (await import("./mobile-parity/phone-viewport.mjs")).emulatePhone(page);
      await id("git-continuous-jump").tap();
      await expect(tree).toBeVisible();
      await shot("tree");
      await tree.getByText("daemon-client.ts",{exact:true}).tap();
      await expect(tree).toHaveCount(0);
      await expect(id("git-continuous-header-3")).toBeInViewport();
      await page.waitForTimeout(400);
      const viewport=id("git-continuous-scroll");
      await viewport.evaluate(el=>el.scrollTop=el.scrollHeight);
      await page.waitForTimeout(500);
      await expect.poll(()=>viewport.evaluate(el=>el.scrollTop)).toBeGreaterThan(500);
      const code=id("git-continuous-file-3").getByText(/The countdown and the timer must agree/).first();
      await expect(code).toBeInViewport();
      const lines=id("git-continuous-lines-3");
      const first=await lines.getByText("7167",{exact:true}).first().boundingBox();
      const second=await lines.getByText("7168",{exact:true}).first().boundingBox();
      assert.equal(second.y-first.y,18);
      await shot("changes");
      const scrollRight=await lines.evaluate(el=>{
        for(let parent=el.parentElement;parent;parent=parent.parentElement){
          if(!["auto","scroll"].includes(getComputedStyle(parent).overflowX)||parent.scrollWidth<=parent.clientWidth)continue;
          parent.scrollLeft=120;
          return parent.scrollLeft;
        }
        return 0;
      });
      assert.ok(scrollRight>0,"Code must scroll horizontally");
      await shot("scrolled");
    }
  },{nested:true});
  await scenario(
    "continuous",
    async ({ page, id, button, changes, shot, width, calls }) => {
      await changes();
      await id("git-continuous-open").tap();
      const scroll = id("git-continuous-scroll"),
        header = id("git-continuous-header-0"),
        first = id("git-continuous-file-0");
      await expect(header).toContainText("results.ts");
      await expect(first).toContainText("observations");
      await expectSyntaxColors(id("git-continuous-lines-0"));
      await shot("opened");
      await id("git-branch-menu").tap();
      await expect(id("git-branch-info")).toContainText("查看变更列表");
      await shot("branch");
      await id("git-branch-menu").tap();
      await expect(id("git-branch-info")).toHaveCount(0);
      await id("git-continuous-options").tap();
      const wrap = id("git-continuous-wrap"), initial = await wrap.textContent();
      await wrap.tap();
      await expect(wrap).not.toHaveText(initial);
      await shot("options");
      await wrap.tap();
      await expect(wrap).toHaveText(initial);
      await id("git-continuous-options").tap();
      await expect(wrap).toHaveCount(0);
      await id("git-continuous-jump").tap();
      const sheet=id("git-file-switch");
      await expect(sheet).toBeVisible();
      await shot("tree");
      const rect=await sheet.boundingBox();
      assert.equal(rect.width,390);
      assert.ok(Math.abs(rect.height-844*.65)<2);
      await sheet.getByRole("button",{name:"完成",exact:true}).click();
      await expect(sheet).toHaveCount(0);
      const reads = () => [calls("git.status").length, calls("git.diff").length];
      const beforeReturn = reads();
      await page.getByRole("tab", { name: "会话", exact: true }).click();
      const pill = id("composer-diff-stat-pill");
      await expect(pill).toBeInViewport();
      await expect(pill).toHaveText("+33-4");
      await shot("summary");
      assert.deepEqual(reads(), beforeReturn, "returning to chat should reuse loaded counts");
      await pill.tap();
      await expect(first).toContainText("observations");
      await expect(scroll).toBeInViewport();
      await page.waitForTimeout(400);
      await page.mouse.move(193, 480);
      await page.mouse.wheel(0, 175);
      await expect
        .poll(() => scroll.evaluate((el) => el.scrollTop))
        .toBeGreaterThan(120);
      await expect
        .poll(async () =>
          Math.abs(
            (await header.boundingBox()).y - (await scroll.boundingBox()).y,
          ),
        )
        .toBeLessThan(2);
      await shot("sticky");
      await id("git-continuous-collapse-0").tap();
      await expect(first).toHaveCount(0);
      await expect(id("git-continuous-header-1")).toContainText("analysis.ts");
      await expect(id("git-continuous-file-1")).toContainText(
        "export const sampleSize = 64;",
      );
      await shot("folded");
      await id("git-continuous-collapse-0").tap();
      await expect(first).toContainText("observations");
      await width(320);
      await id("git-continuous-jump").tap();
      await shot("file-tree");
      await button("切换到工作区：analysis.ts").click();
      const target = id("git-continuous-header-1");
      await expect(target).toBeInViewport();
      await expect(id("git-continuous-file-1")).toContainText(
        "export const sampleSize = 64;",
      );
      await shot("jump");
      await id("git-continuous-single-1").tap();
      await expect(id("git-diff-lines")).toContainText(
        "+export const sampleSize = 64;",
      );
      await expect(scroll).toHaveCount(0);
      await shot("single");
      await button("返回变更列表").click();
      await id("git-change-list").waitFor();
      await expect(button("查看暂存区差异：results.ts")).toBeEnabled();
      assert.ok(calls("git.diff").some((p) => p.path === "results.ts"));
      assert.ok(calls("git.diff").some((p) => p.path === "analysis.ts"));
      assert.deepEqual(calls("git.mutate"), []);
    },
  );

  await scenario(
    "review",
    async ({
      page,
      id,
      button,
      changes,
      working,
      connect,
      shot,
      calls,
      width,
    }) => {
      await changes();
      await working();
      const draft = "复核第二行样本量并说明随访结果。";
      await button("选择差异行").click();
      await id("git-line--2").tap();
      await button("写评论").click();
      const review = id("git-review");
      const input = review.getByLabel("本地评论草稿", { exact: true });
      await input.fill(draft);
      await expect(review).toContainText("已加密保存到此浏览器");
      await shot("stored");
      await page.reload();
      await connect();
      await changes();
      await working();
      await button("编辑评论").click();
      await expect(input).toHaveValue(draft);
      await width(320);
      await shot("reopened");
      await review
        .getByRole("button", { name: "加入对话草稿", exact: true })
        .click();
      await expect(review).toHaveCount(0);
      await expect(page.getByLabel("任务消息", { exact: true })).toHaveValue(
        /复核第二行样本量并说明随访结果/,
      );
      assert.deepEqual(calls("git.mutate"), []);
    },
  );

  await scenario(
    "git",
    async ({ changes, id, button, reviewRestore, ws, shot, width, calls }) => {
      const head = () => ws.git("rev-parse", "HEAD").trim(),
        before = head();
      await changes();
      for (const [action, area, label] of [
        ["stage", "working", "暂存区"],
        ["unstage", "staged", "工作区"],
      ]) {
        await id("git-actions-trigger").tap();
        await id("git-pick-" + area + "-analysis.ts").tap();
        await id("git-" + action).tap();
        await expect(id("git-confirm-files")).toContainText("analysis.ts");
        await id("git-confirm").tap();
        await expect(id("git-actions")).toHaveCount(0);
        await button("查看" + label + "差异：analysis.ts").waitFor();
        assert.equal(
          ws.git("show", ":analysis.ts"),
          action === "stage" ? ws.staging : ws.baseline,
        );
        assert.equal(await ws.read("analysis.ts"), ws.staging);
      }
      await reviewRestore();
      await shot("restore");
      await id("git-cancel").tap();
      await id("git-restore").waitFor();
      assert.equal(calls("git.mutate").length, 2);
      assert.equal(await ws.read("analysis.ts"), ws.staging);
      await id("git-restore").tap();
      await id("git-confirm").tap();
      await expect(id("git-actions")).toHaveCount(0);
      await expect(button("查看工作区差异：analysis.ts")).toHaveCount(0);
      assert.equal(await ws.read("analysis.ts"), ws.baseline);
      await width(320);
      await id("git-actions-trigger").tap();
      await id("git-commit").tap();
      const files = id("git-confirm-files");
      await expect(files).toContainText("results.ts");
      await expect(files).not.toContainText("notes.md");
      const message = "更新样本研究结果";
      await id("git-message").fill(message);
      await shot("commit");
      assert.equal(head(), before);
      await id("git-confirm").tap();
      await expect(id("git-actions")).toHaveCount(0);
      await expect(button("查看暂存区差异：results.ts")).toHaveCount(0);
      assert.notEqual(head(), before);
      assert.equal(ws.git("log", "-1", "--pretty=%s").trim(), message);
      assert.equal(
        ws.git("show", "--pretty=", "--name-only", "HEAD").trim(),
        "results.ts",
      );
      assert.equal(ws.git("status", "--porcelain").trim(), "?? notes.md");
      const requests = calls("git.mutate");
      assert.deepEqual(
        requests.map((r) => r.action),
        ["stage", "unstage", "restore", "commit"],
      );
      assert.ok(
        requests.every(
          (r) => r.workspaceId === ws.workspaceId && r.operationId,
        ),
      );
      assert.equal(new Set(requests.map((r) => r.operationId)).size, 4);
    },
  );

  await scenario(
    "revoke",
    async ({ changes, reviewRestore, id, ws, shot, calls }) => {
      const before = ws.git("rev-parse", "HEAD");
      await changes();
      await reviewRestore();
      ws.revoke();
      await id("git-confirm").tap();
      await id("git-operation-error").waitFor();
      await shot("blocked");
      assert.equal(calls("git.mutate").length, 1);
      assert.deepEqual(ws.failures, [
        { method: "git.mutate", code: "FORBIDDEN" },
      ]);
      assert.equal(ws.git("rev-parse", "HEAD"), before);
      assert.equal(await ws.read("analysis.ts"), ws.staging);
    },
  );

  await scenario(
    "stale",
    async ({ changes, reviewRestore, id, ws, shot, calls, width }) => {
      await changes();
      await reviewRestore();
      const changed = ws.staging.replace("64", "128");
      await ws.write("analysis.ts", changed);
      await id("git-confirm").tap();
      await expect(id("git-operation-error")).toContainText("请刷新后重新核对");
      await width(320);
      await shot("changed");
      await id("git-refresh").tap();
      await expect(id("git-actions")).toHaveCount(0);
      await expect(id("git-actions-trigger")).toBeEnabled();
      assert.deepEqual(ws.failures, [
        { method: "git.mutate", code: "CONFLICT" },
      ]);
      assert.equal(calls("git.mutate").length, 1);
      assert.equal(await ws.read("analysis.ts"), changed);
    },
  );

  await scenario("denied", async ({ files, id, ws, shot, calls }) => {
    await files();
    await id("file-edit").tap();
    const mobile = ws.staging.replace("64", "103");
    ws.revoke();
    await id("file-editor-input").fill(mobile);
    await expect(id("file-editor-status")).toContainText("尚未获得写入权限");
    await expect(id("file-editor-input")).toHaveValue(mobile);
    await shot("draft");
    assert.equal(calls("file.write").length, 1);
    assert.deepEqual(ws.failures, [
      { method: "file.write", code: "FORBIDDEN" },
    ]);
    assert.equal(await ws.read("analysis.ts"), ws.staging);
  });

  await scenario(
    "legacy",
    async ({ id, files, changes, working, calls, shot, width }) => {
      await files();
      await expect(id("file-edit")).toHaveCount(0);
      await shot("read-only-file");
      await changes();
      await expect(id("git-actions-trigger")).toHaveCount(0);
      await width(320);
      await working();
      await expect(id("git-actions-trigger")).toHaveCount(0);
      await shot("read-only-git");
      assert.deepEqual(calls("file.write"), []);
      assert.deepEqual(calls("git.mutate"), []);
      assert.deepEqual(calls("workspace.catalog"), []);
    },
  );

  await scenario(
    "references",
    async ({
      page,
      files,
      id,
      button,
      stream,
      ws,
      calls,
      shot,
      width,
      result,
    }) => {
      const input = page.getByLabel("任务消息", { exact: true });
      const ref = (path) => "@" + JSON.stringify(path);
      const text = "对比随访记录。";
      const first = "核对样本量。";
      const ts = "analysis.ts";
      const note = "随访 记录.md";
      const filesTab = page.getByRole("tab", { name: "文件", exact: true });
      await filesTab.click();
      await button("预览文件：raw.bin").click();
      await page.getByText("暂不支持此文件预览", { exact: true }).waitFor();
      await expect(id("file-reference")).toHaveCount(0);
      await expect(id("file-edit")).toHaveCount(0);
      await button("跳转目录：工作区").click();
      await button("预览文件：analysis.ts").waitFor();
      await page.getByRole("tab", { name: "会话", exact: true }).click();
      await input.fill(first);
      await button("工作区工具").click();
      await files();
      await id("file-reference").waitFor();
      await shot("source");
      await id("file-reference").tap();
      const prompt = first + "\n\n" + ref(ts);
      await expect(input).toHaveValue(prompt);
      assert.deepEqual(calls("turn.send"), []);
      await shot("draft");
      await button("发送任务").tap();
      await expect(button("停止当前任务")).toBeEnabled();
      await expect(input).toHaveValue("");
      assert.deepEqual(
        calls("turn.send").map((p) => p.prompt),
        [prompt],
      );
      await width(320);
      await input.fill(text);
      await button("工作区工具").click();
      await filesTab.click();
      await id("file-reference").waitFor();
      await button("跳转目录：工作区").click();
      await button("预览文件：" + note).click();
      await expect(id("file-markdown")).toContainText("随访记录");
      await shot("markdown");
      await id("file-reference").tap();
      const partial = text + "\n\n" + ref(note);
      await expect(input).toHaveValue(partial);
      await button("工作区工具").click();
      await filesTab.click();
      await id("file-reference").waitFor();
      await button("跳转目录：工作区").click();
      await files();
      await id("file-reference").tap();
      const queued = partial + "\n\n" + ref(ts);
      await expect(input).toHaveValue(queued);
      assert.deepEqual(calls("queue.update"), []);
      await shot("queued-draft");
      await button("展开编辑").tap();
      await expect(button("收起编辑")).toBeInViewport();
      await expect(input).toHaveValue(queued);
      await shot("expanded");
      // The value can survive a flex regression while the actual editor
      // collapses to one row and leaves the rest of the screen empty.
      const expanded = await input.evaluate((node) => ({
        visible: node.clientHeight,
        content: node.scrollHeight,
        viewport: innerHeight,
      }));
      result.expanded = expanded;
      assert.ok(
        expanded.visible >= expanded.viewport / 2 &&
          expanded.visible >= expanded.content - 1,
        "Expanded editor clipped a short draft: " + JSON.stringify(expanded),
      );
      await button("收起编辑").tap();
      await id("queue-enqueue").tap();
      await expect(input).toHaveValue("");
      const commands = calls("queue.update");
      assert.equal(commands.length, 1);
      assert.equal(commands[0].workspaceId, ws.workspaceId);
      assert.equal(commands[0].action, "enqueue");
      assert.equal(commands[0].prompt, queued);
      assert.deepEqual(
        (await stream.state()).items.map((item) => item.prompt),
        [queued],
      );
      assert.deepEqual(stream.dispatched, []);
      await stream.publish(status("completed"));
      await expect
        .poll(() => stream.dispatched.map((item) => item.prompt))
        .toEqual([queued]);
      assert.equal(calls("turn.send").length, 1);
      assert.deepEqual(calls("file.write"), []);
      assert.deepEqual(calls("git.mutate"), []);
    },
    { live: true },
  );

  await liveScenario(
    "uploads",
    async ({
      toChat,
      id,
      button,
      input,
      upload,
      choose,
      verifyDelivery,
      calls,
      stream,
      target,
      start,
      shot,
      width,
      stop,
      enqueue,
    }) => {
      await toChat();
      await choose([chart]);
      await id("attachment-cancel").tap();
      await expect(id("attachment-confirm-sheet")).toBeHidden();
      assert.deepEqual(calls("attachment.upload"), []);
      await upload([documentFile, chart], "confirm");
      await shot("selected");
      await target(id("attachment-remove-0"));
      await id("attachment-remove-0").tap();
      await expect(id("attachment-draft-0")).toContainText(chart);
      await expect(id("attachment-draft-1")).toHaveCount(0);
      await expect(input).toHaveValue("");
      await shot("image-only");
      await target(button("发送任务"));
      await button("发送任务").tap();
      await expect(stop).toBeEnabled();
      await expect(id("attachment-draft-0")).toHaveCount(0);
      await verifyDelivery(
        calls("turn.send")[0],
        stream.turns[0],
        promptOnlyFiles,
        [chart],
      );
      const sent = id("conversation-message-" + stream.messages.at(-2).id);
      await expect(sent).toContainText(promptOnlyFiles);
      await expect(sent).toContainText(chart);
      await expect(sent).not.toContainText(documentFile);
      await expect(sent).not.toContainText("Mobile uploads/");
      await sent.getByRole("button").tap();
      await expect(sent).toContainText(
        calls("turn.send")[0].uploads[0].relativePath,
      );
      await sent.getByRole("button").tap();
      await expect(sent).not.toContainText("Mobile uploads/");
      await shot("sent");
      await stream.publish(delta("已读图。"), status("completed"));
      await expect(stop).toHaveCount(0);
      await width(320);
      const prompt = "整理随访记录。";
      await input.fill(prompt);
      await upload([documentFile], "document");
      await expect(input).toHaveValue(prompt);
      const runId = await start(prompt);
      await verifyDelivery(calls("turn.send")[1], stream.turns[1], prompt, [
        documentFile,
      ]);
      await expect(id("attachment-draft-0")).toHaveCount(0);
      const next = "下一步对照图表复核。";
      await input.fill(next);
      await upload([chart]);
      await shot("queue-draft");
      await target(enqueue);
      await enqueue.tap();
      await expect(input).toHaveValue("");
      await expect(id("attachment-draft-0")).toHaveCount(0);
      assert.equal(calls("queue.update").length, 1);
      const [queued] = calls("queue.update");
      assert.equal(queued.action, "enqueue");
      assert.equal(queued.expectedRunId, runId);
      assert.deepEqual((await stream.state()).items[0].uploads, queued.uploads);
      await id("queue-trigger").tap();
      await expect(id("queue-sheet")).toContainText(chart);
      await shot("queue");
      assert.equal(stream.runId, runId);
      assert.deepEqual(stream.dispatched, []);
      await stream.publish(status("completed"));
      await expect.poll(() => stream.dispatched.length).toBe(1);
      await verifyDelivery(queued, stream.dispatched[0], next, [chart]);
      assert.equal(stream.dispatched[0].remoteCommandId, queued.operationId);
      assert.equal(calls("turn.send").length, 2);
      assert.deepEqual(calls("turn.steer"), []);
      await expect.poll(async () => (await stream.state()).items).toEqual([]);
    },
  );

  await liveScenario(
    "upload-picker",
    async ({
      page,
      button,
      id,
      ws,
      input,
      width,
      toChat,
      upload,
      shot,
      calls,
      target,
    }) => {
      const original = await ws.read(documentFile);
      await expect(id("attachment-pick")).toContainText("上传附件");
      await shot("menu");
      await toChat();
      await width(320);
      await button("工作区工具").tap();
      await expect(id("attachment-pick")).toBeInViewport({ ratio: 1 });
      await shot("menu");
      await toChat();
      const draft = "只保留随访记录。";
      await input.fill(draft);
      await upload([documentFile, chart]);
      const second = id("attachment-remove-1");
      const first = await id("attachment-draft-0").boundingBox();
      await page.mouse.move(
        first.x + first.width / 2,
        first.y + first.height / 2,
      );
      await page.mouse.wheel(260, 0);
      await target(second);
      await shot("scrolled");
      await second.tap();
      await expect(id("attachment-draft-1")).toHaveCount(0);
      await expect(id("attachment-draft-0")).toContainText(documentFile);
      await expect(input).toHaveValue(draft);
      await shot("removed");
      assert.equal(
        await ws.read(documentFile),
        original,
        "Same-name workspace file changed",
      );
      assert.deepEqual(calls("attachment.cancel"), []);
      assert.deepEqual(calls("turn.send"), []);
      assert.deepEqual(calls("turn.steer"), []);
      assert.deepEqual(calls("queue.update"), []);
    },
  );

  for (const viewport of [320, 390])
    await liveScenario(
      viewport === 320 ? "upload-cancel" : "upload-cancel-wide",
      async ({
        ws,
        stream,
        calls,
        shot,
        input,
        toChat,
        id,
        choose,
        result,
        width,
      }) => {
        await toChat();
        await width(viewport);
        const draft = "取消上传后继续编辑。";
        await input.fill(draft);
        await choose([documentFile]);
        // Let the real desktop reserve a buffer and copy chunk one. Hold only
        // its response, so cancellation must free the allocation independently.
        const gate = Promise.withResolvers();
        const upload = stream.rpc["attachment.upload"];
        let received;
        stream.rpc["attachment.upload"] = async (params) => {
          const receipt = await upload(params);
          received = receipt.received;
          await gate.promise;
          return receipt;
        };
        try {
          await id("attachment-confirm").tap();
          await expect.poll(() => received).toBe(192 * 1024);
          const [{ uploadId, workspaceId, sessionId, size }] =
            calls("attachment.upload");
          result.bufferedBefore = ws.bufferedBytes(uploadId);
          assert.equal(result.bufferedBefore, size);
          await expect(id("attachment-progress")).toBeVisible();
          await shot("in-flight");
          await id("attachment-cancel").tap();
          await expect
            .poll(() => calls("attachment.cancel"))
            .toEqual([{ workspaceId, sessionId, uploadId }]);
          await expect.poll(() => ws.bufferedBytes(uploadId)).toBe(0);
          result.bufferedAfter = ws.bufferedBytes(uploadId);
        } finally {
          gate.resolve();
        }
        await expect(id("attachment-confirm-sheet")).toBeHidden();
        await expect(input).toHaveValue(draft);
        await shot("cancelled");
        await expect(id("attachment-draft-0")).toHaveCount(0);
        await assert.rejects(
          access(path.join(ws.workspace, "Mobile uploads")),
          {
            code: "ENOENT",
          },
        );
        assert.equal(calls("attachment.upload").length, 1);
        assert.deepEqual(calls("turn.send"), []);
        assert.deepEqual(calls("turn.steer"), []);
        assert.deepEqual(calls("queue.update"), []);
      },
    );

  await liveScenario(
    "steer",
    async ({
      toChat,
      id,
      input,
      upload,
      verifyDelivery,
      calls,
      stream,
      target,
      start,
      shot,
      width,
      stop,
      steer,
      enqueue,
      ws,
      result,
    }) => {
      await toChat();
      const runId = await start("整理研究数据。");
      const assistant = stream.assistant.id;
      const reply = id("conversation-message-" + assistant);
      await stream.publish(delta("已核对样本。"));
      await expect(reply).toContainText("已核对样本。");
      const first = "先看对照组。";
      const second = "再核对图表。";
      for (const [index, prompt] of [first, second].entries()) {
        await input.fill(prompt);
        if (index) {
          await width(320);
          await upload([chart]);
        }
        await shot("draft");
        const field = await input.evaluate((node) => {
          const style = getComputedStyle(node);
          const width =
            node.clientWidth -
            parseFloat(style.paddingLeft) -
            parseFloat(style.paddingRight);
          return { width, bottom: node.getBoundingClientRect().bottom };
        });
        const viewport = input.page().viewportSize().width;
        (result.inputWidths ??= {})[viewport] = field.width;
        assert.ok(
          field.width >= 220,
          "Usable draft width is " + field.width + " at " + viewport,
        );
        const boxes = await Promise.all([steer, enqueue, stop].map(target));
        assert.ok(
          boxes.every((box) => box.y >= field.bottom),
          "Input and actions must use separate rows",
        );
        for (const [i, a] of boxes.entries())
          for (const b of boxes.slice(i + 1))
            assert.ok(
              a.x + a.width <= b.x ||
                b.x + b.width <= a.x ||
                a.y + a.height <= b.y ||
                b.y + b.height <= a.y,
              "Steer, queue and stop must have separate touch targets",
            );
        await steer.tap();
        await expect(input).toHaveValue("");
        await expect(id("attachment-draft-0")).toHaveCount(0);
        assert.equal(calls("turn.steer").length, index + 1);
        const command = calls("turn.steer")[index];
        assert.equal(command.sessionId, calls("turn.send")[0].sessionId);
        assert.equal(command.workspaceId, ws.workspaceId);
        assert.equal(command.expectedRunId, runId);
        assert.equal(command.prompt, prompt);
        assert.ok(command.commandId);
        const admitted = stream.guidance[index];
        assert.equal(admitted.commandId, command.commandId);
        assert.equal(admitted.expectedRunId, runId);
        if (index) await verifyDelivery(command, admitted, prompt, [chart]);
        else assert.equal(admitted.prompt, prompt);
        const bubble = id("conversation-message-steer_" + command.commandId);
        await expect(bubble).toContainText(prompt);
        await expect(bubble).toContainText("已补充到当前任务");
        if (index) await expect(bubble).toContainText(chart);
        await expect(bubble).toHaveCount(1);
        assert.equal(stream.runId, runId);
        assert.equal(stream.assistant.id, assistant);
        await expect(stop).toBeEnabled();
        await stream.publish(delta(index ? "图表一致。" : "已复核对照组。"));
        await expect(reply).toContainText(
          index ? "图表一致。" : "已复核对照组。",
        );
        await shot("delivered");
      }
      await expect(reply).toContainText("已核对样本。已复核对照组。图表一致。");
      assert.equal(
        new Set(calls("turn.steer").map((c) => c.commandId)).size,
        2,
      );
      assert.equal(stream.turns.length, 1);
      assert.equal(calls("turn.send").length, 1);
      assert.deepEqual(calls("queue.update"), []);
      result.sameRunAndReply = true;
      await stream.publish(status("completed"));
      await expect(stop).toHaveCount(0);
      await input.fill("新一轮草稿");
      await expect(steer).toHaveCount(0);
    },
  );

  await liveScenario(
    "steer-reconnect",
    async ({
      page,
      toChat,
      input,
      start,
      stream,
      steer,
      ws,
      calls,
      fixture,
      result,
      shot,
    }) => {
      await toChat();
      const first = await start("核对原始记录。");
      const draft = "复核缺失值。";
      await input.fill(draft);
      await expect(steer).toBeEnabled();
      // The desktop switched runs just before the tap. Its terminal event and
      // new run are both missing from the phone's subscription.
      const next = stream.begin("电脑启动的后续任务");
      stream.miss(status("completed"), next, status("thinking"));
      await steer.tap();
      await expect
        .poll(() => ws.failures)
        .toEqual([{ method: "turn.steer", code: "STALE_RUN" }]);
      assert.equal(calls("turn.steer")[0].expectedRunId, first);
      assert.deepEqual(stream.guidance, []);
      await expect(input).toHaveValue(draft);
      await page
        .getByText("当前任务未接收引导，草稿已保留。", { exact: true })
        .waitFor();
      await shot("stale");
      await page.context().setOffline(true);
      await page
        .getByText(/连接中断/)
        .first()
        .waitFor();
      const locked = async () => {
        if (await steer.isVisible()) await expect(steer).toBeDisabled();
        assert.equal(calls("turn.steer").length, 1);
        await expect(input).toHaveValue(draft);
      };
      await locked();
      stream.miss(delta("已恢复后续任务。"));
      const snapshots = calls("session.subscribe").length;
      const gate = stream.holdNextSnapshot();
      try {
        await page.context().setOffline(false);
        await expect
          .poll(() => calls("session.subscribe").length)
          .toBeGreaterThan(snapshots);
        await page.getByText("正在同步会话…", { exact: true }).waitFor();
        await locked();
        await shot("synchronizing");
      } finally {
        gate.resolve();
      }
      await page.getByText("已恢复后续任务。", { exact: true }).waitFor();
      await expect(steer).toBeEnabled();
      await expect(input).toHaveValue(draft);
      assert.equal(calls("turn.steer").length, 1, "Never replay a stale steer");
      await steer.tap();
      await expect(input).toHaveValue("");
      assert.equal(calls("turn.steer").length, 2);
      assert.equal(calls("turn.steer")[1].expectedRunId, next.runId);
      assert.notEqual(
        calls("turn.steer")[1].commandId,
        calls("turn.steer")[0].commandId,
      );
      assert.equal(stream.guidance.length, 1);
      assert.equal(stream.runId, next.runId);
      assert.equal(calls("turn.send").length, 1);
      assert.deepEqual(calls("queue.update"), []);
      result.connections = fixture.connections;
      assert.ok(result.connections >= 2);
      await shot("resumed");
    },
  );

  await liveScenario(
    "upload-revoked",
    async ({ toChat, input, choose, ws, id, shot, calls }) => {
      await toChat();
      const draft = "保留这一段草稿。";
      await input.fill(draft);
      await choose([documentFile]);
      ws.revoke();
      await id("attachment-confirm").tap();
      await expect(id("attachment-error")).toContainText("没有上传权限");
      await shot("blocked");
      assert.deepEqual(ws.failures, [
        { method: "attachment.upload", code: "FORBIDDEN" },
      ]);
      assert.equal(calls("attachment.upload").length, 1);
      await assert.rejects(access(path.join(ws.workspace, "Mobile uploads")), {
        code: "ENOENT",
      });
      await id("attachment-cancel").tap();
      await expect(input).toHaveValue(draft);
      await expect(id("attachment-draft-0")).toHaveCount(0);
      assert.deepEqual(calls("turn.send"), []);
      assert.deepEqual(calls("turn.steer"), []);
      assert.deepEqual(calls("queue.update"), []);
    },
  );

  for (const previous of [true, false])
    await liveScenario(
      previous ? "previous" : "read-only",
      async ({
        toChat,
        id,
        input,
        start,
        steer,
        enqueue,
        calls,
        shot,
        width,
      }) => {
        await expect(id("attachment-pick")).toHaveCount(0);
        await shot("tools");
        await toChat();
        await width(320);
        await start("整理研究数据。");
        await input.fill("核对组间差异。");
        await expect(enqueue).toBeEnabled();
        if (previous) await expect(steer).toHaveCount(0);
        else await expect(steer).toBeEnabled();
        await shot("running");
        assert.deepEqual(calls("attachment.upload"), []);
        assert.deepEqual(calls("turn.steer"), []);
      },
      { previous, readOnly: !previous },
    );

  if (selected?.length)
    assert.deepEqual(
      Object.keys(report.cases).sort(),
      [...new Set(selected)].sort(),
      "Unknown scenario",
    );
  report.passed =
    Object.values(report.cases).length > 0 &&
    Object.values(report.cases).every((row) => row.passed);
  if (!report.passed) process.exitCode = 1;
} finally {
  await browser.close();
  server.close();
  await writeFile(
    path.join(evidence, "browser.json"),
    JSON.stringify(report, null, 2),
  );
}
