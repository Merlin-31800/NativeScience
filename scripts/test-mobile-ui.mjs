// Build first: cd apps/mobile && npx expo export --platform web --output-dir ../../.tmp/mobile-review-web
// NEXUS_PLAYWRIGHT_MODULE may point to the bundled runtime's playwright entry.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { installMobileUiFixture } from "./mobile-ui-fixture.mjs";
import { checkMobileFilesUi } from "./check-mobile-files-ui.mjs";
import { checkMobileGitUi } from "./check-mobile-git-ui.mjs";
const require = createRequire(import.meta.url);
const { chromium } = require(
  process.env.NEXUS_PLAYWRIGHT_MODULE || "playwright-core",
);
const root = path.resolve(import.meta.dirname, "..");
const output = path.resolve(
  process.env.NEXUS_MOBILE_WEB || path.join(root, ".tmp/mobile-review-web"),
);
const evidenceName =
  process.env.NEXUS_MOBILE_EVIDENCE_NAME || "evidence-2026-10-21";
assert.match(evidenceName, /^[a-zA-Z0-9-]+$/);
const evidence =
  process.env.NEXUS_MOBILE_EVIDENCE ||
  path.join(root, "docs/mobile", evidenceName);
await mkdir(evidence, { recursive: true });
const server = createServer(async (request, response) => {
  try {
    const pathname = decodeURIComponent(
      new URL(request.url, "http://localhost").pathname,
    );
    const target = path.resolve(
      output,
      "." +
        (pathname === "/preview" || pathname === "/"
          ? "/index.html"
          : pathname),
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
      }[path.extname(target)] || "application/octet-stream",
    );
    response.end(bytes);
  } catch {
    response.writeHead(404);
    response.end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const browser = await chromium.launch({ channel: "msedge", headless: true });
const report = {
  passed: false,
  environment:
    "Local Chromium: production preview and App; intercepted account HTTP and locally encrypted RPC peer, not public service/real Host",
  checks: {},
  consoleErrors: [],
};
let activePage;
let fixture;
try {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 1,
    isMobile: true,
    hasTouch: true,
  });
  activePage = page;
  page.on("pageerror", (error) => report.consoleErrors.push(error.message));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const shot = async (file) => {
    // RN Animated uses requestAnimationFrame rather than CSS transitions.
    await page.waitForTimeout(360);
    await page.screenshot({ path: path.join(evidence, file + ".png") });
  };
  const glass = async (name, blur, saturation) => {
    const scope = name === "button" ? page.getByTestId("mobile-header") : page;
    const element = scope.getByTestId("glass-" + name).first();
    const style = await element.evaluate((el) => {
      const css = getComputedStyle(el);
      return {
        filter: css.backdropFilter,
        shadow: css.boxShadow,
        edge: css.backgroundImage,
        background: css.backgroundColor,
      };
    });
    assert.equal(
      style.filter,
      "blur(" + blur + "px) saturate(" + saturation + ")",
    );
    assert.match(style.shadow, /inset/);
    assert.match(style.edge, /linear-gradient/);
    assert.match(style.background, /rgba/);
    report.glass ??= {};
    report.glass[name] = style;
  };
  await page.goto(origin + "/preview");
  await page.getByLabel("任务消息", { exact: true }).waitFor();
  const history = page.getByTestId("conversation-history");
  await history.evaluate((element) => {
    element.scrollTop = 0;
  });
  await page.screenshot({ path: path.join(evidence, "chat-390.png") });
  for (const [width, height] of [
    [320, 568],
    [390, 430],
    [844, 390],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(150);
    const metrics = await page.evaluate(() => ({
      width: innerWidth,
      scroll: document.documentElement.scrollWidth,
    }));
    assert.ok(
      metrics.scroll <= metrics.width,
      `Horizontal overflow at ${width}×${height}: ${JSON.stringify(metrics)}`,
    );
    const box = await page
      .getByTestId("mobile-composer")
      .getByRole("button")
      .last()
      .boundingBox();
    assert.ok(
      box && box.y >= 0 && box.y + box.height <= height + 1,
      `Send button outside visible viewport ${width}×${height}: ${JSON.stringify(box)}`,
    );
    assert.ok(box.height >= 44 && box.width >= 44);
    report.checks[`viewport-${width}x${height}`] = true;
  }
  // Real scroll events must detach follow and expose an explicit return control.
  await history.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await page.waitForTimeout(150);
  await history.evaluate((element) => {
    element.scrollTop = 0;
  });
  await page
    .getByRole("button", { name: "回到最新消息", exact: true })
    .waitFor();
  await page.getByRole("button", { name: "回到最新消息", exact: true }).click();
  await page.waitForFunction(() => {
    const e = document.querySelector('[data-testid="conversation-history"]');
    return e.scrollHeight - e.clientHeight - e.scrollTop < 80;
  });
  report.checks.scrollDetachAndReturn = true;
  await page.getByRole("button", { name: /选择模型：/ }).click();
  await page.getByLabel("搜索模型", { exact: true }).fill("没有这个模型");
  await page
    .getByText("没有找到匹配的模型，试试其他名称或供应商。", { exact: true })
    .waitFor();
  await page.getByRole("button", { name: "清除模型搜索", exact: true }).click();
  await page.getByLabel("搜索模型", { exact: true }).fill("示例供应商 A");
  await page
    .getByRole("button", {
      name: "示例供应商 B · 代码模型（示例）",
      exact: true,
    })
    .waitFor({ state: "hidden" });
  report.checks.modelSearchAndEmptyState = true;
  await page.setViewportSize({ width: 390, height: 430 });
  await shot("model-search-keyboard-viewport");
  await page
    .getByRole("button", {
      name: "示例供应商 A · 深度思考（示例）",
      exact: true,
    })
    .click();
  await page.setViewportSize({ width: 390, height: 844 });
  report.checks.modelPickerShortViewport = true;
  await page
    .getByRole("button", { name: "选择模型：深度思考（示例）", exact: true })
    .waitFor();
  report.checks.modelSheet = true;
  await page.getByLabel("任务消息", { exact: true }).fill("手机布局回归测试");
  await page.getByRole("button", { name: "预览发送", exact: true }).click();
  await page.getByText("手机布局回归测试", { exact: true }).waitFor();
  await page
    .getByText("这条消息仅用于展示排版，没有发送到电脑。", { exact: false })
    .waitFor();
  report.checks.previewClearlySimulated = true;
  await page.getByRole("button", { name: "审批", exact: true }).click();
  await page
    .getByRole("button", { name: "允许此次操作", exact: true })
    .waitFor();
  await page.screenshot({ path: path.join(evidence, "approval-390.png") });
  await page.getByRole("button", { name: "允许此次操作", exact: true }).click();
  await page.getByText("已允许此次模拟操作", { exact: true }).waitFor();
  report.checks.approvalAction = true;
  await page.getByRole("button", { name: "长输出", exact: true }).click();
  await page
    .getByRole("button",{name:/长输出与失败状态/})
    .click();
  await page.getByText("错误信息", { exact: true }).waitFor();
  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  assert.ok(width <= 390);
  await page.screenshot({ path: path.join(evidence, "long-output-390.png") });
  report.checks.boundedLongOutput = true;
  const toolPanel=page.getByTestId("activity-sheet");
  await toolPanel.getByRole("button",{ name:"完成", exact:true }).click();
  await toolPanel.waitFor({state:"detached"});
  report.checks.toolSheetDismissed=true;
  await page.getByRole("button", { name: "流式", exact: true }).click();
  await page.getByRole("button", { name: "开始流式演示", exact: true }).click();
  await page
    .getByRole("button", { name: "停止当前任务", exact: true })
    .waitFor();
  await page.getByRole("button", { name: "停止当前任务", exact: true }).click();
  await page.getByText("已停止模拟任务", { exact: true }).waitFor();
  report.checks.streamingStop = true;
  // Exercise the actual logged-in App with intercepted HTTP and a locally
  // encrypted peer. No test credential or request reaches a public service.
  fixture = await installMobileUiFixture(page, origin, {
    longHistory: true,
    files: true,
  });
  // No physical audio device or network speech service is used in this test.
  await page.addInitScript(() => {
    window.speechStarts = 0;
    window.SpeechRecognition = window.webkitSpeechRecognition = class extends (
      EventTarget
    ) {
      start() {
        window.speechStarts += 1;
        if (window.speechStarts === 1) {
          this.dispatchEvent(
            Object.assign(new Event("error"), { error: "not-allowed" }),
          );
          return;
        }
        const phrase = Object.assign(
          [
            {
              transcript:
                window.speechStarts === 4
                  ? "语音转写内容。".repeat(24)
                  : "测试语音草稿",
              confidence: 1,
            },
          ],
          { isFinal: window.speechStarts !== 3 },
        );
        this.dispatchEvent(
          Object.assign(new Event("result"), {
            resultIndex: 0,
            results: [phrase],
          }),
        );
        if (window.speechStarts === 3)
          this.dispatchEvent(
            Object.assign(new Event("error"), { error: "no-speech" }),
          );
      }
      abort() {}
      stop() {}
    };
  });
  await page.goto(origin + "/");
  await page.getByText("本地测试电脑", { exact: true }).click();
  await page
    .getByRole("button", { name: "号码一致，连接电脑", exact: true })
    .click();
  await page
    .getByRole("button", { name: "打开会话：会话 A", exact: true })
    .click();
  const bar = page.getByTestId("mobile-composer");
  const header = page.getByTestId("mobile-header");
  assert.equal(await header.count(), 1, "Floating controls must be mounted");
  const pill = await bar.boundingBox();
  assert.ok(
    pill &&
      pill.width >= 340 &&
      pill.y + pill.height <= 844 &&
      pill.height === 78,
  );
  assert.equal(
    await page
      .getByLabel("任务消息", { exact: true })
      .getAttribute("placeholder"),
    "接下来做什么？",
  );
  report.checks.floatingChatControls = true;
  const weight = (locator) =>
    locator.evaluate((el) => getComputedStyle(el).fontWeight);
  assert.equal(
    await weight(page.getByLabel("任务消息", { exact: true })),
    "400",
  );
  assert.equal(
    await weight(page.getByText("如何整理对照笔记", { exact: true })),
    "700",
  );
  assert.equal(
    await weight(page.getByText("研究对象", { exact: true }).first()),
    "700",
  );
  report.checks.consistentFontWeights = true;
  const textField = page.getByLabel("任务消息", { exact: true });
  await page.waitForFunction(() => {
    const h = document.querySelector('[data-testid="conversation-history"]');
    return h.scrollHeight - h.clientHeight - h.scrollTop < 80;
  });
  const textBox = await textField.boundingBox();
  assert.ok(textBox && textBox.width >= 180 && textBox.height === 32);
  const modelBox = await bar.getByRole("button",{ name:/选择模型：/ }).boundingBox();
  assert.ok(modelBox && modelBox.y >= textBox.y + textBox.height);
  const border = () => page.getByTestId("glass-composer").first().evaluate(el=>{
    const css=getComputedStyle(el);
    return [css.borderColor,css.transitionProperty,css.transitionDuration,css.transitionTimingFunction];
  });
  const resting = await border();
  assert.deepEqual(resting.slice(1),["border-color","0.2s","ease-in-out"]);
  await textField.focus();
  await page.waitForTimeout(260);
  const focused=await border();
  assert.notEqual(focused[0],resting[0]);
  await textField.blur();
  await page.waitForTimeout(260);
  assert.deepEqual(await border(),resting);
  report.checks.toolbarAndFocus=true;
  assert.equal(
    (await page.getByTestId("glass-scrim-top").boundingBox()).height,
    118,
  );
  await shot("mobile-thread");
  await page.getByTestId("context-window-meter").click({timeout:4000});
  const usageDetails = page.getByTestId("context-window-details");
  await usageDetails.getByText(/空心圆表示暂无数据/).waitFor({timeout:4000});
  await shot("mobile-usage");
  await usageDetails.getByRole("button",{name:"关闭上下文用量",exact:true}).click();
  await usageDetails.waitFor({state:"hidden"});
  report.checks.usageDetails = true;
  await page.setViewportSize({ width: 320, height: 568 });
  await shot("mobile-small");
  const placeholderOverflow = await textField.evaluate(
    (el) => el.scrollHeight - el.clientHeight,
  );
  assert.ok(
    placeholderOverflow <= 1,
    "The small phone placeholder must fit on one line",
  );
  for (const widget of [header, bar]) {
    const targets = await widget
      .locator('[role="button"]')
      .evaluateAll((nodes) =>
        nodes.map((node) => node.getBoundingClientRect().toJSON()),
      );
    assert.ok(
      targets.length >= 3 &&
        targets.every(
          ({ x, y, width, height }) =>
            x >= 0 &&
            x + width <= 320 &&
            y >= 0 &&
            y + height <= 568 &&
            width >= 44 &&
            height >= 44,
        ),
    );
  }
  await page.setViewportSize({ width: 390, height: 844 });
  report.checks.smallPhoneTargets = true;
  assert.equal(await header.getByTestId("glass-button").count(),0);
  await header.getByRole("button",{name:"打开工作区侧栏"}).click();
  await page.getByRole("tab",{name:"文件",exact:true}).waitFor();
  await page.getByRole("tab",{name:"会话",exact:true}).click();
  await header.waitFor();
  report.checks.flatHeaderAndPanel=true;
  await glass("composer", 26, 1.9);
  const scrim = (edge, key) =>
    page
      .getByTestId("glass-scrim-" + edge)
      .evaluate((el, key) => getComputedStyle(el)[key], key);
  assert.match(await scrim("top", "maskImage"), /linear-gradient/);
  assert.match(await scrim("top", "backdropFilter"), /blur\(12px\)/);
  assert.match(await scrim("bottom", "backgroundImage"), /linear-gradient/);
  report.checks.progressiveGlass = true;
  await page.evaluate(() => document.fonts.ready.then(() => true));
  const family = (locator) =>
    locator.evaluate((el) => getComputedStyle(el).fontFamily);
  report.fontFamily = await family(textField);
  assert.match(report.fontFamily, /Inter Variable.*Microsoft YaHei UI/);
  assert.match(
    await family(page.getByText("如何整理对照笔记", { exact: true })),
    /^system-ui,.*Segoe UI/,
  );
  assert.ok(
    await page.evaluate(() =>
      Array.from(document.fonts).some(
        (f) => f.family.includes("Inter Variable") && f.status === "loaded",
      ),
    ),
  );
  report.checks.interAndYahei = true;
  await page.getByTestId("voice-live").click();
  await page.getByTestId("voice-panel").waitFor();
  assert.equal(await page.evaluate(() => window.speechStarts), 0);
  await shot("mobile-voice");
  assert.equal(
    await page
      .getByTestId("glass-voice")
      .evaluate((el) => getComputedStyle(el).backdropFilter),
    "blur(24px)",
  );
  await page.getByTestId("voice-close").click();
  await page.getByTestId("voice-mic").click();
  await page.getByText(/请在系统设置中允许使用麦克风/).waitFor();
  await page.getByTestId("voice-close").click();
  assert.equal(await textField.inputValue(), "");
  await page.getByTestId("voice-mic").click();
  await page.waitForFunction(
    () =>
      document.querySelector('[aria-label="任务消息"]').value ===
      "测试语音草稿",
  );
  assert.equal(fixture.calls.filter((c) => c.method === "turn.send").length, 0);
  report.checks.voiceConsentAndDraft = true;
  await textField.fill("整理研究笔记\n对照两组结果\n保留原文所在的页码");
  await shot("mobile-multiline");
  assert.ok((await bar.boundingBox()).height > pill.height);
  const originalInput = await textField.elementHandle();
  await textField.evaluate((field) => {
    field.focus();
    field.setSelectionRange(2, 6);
  });
  await page.getByRole("button", { name: "展开编辑", exact: true }).click();
  await page.getByRole("button", { name: "收起编辑", exact: true }).waitFor();
  await page.waitForFunction(
    () =>
      document.querySelector('[aria-label="任务消息"]').getBoundingClientRect()
        .height > 400,
    undefined,
    { timeout: 3000 },
  );
  await shot("mobile-editor");
  await page.getByRole("button", { name: "收起编辑", exact: true }).click();
  await page.getByRole("button", { name: "展开编辑", exact: true }).waitFor();
  assert.deepEqual(
    await originalInput.evaluate((field) => [
      field.isConnected,
      field === document.activeElement,
      field.selectionStart,
      field.selectionEnd,
    ]),
    [true, true, 2, 6],
  );
  assert.equal(fixture.calls.filter((c) => c.method === "turn.send").length, 0);
  report.checks.editorPreservesSelection = true;
  await textField.fill("");
  await textField.blur();
  await page.getByTestId("voice-live").waitFor();
  await page.getByTestId("voice-live").click();
  await page.getByTestId("voice-panel-mic").click();
  await page.getByText("没有听清，请再试一次。").waitFor({ timeout: 3000 });
  assert.equal(await page.getByText("写入草稿", { exact: true }).count(), 0);
  await page.getByTestId("voice-close").click();
  assert.equal(await textField.inputValue(), "");
  report.checks.noInterimOnFailure = true;
  await page.getByTestId("voice-live").click();
  await page.getByTestId("voice-panel-mic").click();
  const fullTranscript = "语音转写内容。".repeat(24);
  await page
    .getByText(fullTranscript, { exact: true })
    .waitFor({ timeout: 3000 });
  assert.equal(await textField.inputValue(), "");
  await shot("mobile-voice-result");
  await page.getByRole("button", { name: "写入草稿", exact: true }).click();
  assert.equal(await textField.inputValue(), fullTranscript);
  assert.equal(fixture.calls.filter((c) => c.method === "turn.send").length, 0);
  await textField.fill("");
  await textField.blur();
  report.checks.voiceRequiresExplicitInsert = true;
  await page.getByRole("button", { name: "工作区工具", exact: true }).click();
  await page.getByTestId("workspace-sheet").waitFor();
  await shot("mobile-tools");
  await glass("panel", 28, 1.9);
  await page.mouse.click(10, 140);
  await page.getByTestId("workspace-sheet").waitFor({ state: "hidden" });
  await page.getByRole("button", { name: /选择模型：/ }).click();
  await page.getByTestId("model-sheet").waitFor();
  await shot("mobile-model");
  await page.mouse.click(6, 40);
  await page.getByTestId("model-sheet").waitFor({ state: "hidden" });
  report.checks.toolsAndModelOverlay = true;
  const rows = page.locator('[data-testid^="conversation-message-"]');
  await page.getByTestId("conversation-message-long-a-199").waitFor();
  assert.equal(
    await rows.count(),
    40,
    "Only the recent complete turns should be mounted initially",
  );
  await page.waitForFunction(() => {
    const e = document.querySelector('[data-testid="conversation-history"]');
    return e.scrollHeight - e.clientHeight - e.scrollTop < 80;
  });
  await history.evaluate((element) => {
    element.scrollTop = 0;
  });
  await page
    .getByRole("button", { name: "回到最新消息", exact: true })
    .waitFor();
  await page.getByRole("button", { name: /查看更早的消息/ }).waitFor();
  const anchored = page.getByTestId("conversation-message-long-a-160");
  const beforeTop = (await anchored.boundingBox()).y;
  await page.getByRole("button", { name: /查看更早的消息/ }).click();
  await page.waitForFunction(
    () =>
      document.querySelectorAll('[data-testid^="conversation-message-"]')
        .length === 80,
  );
  await page.waitForFunction(
    (top) =>
      Math.abs(
        document
          .querySelector('[data-testid="conversation-message-long-a-160"]')
          .getBoundingClientRect().top - top,
      ) < 3,
    beforeTop,
  );
  assert.ok(
    (await anchored.textContent()).includes("**原样任务 160**"),
    "User Markdown punctuation must remain literal",
  );
  const detachedTop = (await anchored.boundingBox()).y;
  const expandedMounted = await rows.count();
  await fixture.appendTurn();
  await page
    .getByTestId("conversation-history")
    .getByText("浏览期间新到的完整回复", { exact: true })
    .waitFor({ state: "attached" });
  assert.ok(
    Math.abs((await anchored.boundingBox()).y - detachedTop) < 3,
    "Live updates must not move detached reading position",
  );
  const readingShift = Math.abs((await anchored.boundingBox()).y - detachedTop);
  const appendedMounted = await rows.count();
  await page.screenshot({
    path: path.join(evidence, "long-history-expanded.png"),
  });
  await page.getByRole("button", { name: "回到最新消息", exact: true }).click();
  await page.waitForFunction(
    () =>
      document.querySelectorAll('[data-testid^="conversation-message-"]')
        .length === 40,
  );
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-testid="conversation-history"]');
    return el.scrollHeight - el.clientHeight - el.scrollTop < 80;
  });
  report.checks.longHistoryWindowAnchorLiveAndCompact = true;
  report.historySample = {
    sourceMessages: 200,
    initialMounted: 40,
    expandedMounted,
    appendedMounted,
    compactMounted: await rows.count(),
    readingShiftPixels: readingShift,
  };
  report.checks.userMessagesRemainLiteral = true;
  const input = page.getByLabel("任务消息", { exact: true });
  await input.fill("会话 A 尚未发送的草稿");
  await page.getByRole("button", { name: "‹ 会话", exact: true }).click();
  await page.getByTestId("session-drawer").waitFor();
  await page.getByRole("heading", { name: "待发送", exact: true }).waitFor();
  await page.getByRole("button",{name:"历史记录",exact:true}).click();
  await page.getByRole("heading", { name: "今天", exact: true }).waitFor();
  await page.getByRole("button",{name:"按状态分组",exact:true}).click();
  await page.getByText("未发送草稿", { exact: true }).waitFor();
  await shot("session-groups-and-drafts");
  await glass("drawer", 28, 1.8);
  assert.ok(
    Math.abs(
      (await page.getByTestId("session-drawer").boundingBox()).width -
        390,
    ) <= 1,
  );
  report.checks.glassDrawer = true;
  await page.getByTestId("toggle-theme").click({ timeout: 3500 });
  const material = (key) =>
    page
      .getByTestId("glass-" + key)
      .first()
      .evaluate((el) => getComputedStyle(el).backgroundColor);
  assert.equal(await material("drawer"), "rgba(20, 23, 22, 0.96)");
  await shot("mobile-drawer-dark");
  const sessionActions=page.getByRole("button",{name:/^会话操作：/}).first();
  await sessionActions.click({timeout:4000});
  const resume = page.getByText("继续此会话",{exact:true});
  await resume.waitFor({timeout:4000});
  await shot("mobile-session-menu");
  await sessionActions.click();
  await resume.waitFor({state:"hidden"});
  report.checks.sessionActions=true;
  await page.getByTestId("session-drawer").getByRole("button",{name:"关闭",exact:true}).click();
  await page.getByTestId("session-drawer").waitFor({ state: "hidden" });
  assert.equal(await material("composer"), "rgba(30, 33, 32, 0.87)");
  assert.equal(await input.inputValue(), "会话 A 尚未发送的草稿");
  await shot("mobile-dark");
  await page.getByRole("button", { name: "‹ 会话", exact: true }).click();
  await page.getByTestId("toggle-theme").click();
  assert.equal(await material("drawer"), "rgba(250, 250, 250, 0.96)");
  report.checks.themePreservesDraft = true;
  report.checks.sessionDateGroupsAndDraftIndicator = true;
  await page
    .getByRole("button", { name: "打开会话：会话 B", exact: true })
    .click();
  await input.fill("会话 B 独立的草稿");
  await page.getByRole("button", { name: "‹ 会话", exact: true }).click();
  await page
    .getByRole("button", { name: "打开会话：会话 A", exact: true })
    .click();
  assert.equal(await input.inputValue(), "会话 A 尚未发送的草稿");
  report.checks.actualAppDraftIsolation = true;
  await page.getByRole("button", { name: "发送任务", exact: true }).click();
  const approval = page.getByRole("button", {
    name: "允许此次操作",
    exact: true,
  });
  await approval.waitFor();
  assert.equal(
    await approval.isEnabled(),
    true,
    "An uncertain send must not disable approval",
  );
  assert.equal(
    await page
      .getByRole("button", { name: "停止当前任务", exact: true })
      .isEnabled(),
    true,
    "An uncertain send must not disable Stop",
  );
  const stopRect = await page
    .getByRole("button", { name: "停止当前任务", exact: true })
    .boundingBox();
  const retryRect = await page
    .getByRole("button", { name: "重试未确认的任务", exact: true })
    .boundingBox();
  assert.ok(
    stopRect && retryRect && retryRect.x - stopRect.x - stopRect.width >= 7.5,
    "Leave 8 px between stopping and retrying a task",
  );
  report.checks.stopAndRetrySeparated = true;
  await page.screenshot({
    path: path.join(evidence, "actual-app-approval.png"),
  });
  await approval.click();
  await page.getByText("本地模拟审批已处理。", { exact: true }).waitFor();
  await fixture.releaseTurn();
  await page.waitForFunction(
    () => document.querySelector('[aria-label="任务消息"]').value === "",
  );
  report.checks.approvalAndStopIndependentOfSend = true;
  await page.getByRole("button", { name: "‹ 会话", exact: true }).click();
  await page.getByTestId("session-drawer").getByRole("button",{name:"搜索",exact:true}).click();
  await page.getByLabel("搜索会话", { exact: true }).fill("会话 B");
  assert.equal(
    await page
      .getByRole("button", { name: "打开会话：会话 A", exact: true })
      .count(),
    0,
  );
  await page
    .getByRole("button", { name: "打开会话：会话 B", exact: true })
    .click();
  assert.equal(await input.inputValue(), "会话 B 独立的草稿");
  report.checks.sessionSearch = true;
  await page.getByRole("button", { name: /选择模型：/ }).click();
  await page.getByText("选择模型", { exact: true }).waitFor();
  fixture.holdLists();
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await page
    .getByText("连接中断 · 电脑上的任务会继续", { exact: true })
    .waitFor();
  await page
    .getByText("选择模型", { exact: true })
    .waitFor({ state: "hidden" });
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.getByText("会话 B 重连后的历史回复", { exact: true }).waitFor();
  await page.waitForFunction(
    () => !document.body.textContent.includes("连接中断"),
  );
  assert.equal(fixture.connections, 2);
  assert.equal(fixture.calls.filter((c) => c.method === "turn.send").length, 1);
  assert.equal(await input.inputValue(), "会话 B 独立的草稿");
  await fixture.releaseLists();
  assert.deepEqual(fixture.errors, []);
  report.checks.actualAppNetworkRecoveryAndNoReplay = true;
  await page.screenshot({ path: path.join(evidence, "actual-app-chat.png") });
  await checkMobileFilesUi(page, fixture, evidence, report);
  await checkMobileGitUi(page, fixture, evidence, report);
  const toolsButton = page.getByRole("button", {
    name: "工作区工具",
    exact: true,
  });
  await toolsButton.click();
  await page.getByRole("tab", { name: "文件", exact: true }).click();
  await page.getByRole("tab", { name: "会话", exact: true }).waitFor();
  fixture.removeWorkspace();
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await page
    .getByText(/当前离线 · 仅显示已加载内容/)
    .first()
    .waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.getByRole("button", { name: "‹ 会话", exact: true }).waitFor();
  assert.equal(await toolsButton.count(), 0);
  assert.equal(await input.inputValue(), "会话 B 独立的草稿");
  await page.getByRole("button", { name: "更多", exact: true }).click();
  await page.getByRole("button", { name: "设置", exact: true }).waitFor();
  assert.equal(
    await page.getByRole("tab", { name: "文件", exact: true }).count(),
    0,
  );
  report.checks.revokedWorkspaceRestoresChat = true;
  assert.deepEqual(report.consoleErrors, []);
  report.passed = true;
} catch (error) {
  report.error = String(error.stack || error);
  if (activePage) {
    await activePage
      .screenshot({ path: path.join(evidence, "browser-failed.png") })
      .catch(() => {});
    report.diagnostics = await activePage
      .evaluate(() => {
        const history = document.querySelector(
          '[data-testid="conversation-history"]',
        );
        return {
          text: document.body.textContent.slice(-2400),
          rows: document.querySelectorAll(
            '[data-testid^="conversation-message-"]',
          ).length,
          offset: history?.scrollTop,
          height: history?.scrollHeight,
          viewport: history?.clientHeight,
        };
      })
      .catch(() => ({}));
  }
  throw error;
} finally {
  await writeFile(
    path.join(evidence, "browser.json"),
    JSON.stringify(report, null, 2),
  );
  await browser.close();
  await fixture?.files?.dispose();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  console.log(JSON.stringify(report, null, 2));
}
