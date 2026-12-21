// Node 22.18+; run after "expo export --platform web".
// node scripts/test-mobile-stream.mjs [export-directory] [evidence-directory]
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect } from "@playwright/test";
import { installMobileUiFixture } from "./mobile-ui-fixture.mjs";
import {
  createMobileStream,
  createQueuedStream,
  delta,
  status,
} from "./mobile-stream-fixture.mjs";

const { chromium } = createRequire(import.meta.url)(
  process.env.NEXUS_PLAYWRIGHT_MODULE || "playwright-core",
);
const output = path.resolve(
  process.argv[2] ||
    path.join(import.meta.dirname, "../.tmp/mobile-review-web"),
);
const evidence = path.resolve(
  process.argv[3] || path.join(output, "../stream-evidence"),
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
      }[path.extname(target)] || "application/octet-stream",
    );
    response.end(bytes);
  } catch {
    response.writeHead(404).end();
  }
});

const report = {
  output,
  passed: false,
  cases: {},
  environment:
    "Expo Web App, mobile Edge emulation, intercepted account HTTP and encrypted local Host fixture",
};
const browser = await chromium.launch({ channel: "msedge", headless: true });
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + server.address().port;

async function scenario(
  name,
  test,
  { createStream = createMobileStream, startTurn = true } = {},
) {
  const result = (report.cases[name] = {
    passed: false,
    errors: [],
    screenshots: [],
  });
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: process.env.NEXUS_PHONE_3X==="1"?3:1,
    isMobile: true,
    hasTouch: true,
    reducedMotion: "no-preference",
  });
  page.setDefaultTimeout(7500);
  page.on("pageerror", (err) => result.errors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") result.errors.push(msg.text());
  });
  const fixture = await installMobileUiFixture(page, origin, {
    longHistory: true,
    createStream,
    files: name === "referenceTurn",
    sample:name==="referenceTurn",
  });
  const { stream } = fixture;
  const id = (key) => page.getByTestId(key);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const calls = (method) =>
    fixture.calls.filter((r) => r.method === method).map((r) => r.params);
  const shot = async (label) => {
    const file = name + "-" + label + ".png";
    await page.screenshot({ path: path.join(evidence, file) });
    result.screenshots.push(file);
  };
  const input = page.getByLabel("任务消息", { exact: true });
  const stop = button("停止当前任务");
  try {
    if (name === "referenceTurn") {
      // Start with the full fixture (including the binary) committed,
      // then edit a tracked text file in this temporary repository.
      await fixture.files.git.clean();
      await fixture.files.git.mutate();
    }
    await page.goto(origin + "/");
    await page.getByText("本地测试电脑", { exact: true }).click();
    await button("号码一致，连接电脑").click();
    await button(name==="referenceTurn"?"打开会话：Add jitter to reconnect backoff":"打开会话：会话 A").click();
    await id("conversation-message-long-a-199").waitFor();
    let reply;
    if (startTurn) {
      await input.fill("请检查两组研究数据，整理结果。");
      await button("发送任务").click();
      await expect(input).toHaveValue("");
      await expect(stop).toBeEnabled();
      reply = id("conversation-message-" + stream.assistant.id);
      await reply.waitFor();
    }
    await test({
      page,
      result,
      fixture,
      stream,
      calls,
      id,
      button,
      input,
      stop,
      reply,
      shot,
    });
    if (startTurn) assert.equal(calls("turn.send").length, 1);
    assert.deepEqual(fixture.errors, []);
    assert.deepEqual(result.errors, []);
    result.passed = true;
  } catch (error) {
    result.failure = String(error.stack || error);
    result.ui = (
      await page
        .locator("body")
        .textContent()
        .catch(() => "")
    )?.slice(-700);
    await shot("failed").catch(() => {});
    console.error(name, result.failure);
  } finally {
    result.connections = fixture.connections;
    result.requests = fixture.calls.map(({ method }) => method);
    result.fixtureErrors = fixture.errors;
    stream.close?.();
    await page.close();
    await fixture.files?.dispose();
  }
}

function approval(id, toolName, promptMessage, args) {
  return {
    type: "approval_required",
    request: {
      id,
      toolCallId: "tool-" + id,
      toolName,
      promptMessage,
      arguments: args,
      timestamp: Date.now(),
    },
  };
}
const first = approval("inspect", "Bash", "核对两组样本数量", {
  command:
    "sample-summary --columns participant,collection_date,group --source data/observations.csv --format summary --show-missing-values",
  cwd: "D:/QA/mobile-project",
});
const second = approval("export", "Write", "保存对照报告", {
  file_path: "notes/comparison.md",
  content: "两组样本均通过筛选，详见记录。",
});
const allow = "允许此次操作",
  deny = "拒绝此次操作";

async function revealAndTool({
  page,
  stream,
  reply,
  result,
  calls,
  shot,
  button,
  id,
}) {
  await stream.publish({
    type: "thinking_delta",
    delta: "先核对样本来源和样本量。",
  });
  const thinking = reply.getByRole("button", { name: /查看进度|查看思考过程/ });
  await thinking.waitFor();
  const lead = "初步检查已完成。";
  const burst =
    "两组数据均包含基线和随访记录。需要先按参与者编号配对，再比较同一观察周期内的变化。请保留缺失记录的原始标记，并检查两个时间点的测量单位是否一致。";
  await stream.publish(delta(lead));
  await expect(reply).toContainText(lead);
  // Sample the rendered DOM across animation frames. One encrypted delta must
  // expose intermediate prefixes before its complete text becomes visible.
  await reply.evaluate(
    (node, { lead, burst }) => {
      const lengths = (window.burstFrames = []);
      function sample() {
        const text = node.textContent.split(lead)[1] || "";
        let n = 0;
        while (n < burst.length && text[n] === burst[n]) n++;
        if (lengths.at(-1) !== n) lengths.push(n);
        if (n < burst.length && node.isConnected) requestAnimationFrame(sample);
      }
      sample();
    },
    { lead, burst },
  );
  await page.waitForTimeout(300);
  await stream.publish(delta(burst));
  await stream.replay();
  await expect(reply).toContainText(lead + burst);
  await page.waitForFunction(
    (len) => window.burstFrames.at(-1) === len,
    burst.length,
  );
  result.burstFrames = await page.evaluate(() => window.burstFrames);
  await shot("body");
  await thinking.click();
  await expect(reply).toContainText("先核对样本来源和样本量。");
  const toolCall = {
    id: "count",
    name: "Bash",
    arguments: { command: "sample-summary data/observations.csv" },
    description: "读取样本数据",
  };
  await stream.publish(status("tool_executing"), {
    type: "tool_call_start",
    toolCall,
  });
  const tool = reply
    .getByRole("button")
    .filter({ hasText: toolCall.description });
  await expect(tool).toContainText("执行中");
  await tool.click();
  await expect(reply).toContainText(toolCall.arguments.command);
  const progress = (chunk) => ({
    type: "tool_call_output",
    toolCallId: toolCall.id,
    chunk,
  });
  await stream.publish(progress("已核对参与者编号。\n"));
  await expect(reply).toContainText("已核对参与者编号。");
  await stream.publish(
    { ...progress("其他工具的日志"), toolCallId: "different" },
    progress("正在统计各组人数…\n"),
  );
  await expect(reply).toContainText("已核对参与者编号。\n正在统计各组人数…");
  await expect(reply).not.toContainText("其他工具的日志");
  // Opening a disclosure keeps the heading anchored. Return to the live tail
  // to check the rendered log and replacement result above the composer.
  const latest = button("回到最新消息");
  if (await latest.isVisible()) await latest.click();
  const atBottom = () =>
    id("conversation-history").evaluate(
      (node) => node.scrollHeight - node.clientHeight - node.scrollTop,
    );
  await expect.poll(atBottom).toBeLessThanOrEqual(2);
  await expect(reply.getByText(/正在统计各组人数/)).toBeInViewport({
    ratio: 1,
  });
  await shot("running");
  const output = "对照组 32 人，实验组 31 人。";
  await stream.publish(
    {
      type: "tool_call_complete",
      result: {
        toolCallId: toolCall.id,
        name: toolCall.name,
        output,
        isError: false,
      },
    },
    status("thinking"),
    delta("整理完毕。"),
  );
  await expect(tool).toContainText("已完成");
  await expect(reply).toContainText(output);
  await expect(reply).not.toContainText("正在统计各组人数");
  await expect(reply).toContainText("整理完毕。");
  await expect.poll(atBottom).toBeLessThanOrEqual(2);
  await expect(reply.getByText(output, { exact: true })).toBeInViewport({
    ratio: 1,
  });
  await shot("tool");
  const text = await reply.textContent();
  assert.equal(text.split(burst).length, 2);
  assert.ok(
    text.indexOf(burst) < text.indexOf(output) &&
      text.indexOf(output) < text.indexOf("整理完毕。"),
  );
  assert.equal(calls("session.subscribe").length, 1);
  assert.ok(
    result.burstFrames.length > 2,
    "A multi-character delta appeared all at once",
  );
  assert.ok(result.burstFrames.every((n, i, a) => !i || n > a[i - 1]));
  for (const [name, args, label] of [
    ["read_file", { path: "data/observations.csv" }, "读取 data/observations.csv"],
    ["edit_file", { file_path: "src/analysis.ts" }, "编辑 src/analysis.ts"],
    ["Bash", { command: "npm run test" }, "命令 npm run test"],
  ]) {
    const call = { id: "task-" + name, name, arguments: args };
    await stream.publish(
      { type: "tool_call_start", toolCall: call },
      { type: "tool_call_complete", result: { toolCallId: call.id, name, output: "OK", isError: false } },
    );
    const row = reply.getByTestId("tool-" + call.id);
    const [verb, ...target]=label.split(" ");
    await expect(row.getByText(verb,{exact:true})).toBeVisible();
    await expect(row.getByText(target.join(" "),{exact:true})).toBeVisible();
  }
  if (await latest.isVisible()) await latest.click();
  await expect.poll(atBottom).toBeLessThanOrEqual(2);
  await shot("activity");
  await reply.getByRole("button",{name:/读取 · data\/observations\.csv/}).click();
  const detail=id("activity-sheet");
  await expect(detail).toContainText("data/observations.csv");
  await expect(detail).toContainText("OK");
  await page.waitForTimeout(280);
  await shot("detail");
  await detail.getByRole("button",{name:"完成",exact:true}).click();
  await expect(detail).toHaveCount(0);
  result.toolSheet=true;
  await tool.click();
  await reply.getByRole("button",{name:"收起进度"}).click();
  await stream.publish(delta("\n\n核对了三项变更，样本与分析代码一致。"),status("completed"));
  await expect(reply).toContainText("样本与分析代码一致");
  await expect(reply).not.toContainText("操作参数");
  await page.waitForTimeout(300);
  await shot("settled");
  await button("‹ 会话").click();
  await id("toggle-theme").click();
  await id("session-drawer").getByRole("button",{name:"关闭",exact:true}).click();
  await id("session-drawer").waitFor({state:"hidden"});
  await page.waitForTimeout(400);
  await shot("settled-dark");
  if(process.env.NEXUS_PHONE_3X==="1"){
    result.viewport=await (await import("./mobile-parity/phone-viewport.mjs")).emulatePhone(page);
    if(await latest.isVisible())await latest.click();
    await page.waitForTimeout(450);
    await shot("tools-440");
  }
}

// Optional parity scene. Read only the text and tool labels from the upstream
// screenshot data. No commands or source code in that file are evaluated.
async function referenceTurn({ page, stream, id, button, result, reply, shot }){
  const file=path.resolve(import.meta.dirname,"../../../reference/paseo/assets/store-screenshots/demo/stage.mts");
  const raw=await readFile(file,"utf8");
  const scene=raw.slice(raw.indexOf('text: "The delay is calculated twice'),raw.indexOf("const terminal =",raw.indexOf('text: "The delay is calculated twice')));
  const lead=JSON.parse(scene.match(/^text: (".*"),/)[1]);
  const lines=scene.match(/text: \[([\s\S]*?)\]\.join/)[1].trim().split("\n").map(line=>line.trim().slice(1,-2));
  assert.ok(lines.at(-1).startsWith("Tests pass."));
  const calls=[...scene.matchAll(/kind: "tool",\s*name: "(\w+)",[\s\S]*?(filePath|command): "([^"]+)"/g)];
  assert.equal(calls.length,5);
  await stream.publish(delta(lead));
  for(const [,name,key,value] of calls){
    const toolCall={id:"sample-"+name+"-"+value.length,name,arguments:{[key]:value}};
    await stream.publish({type:"tool_call_start",toolCall},{type:"tool_call_complete",result:{toolCallId:toolCall.id,name,output:"OK",isError:false}});
  }
  await stream.publish(delta(lines.join("\n")),status("completed"));
  await expect(reply).toContainText("arriving together.");
  await expect(reply.locator('[data-testid^="tool-"]')).toHaveCount(5);
  await button("‹ 会话").click();
  await id("toggle-theme").click();
  await id("session-drawer").getByRole("button",{name:"关闭",exact:true}).click();
  await id("session-drawer").waitFor({state:"hidden"});
  await page.waitForTimeout(400);
  const last=button("回到最新消息");
  if(await last.isVisible())await last.click();
  await page.waitForTimeout(400);
  await expect(reply.getByRole("button",{name:"复制回复"})).toBeVisible();
  await expect(button("查看工作区变更")).toBeVisible();
  await shot("before-review");
  await button("查看工作区变更").click();
  await id("git-continuous-open").tap();
  await expect(id("composer-diff-stat-pill")).toHaveCount(1);
  await page.getByRole("tab", {name:"会话", exact:true}).click();
  await expect(id("composer-diff-stat-pill")).toBeInViewport();
  await page.waitForTimeout(450);
  if (await last.isVisible()) await last.click();
  await page.waitForTimeout(400);
  await shot("chat");
  if(process.env.NEXUS_PHONE_3X==="1"){
    result.viewport=await (await import("./mobile-parity/phone-viewport.mjs")).emulatePhone(page);
    if(await last.isVisible())await last.click();
    await page.waitForTimeout(450);
    await shot("chat-440");
    await button("‹ 会话").click();
    await id("session-drawer").waitFor();
    await page.waitForTimeout(450);
    await shot("drawer-440");
  }
  result.tools=calls.map(m=>m[1]);
}

async function scroll({ page, stream, id, button, result, reply, shot }) {
  const history = id("conversation-history");
  const distance = () =>
    history.evaluate((e) => e.scrollHeight - e.clientHeight - e.scrollTop);
  const latest = button("回到最新消息");
  await stream.publish(delta("我正在核对每位参与者的测量时间。"));
  await expect(reply).toContainText("测量时间。");
  await expect.poll(distance).toBeLessThanOrEqual(2);
  // Use Chromium's touch pipeline, so drag handling and JS follow state are
  // both exercised. Pause before lifting to avoid a momentum scroll.
  const cdp = await page.context().newCDPSession(page);
  const touch = (type, y) =>
    cdp.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: y ? [{ x: 180, y, id: 1 }] : [],
    });
  await touch("touchStart", 230);
  for (let y = 270; y <= 590; y += 40) {
    await touch("touchMove", y);
    await page.waitForTimeout(24);
  }
  await page.waitForTimeout(160);
  await touch("touchEnd");
  await latest.waitFor();
  await expect.poll(distance).toBeGreaterThan(260);
  const anchor = id("conversation-message-long-a-199");
  const before = await anchor.boundingBox();
  assert.ok(before.y < 844 && before.y + before.height > 0);
  const gap = await distance();
  await stream.publish(delta("\n\n以下列出了分组和筛选过程。"));
  await expect(reply).toContainText("分组和筛选过程。");
  await stream.publish(
    delta(
      [
        "",
        "## 基线记录",
        "两组均在入组后一周内完成首次测量。对照组有 32 名参与者，实验组有 31 名参与者。",
        "## 配对方式",
        "按参与者编号匹配基线与随访记录。若同一编号在同一天有多条记录，先核对原始采集时间，再决定保留哪一条。",
        "## 缺失值记录",
        "单独标注未报告的指标，保留缺失原因和所在行号。随访记录不完整的参与者仍计入基线人数。",
        "第一阶段结束。",
      ].join("\n\n"),
    ),
  );
  await expect(reply).toContainText("第一阶段结束。");
  await expect.poll(distance).toBeGreaterThan(gap + 160);
  await shot("reading");
  result.readingShift = Math.abs((await anchor.boundingBox()).y - before.y);
  assert.ok(result.readingShift < 3);
  await latest.click();
  await expect.poll(distance).toBeLessThanOrEqual(2);
  await stream.publish(delta("\n\n随访记录也已按编号配对。"));
  await expect(reply).toContainText("随访记录也已按编号配对。");
  await expect.poll(distance).toBeLessThanOrEqual(2);
  await shot("following");
  await page.mouse.move(190, 400);
  await page.mouse.wheel(0, -24);
  await expect.poll(distance).toBeGreaterThan(10);
  result.nearBottomGap = await distance();
  assert.ok(result.nearBottomGap < 80);
  const top = await history.evaluate((e) => e.scrollTop);
  await stream.publish(
    delta(
      [
        "",
        "## 复查清单",
        "1. 检查两组观察周期是否一致。\n2. 确认测量单位和量表版本。\n3. 标明各项指标的有效样本数。",
        "第二阶段结束。",
      ].join("\n\n"),
    ),
  );
  await expect(reply).toContainText("第二阶段结束。");
  await shot("near-bottom");
  result.nearBottomShift = Math.abs(
    (await history.evaluate((e) => e.scrollTop)) - top,
  );
  assert.ok(
    result.nearBottomShift < 3,
    "A short upward scroll must also suspend following",
  );
  await latest.click();
  await expect.poll(distance).toBeLessThanOrEqual(2);
}

async function approvals({
  page,
  id,
  button,
  stream,
  calls,
  fixture,
  shot,
  result,
}) {
  const runId = stream.runId;
  await stream.publish(status("awaiting_confirmation"), first, second);
  const dock = id("approval-dock");
  const previous = button("上一条审批"),
    next = button("下一条审批");
  await expect(dock).toContainText(first.request.promptMessage);
  await expect(button(allow)).toHaveCount(1);
  await expect(dock).toContainText("1 / 2");
  await expect(previous).toBeDisabled();
  await expect(next).toBeEnabled();
  await shot("first");
  async function details(item) {
    await button("查看操作详情").click();
    const panel = id("approval-details");
    await expect(panel).toContainText(item.request.promptMessage);
    await expect(panel).toContainText(item.request.toolName);
    await expect(panel).toContainText("请核对后再允许");
    await expect(panel).toContainText(
      item.request.arguments.cwd ?? "请求未提供工作目录",
    );
    assert.deepEqual(
      JSON.parse(await id("approval-arguments").textContent()),
      item.request.arguments,
    );
    // React Native's opening animation runs independently of CSS animations.
    await page.waitForTimeout(310);
    await shot(item.request.id);
    await panel.getByRole("button", { name: "完成", exact: true }).click();
    await panel.waitFor({ state: "hidden" });
  }
  await details(first);
  await next.click();
  await expect(next).toBeDisabled();
  await expect(previous).toBeEnabled();
  await expect(dock).toContainText("2 / 2");
  await expect(dock).toContainText(second.request.promptMessage);
  await page.setViewportSize({ width: 320, height: 568 });
  await details(second);
  await previous.click();
  await expect(dock).toContainText(first.request.promptMessage);
  await next.click();
  await expect(dock).toContainText(second.request.promptMessage);
  for (const height of [568, 430]) {
    if (height === 430) await page.setViewportSize({ width: 320, height });
    for (const name of [allow, deny]) {
      await expect
        .poll(() =>
          button(name).evaluate((node) => {
            const { x, y, width, height } = node.getBoundingClientRect();
            return (
              width >= 44 &&
              height >= 44 &&
              x >= 0 &&
              y >= 0 &&
              x + width <= innerWidth &&
              y + height <= innerHeight &&
              node.contains(
                document.elementFromPoint(x + width / 2, y + height / 2),
              )
            );
          }),
        )
        .toBe(true);
    }
    await shot("second-320x" + height);
  }
  assert.equal(calls("approval.respond").length, 0);
  await button(deny).click();
  await expect(dock).toContainText(first.request.toolName);
  await expect(dock).not.toContainText(second.request.toolName);
  await button(allow).click();
  await dock.waitFor({ state: "hidden" });
  result.responses = calls("approval.respond");
  const expected = { sessionId: fixture.sessions[0].id, expectedRunId: runId };
  assert.deepEqual(result.responses, [
    { ...expected, requestId: second.request.id, approved: false },
    { ...expected, requestId: first.request.id, approved: true },
  ]);
}

async function locked(page, button) {
  const disabled = [];
  for (const label of ["停止当前任务", allow, deny, "发送任务"]) {
    const control = button(label);
    if (!(await control.isVisible())) continue;
    assert.ok(await control.isDisabled(), label + " must remain locked");
    disabled.push(label);
    const box = await control.boundingBox();
    if (box)
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  }
  return disabled;
}

async function reconnect({
  page,
  button,
  stream,
  calls,
  fixture,
  input,
  shot,
  result,
  stop,
}) {
  await stream.publish(status("awaiting_confirmation"), first);
  await expect(button(allow)).toBeEnabled();
  const draft = "下一轮要检查的草稿";
  await input.fill(draft);
  await input.blur();
  const initialRun = stream.runId;
  const gate = stream.holdNextSnapshot();
  await page.context().setOffline(true);
  await page
    .getByText(/连接中断/)
    .first()
    .waitFor();
  result.disabledOffline = await locked(page, button);
  await shot("offline");
  // The desktop finished the original turn and started a new one during
  // the outage. A click before synchronization must reach neither run.
  const newTurn = stream.begin("在电脑上开始下一轮");
  const previousResult = "电脑已完成第一轮统计。";
  stream.miss(
    delta(previousResult),
    status("completed"),
    newTurn,
    status("thinking"),
    delta("电脑正在整理下一批数据。"),
    status("awaiting_confirmation"),
    second,
  );
  assert.notEqual(initialRun, newTurn.runId);
  fixture.holdLists();
  await page.context().setOffline(false);
  await expect.poll(() => calls("session.subscribe").length).toBe(2);
  await page.getByText("正在同步会话…", { exact: true }).waitFor();
  await shot("waiting");
  result.disabledBeforeSnapshot = await locked(page, button);
  assert.deepEqual(calls("approval.respond"), []);
  assert.deepEqual(calls("turn.abort"), []);
  gate.resolve();
  await page.getByText(previousResult, { exact: true }).waitFor();
  await page.getByText("电脑正在整理下一批数据。", { exact: true }).waitFor();
  await expect(page.getByTestId("approval-dock")).toContainText(
    second.request.promptMessage,
  );
  await expect(page.getByTestId("approval-dock")).not.toContainText(
    first.request.promptMessage,
  );
  await expect(input).toHaveValue(draft);
  await fixture.releaseLists();
  await shot("restored");
  await button(allow).click();
  await page.getByTestId("approval-dock").waitFor({ state: "hidden" });
  await stop.click();
  await stop.waitFor({ state: "hidden" });
  await expect(input).toHaveValue(draft);
  assert.equal(fixture.connections, 2);
  assert.equal(calls("session.subscribe").length, 2);
  const scope = {
    sessionId: fixture.sessions[0].id,
    expectedRunId: newTurn.runId,
  };
  result.responses = calls("approval.respond");
  result.stops = calls("turn.abort");
  assert.deepEqual(result.responses, [
    { ...scope, requestId: second.request.id, approved: true },
  ]);
  assert.deepEqual(result.stops, [scope]);
}

async function interruptedPress({ page, button, stream, calls, stop, result }) {
  await stream.publish(status("awaiting_confirmation"), first);
  await expect(button(allow)).toBeEnabled();
  const held = await button(allow).elementHandle();
  const oldStop = await stop.elementHandle();
  const box = await held.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  // A provider may reuse permission identifiers across successive turns.
  await stream.publish(
    status("completed"),
    stream.begin("新的任务"),
    status("awaiting_confirmation"),
    {
      ...first,
      request: { ...first.request, promptMessage: "这是新任务的审批" },
    },
  );
  await expect(page.getByTestId("approval-dock")).toContainText(
    "这是新任务的审批",
  );
  result.replaced = await page.evaluate(
    ([a, b]) => !a.isConnected && !b.isConnected,
    [held, oldStop],
  );
  await page.mouse.up();
  await expect(button(allow)).toBeEnabled();
  assert.deepEqual(calls("approval.respond"), []);
  assert.deepEqual(calls("turn.abort"), []);
  assert.equal(
    result.replaced,
    true,
    "buttons from the previous request must unmount",
  );
}
async function missingFinal({ page, reply, stream, calls, result, stop }) {
  await stream.publish(delta("正在汇总。"));
  await expect(reply).toContainText("正在汇总。");
  stream.miss(delta("全部完成。"), status("completed"));
  await expect(reply).toContainText("全部完成。", { timeout: 16000 });
  await expect(stop).toHaveCount(0);
  assert.equal(calls("session.revision").length, 1);
  assert.equal(calls("session.subscribe").length, 2);
  result.recovered = true;
}
async function gap({ page, reply, stream, button, calls, shot, stop }) {
  await stream.publish(delta("第一批已到。"));
  await expect(reply).toContainText("第一批已到。");
  const gate = stream.holdNextSnapshot();
  stream.miss(delta("第二批已补齐。"));
  await stream.publish(delta("第三批已到。"));
  await expect.poll(() => calls("session.subscribe").length).toBe(2);
  await page.getByText("正在同步会话…", { exact: true }).waitFor();
  await locked(page, button);
  await expect(reply).not.toContainText("第三批");
  gate.reject(
    Object.assign(new Error("暂时无法读取快照"), { code: "SYNC_FAILED" }),
  );
  const retry = button("重新同步");
  await retry.waitFor();
  await locked(page, button);
  await shot("retry");
  await retry.click();
  const complete = "第一批已到。第二批已补齐。第三批已到。";
  await expect(reply).toContainText(complete);
  await expect(stop).toBeEnabled();
  await stream.publish(delta("完成前应更正的临时结果。".repeat(12)));
  const message = {
    ...stream.assistant,
    isStreaming: false,
    content: complete + "最终共 63 人。",
    blocks: [
      { ...stream.assistant.blocks[0], content: complete + "最终共 63 人。" },
    ],
  };
  await stream.publish(
    { type: "turn_snapshot", runId: stream.runId, message },
    status("completed"),
  );
  await expect(reply).toHaveText(message.content);
  await stop.waitFor({ state: "hidden" });
  await shot("final");
  await expect(reply).toHaveText(message.content);
  assert.equal(calls("session.subscribe").length, 3);
  assert.deepEqual(calls("turn.abort"), []);
}

function withPermissionModes(record, send) {
  const stream = createMobileStream(record, send);
  const capabilities = stream.rpc["capabilities.get"];
  stream.rpc["capabilities.get"] = () => ({
    ...capabilities(),
    desktopPermissionMode: "bypass",
    permissionModes: ["plan", "ask", "guarded", "bypass"],
  });
  return stream;
}

const restrictedModes = {
  desktopPermissionMode: "ask",
  permissionModes: ["plan", "ask"],
};

// Keep the default multi-session fixture, which owns both A and B snapshots.
function withRestrictedModes() {
  return { rpc: { "capabilities.get": () => restrictedModes } };
}

async function permissionLegacy({ id, calls, stop, stream, result }) {
  await stream.publish(status("completed"));
  await expect(stop).toHaveCount(0);
  await expect(id("permission-trigger")).toHaveCount(0);
  assert.ok(!Object.hasOwn(calls("turn.send")[0], "permissionMode"));
  result.legacyPayloadUnchanged = true;
}

async function permissionRevoked({
  id,
  stream,
  input,
  button,
  calls,
  shot,
  result,
  stop,
}) {
  const trigger = id("permission-trigger"),
    sheet = id("permission-sheet");
  const prompt = "继续核对分组后的样本。";
  await expect(trigger).toBeEnabled();
  await input.fill(prompt);
  await trigger.tap();
  await id("permission-bypass").tap();
  await id("permission-confirm").tap();
  await expect(sheet).toBeHidden();
  await expect(trigger).toContainText("完全访问");
  await expect(trigger).not.toContainText("跟随电脑");
  const probes = calls("capabilities.get").length;
  let denied = 0;
  const admit = stream.rpc["turn.send"];
  stream.rpc["turn.send"] = (params) => {
    if (params.permissionMode === "bypass") {
      denied++;
      throw Object.assign(new Error("电脑已收紧权限，请重新选择"), {
        code: "PERMISSION_MODE_UNAVAILABLE",
      });
    }
    return admit(params);
  };
  stream.rpc["capabilities.get"] = () => ({
    runGuard: true,
    sessionRevision: true,
    ...restrictedModes,
  });
  await button("发送任务").tap();
  await expect
    .poll(() => calls("capabilities.get").length)
    .toBeGreaterThan(probes);
  await expect(trigger).toBeEnabled();
  await expect(trigger).toContainText("完全访问");
  await expect(input).toHaveValue(prompt);
  await expect(input).toBeEditable();
  await expect(stop).toHaveCount(0);
  await expect(button("发送任务")).toBeDisabled();
  await expect(id("permission-trigger")).not.toContainText("跟随电脑");
  await shot("retained");
  await trigger.tap();
  await expect(id("permission-bypass")).toBeDisabled();
  await expect(id("permission-guarded")).toBeDisabled();
  await expect(id("permission-ask")).toBeEnabled();
  await id("permission-ask").tap();
  await expect(sheet).toBeHidden();
  await expect(trigger).toContainText("询问模式");
  await expect(input).toHaveValue(prompt);
  assert.equal(calls("turn.send").length, 1);
  assert.equal(denied, 1);
  await button("发送任务").tap();
  await expect(stop).toBeEnabled();
  await expect(input).toHaveValue("");
  const attempts = calls("turn.send");
  assert.deepEqual(
    attempts.map((x) => x.permissionMode),
    ["bypass", "ask"],
  );
  assert.notEqual(attempts[0].commandId, attempts[1].commandId);
  assert.deepEqual(
    attempts.map((x) => x.prompt),
    [prompt, prompt],
  );
  await stream.publish(status("completed"));
  await expect(stop).toHaveCount(0);
  result.recoveredWithoutReplay = true;
}

async function permissionScope({
  page,
  id,
  button,
  input,
  calls,
  shot,
  result,
  fixture,
}) {
  const trigger = id("permission-trigger");
  const open = async (label) => {
    await button("‹ 会话").click();
    await button("打开会话：会话 " + label).click();
    await expect(trigger).toBeEnabled();
  };
  await expect(trigger).toBeEnabled();
  await input.fill("第一组数据的草稿");
  await trigger.tap();
  await expect(id("permission-guarded")).toBeDisabled();
  await expect(id("permission-bypass")).toBeDisabled();
  await expect(id("permission-sheet")).toBeInViewport({ ratio: 1 });
  await expect(id("permission-follow")).toHaveAttribute("aria-checked", "true");
  const blocked = await id("permission-bypass").boundingBox();
  await page.touchscreen.tap(
    blocked.x + blocked.width / 2,
    blocked.y + blocked.height / 2,
  );
  await expect(id("permission-confirm")).toHaveCount(0);
  await expect(id("permission-follow")).toHaveAttribute("aria-checked", "true");
  await shot("restricted");
  await id("permission-plan").tap();
  await expect(trigger).toContainText("计划模式");
  await open("B");
  await expect(trigger).toContainText("跟随电脑");
  await expect(input).toHaveValue("");
  await input.fill("第二组数据的草稿");
  await trigger.tap();
  await id("permission-ask").tap();
  await expect(trigger).not.toContainText("跟随电脑");
  await expect(trigger).toContainText("询问模式");
  await open("A");
  await expect(input).toHaveValue("第一组数据的草稿");
  await expect(trigger).toContainText("计划模式");
  await open("B");
  await expect(input).toHaveValue("第二组数据的草稿");
  await expect(trigger).not.toContainText("跟随电脑");
  await expect(trigger).toContainText("询问模式");
  await trigger.tap();
  await id("permission-follow").tap();
  await expect(id("permission-confirm")).toBeEnabled();
  await expect(id("permission-sheet")).toContainText("完全访问");
  await shot("follow-confirm");
  await id("permission-cancel").tap();
  await id("permission-close").tap();
  await expect(trigger).not.toContainText("跟随电脑");
  await expect(input).toHaveValue("第二组数据的草稿");
  assert.deepEqual(calls("turn.send"), []);
  assert.deepEqual(
    calls("session.subscribe").map((c) => c.sessionId),
    [0, 1, 0, 1].map((i) => fixture.sessions[i].id),
  );
  result.isolated = true;
}

async function permissionModes({
  page,
  id,
  button,
  stream,
  input,
  calls,
  stop,
  result,
  shot,
  fixture,
}) {
  const trigger = id("permission-trigger"),
    sheet = id("permission-sheet");
  const sent = () => calls("turn.send");
  const modes = (result.sentModes = []);
  const open = async () => {
    await trigger.tap();
    await expect(sheet).toBeInViewport({ ratio: 1 });
  };
  const choose = async (value, expected, prompt) => {
    await expect(sheet).toBeHidden();
    await expect(trigger).toContainText(expected);
    if (value) await expect(trigger).not.toContainText("跟随电脑");
    await expect(input).toHaveValue(prompt);
    assert.equal(
      sent().length,
      modes.length,
      "Changing the mode must never submit the draft",
    );
    if (value === "plan") await shot("selected");
    await button("发送任务").tap();
    await expect(stop).toBeEnabled();
    await expect(input).toHaveValue("");
    if (await trigger.count()) await expect(trigger).toBeDisabled();
    assert.equal(sent().length, modes.length + 1);
    const params = sent().at(-1);
    assert.equal(params.prompt, prompt);
    assert.equal(params.sessionId, fixture.sessions[0].id);
    assert.equal(params.permissionMode, value);
    if (value === undefined)
      assert.ok(!Object.hasOwn(params, "permissionMode"));
    modes.push(value ?? "follow");
    await stream.publish(
      delta("已核对这组样本，接下来可以比较两组的基线差异。"),
      status("completed"),
    );
    await expect(stop).toHaveCount(0);
    await expect(trigger).toBeEnabled();
    await expect(trigger).toContainText(expected);
    if (value) await expect(trigger).not.toContainText("跟随电脑");
  };
  await expect(trigger).toBeEnabled();
  await expect(trigger).toContainText("跟随电脑");
  await expect(trigger).toContainText("完全访问");
  const draft = "请先列出分析步骤。";
  await input.fill(draft);
  await open();
  for (const key of ["follow", "plan", "ask", "guarded", "bypass"]) {
    await expect(id("permission-" + key)).toBeEnabled();
    assert.ok((await id("permission-" + key).boundingBox()).height >= 44);
  }
  await shot("390x844");
  await id("permission-plan").tap();
  await choose("plan", "计划模式", draft);
  await input.fill("请按需询问。");
  await open();
  await id("permission-ask").tap();
  await choose("ask", "询问模式", "请按需询问。");
  for (const [key, label] of [
    ["guarded", "智能防护"],
    ["bypass", "完全访问"],
    ["follow", "跟随电脑"],
  ]) {
    const prompt = "检查" + label + "配置。";
    await input.fill(prompt);
    const current = await trigger.textContent();
    if (key === "bypass")
      await page.setViewportSize({ width: 320, height: 568 });
    await open();
    if (key === "bypass") await shot("320x568");
    await id("permission-" + key).tap();
    await expect(id("permission-confirm")).toBeEnabled();
    await expect(id("permission-cancel")).toBeEnabled();
    await expect(trigger).toHaveText(current);
    if (key === "bypass") await shot("confirmation");
    await id("permission-cancel").tap();
    await expect(id("permission-confirm")).toBeHidden();
    await id("permission-close").tap();
    await expect(sheet).toBeHidden();
    await expect(trigger).toHaveText(current);
    await expect(input).toHaveValue(prompt);
    assert.equal(sent().length, modes.length);
    await open();
    await id("permission-" + key).tap();
    await id("permission-confirm").tap();
    await choose(key === "follow" ? undefined : key, label, prompt);
  }
  assert.deepEqual(calls("approval.respond"), []);
  assert.equal(new Set(sent().map((p) => p.commandId)).size, modes.length);
}

const planTitle = "样本对照分析";
const planStep = "标注缺失记录，保留原始数据。";
function reviewPlan(requestId, readOnly = false) {
  const event = approval(requestId, "ExitPlanMode", "请核对分析计划", {
    plan: [
      "# " + planTitle,
      "先核对两组记录，再汇总结果。",
      "1. 按参与者编号匹配基线与随访。\n2. " + planStep,
      "输出应包含 **有效样本数** 和每项指标的单位。",
    ].join("\n\n"),
    allowedPrompts: [{ tool: "Bash", prompt: "运行分析测试" }],
  });
  if (readOnly) event.request.planReadOnly = true;
  return event;
}

function withReviewPlans(record, send) {
  const stream = createMobileStream(record, send);
  const caps = stream.rpc["capabilities.get"];
  stream.rpc["capabilities.get"] = () => ({ ...caps(), planFeedback: true });
  return stream;
}

async function planReview({
  page,
  id,
  stream,
  fixture,
  input,
  shot,
  calls,
  result,
}) {
  const dock = id("approval-dock");
  const sheet = id("plan-sheet");
  const scope = {
    sessionId: fixture.sessions[0].id,
    expectedRunId: stream.runId,
  };
  const draft = "稍后还要检查置信区间。";
  const feedback = "请单独说明剔除缺失样本的原因。";
  await stream.publish(status("awaiting_confirmation"), reviewPlan("review"));
  await expect(id("approval-allow")).toContainText("批准执行");
  await expect(id("plan-edit")).toBeEnabled();
  await expect(id("plan-preview")).toContainText(planTitle);
  await expect(id("plan-preview")).toContainText(planStep);
  await expect(dock).toContainText("Bash · 运行分析测试");
  await shot("summary");
  await input.fill(draft);
  await id("approval-open-details").tap();
  await expect(sheet).toBeInViewport({ ratio: 1 });
  await expect(id("plan-markdown")).toContainText(planTitle);
  await expect(id("plan-markdown")).toContainText(planStep);
  await expect(id("plan-markdown")).not.toContainText("**有效样本数**");
  await expect(sheet).toContainText("Bash · 运行分析测试");
  await expect(id("plan-submit-feedback")).toBeDisabled();
  await shot("markdown");
  await id("plan-toggle-source").tap();
  await expect(id("plan-markdown")).toHaveCount(0);
  await expect(sheet).toContainText("allowedPrompts");
  await expect(sheet).toContainText("**有效样本数**");
  await id("plan-toggle-source").tap();
  await expect(id("plan-markdown")).toContainText(planStep);
  await id("plan-close").tap();
  await expect(sheet).toBeHidden();
  await expect(input).toHaveValue(draft);
  assert.deepEqual(calls("approval.respond"), []);
  await page.setViewportSize({ width: 320, height: 568 });
  await id("plan-edit").tap();
  await expect(sheet).toBeInViewport({ ratio: 1 });
  await id("plan-feedback-input").fill("  " + feedback + "  ");
  await expect(id("plan-submit-feedback")).toBeEnabled();
  const before = calls("session.subscribe").length;
  await page.context().setOffline(true);
  await page
    .getByText(/连接中断/)
    .first()
    .waitFor();
  await page.context().setOffline(false);
  await expect.poll(() => calls("session.subscribe").length).toBe(before + 1);
  await expect(sheet).toBeHidden();
  await expect(id("approval-allow")).toBeEnabled();
  assert.deepEqual(calls("approval.respond"), []);
  await expect(input).toHaveValue(draft);
  await id("plan-edit").tap();
  await expect(id("plan-feedback-input")).toHaveValue("  " + feedback + "  ");
  result.recoveredFeedback = true;
  await id("plan-submit-feedback").scrollIntoViewIfNeeded();
  await expect(id("plan-submit-feedback")).toBeInViewport({ ratio: 1 });
  await shot("feedback-320");
  await id("plan-submit-feedback").tap();
  await expect(sheet).toBeHidden();
  await expect(dock).toBeHidden();
  await expect(input).toHaveValue(draft);
  assert.deepEqual(calls("approval.respond"), [
    { ...scope, requestId: "review", approved: false, feedback },
  ]);
  await stream.publish(
    status("awaiting_confirmation"),
    reviewPlan("read-only", true),
  );
  await expect(id("approval-allow")).toContainText("确认计划");
  await expect(dock).not.toContainText("批准执行");
  await expect(id("approval-allow")).toBeInViewport({ ratio: 1 });
  await shot("read-only-320");
  await id("approval-open-details").tap();
  await expect(id("plan-feedback-input")).toHaveValue("");
  await expect(id("plan-submit-feedback")).toBeDisabled();
  await id("plan-close").tap();
  await expect(sheet).toBeHidden();
  await id("approval-allow").tap();
  await expect(dock).toBeHidden();
  await stream.publish(status("awaiting_confirmation"), reviewPlan("revised"));
  await expect(id("approval-allow")).toContainText("批准执行");
  await id("approval-allow").tap();
  await expect(dock).toBeHidden();
  await expect(input).toHaveValue(draft);
  result.responses = calls("approval.respond");
  assert.deepEqual(result.responses, [
    { ...scope, requestId: "review", approved: false, feedback },
    { ...scope, requestId: "read-only", approved: true },
    { ...scope, requestId: "revised", approved: true },
  ]);
  assert.deepEqual(calls("turn.abort"), []);
}

async function planLegacy({ id, stream, calls, fixture, result }) {
  const scope = {
    sessionId: fixture.sessions[0].id,
    expectedRunId: stream.runId,
  };
  await stream.publish(status("awaiting_confirmation"), reviewPlan("legacy"));
  await expect(id("approval-dock")).toBeVisible();
  await expect(id("plan-edit")).toHaveCount(0);
  await id("approval-open-details").tap();
  await expect(id("plan-markdown")).toContainText(planStep);
  await expect(id("plan-feedback-input")).toHaveCount(0);
  await expect(id("plan-submit-feedback")).toHaveCount(0);
  await id("plan-close").tap();
  await expect(id("plan-sheet")).toBeHidden();
  await id("approval-deny").tap();
  await expect(id("approval-dock")).toBeHidden();
  await stream.publish(
    status("awaiting_confirmation"),
    approval("empty", "ExitPlanMode", "请核对分析计划", { plan: " " }),
  );
  await expect(id("approval-allow")).toBeDisabled();
  await expect(id("approval-deny")).toBeEnabled();
  await id("approval-deny").tap();
  await expect(id("approval-dock")).toBeHidden();
  assert.deepEqual(calls("approval.respond"), [
    { ...scope, requestId: "legacy", approved: false },
    { ...scope, requestId: "empty", approved: false },
  ]);
  await expect(id("queue-trigger")).toHaveCount(0);
  await expect(id("queue-enqueue")).toHaveCount(0);
  assert.deepEqual(calls("queue.list"), []);
  assert.deepEqual(calls("queue.update"), []);
  result.legacyPayloadUnchanged = true;
}

async function queueTargets({ id, stop, page, result }) {
  const add = id("queue-enqueue");
  await expect(add).toBeInViewport({ ratio: 1 });
  await expect(stop).toBeInViewport({ ratio: 1 });
  const [a, b] = await Promise.all([add.boundingBox(), stop.boundingBox()]);
  const gap = b.x - a.x - a.width;
  (result.buttonSpacing ??= {})[page.viewportSize().width] = gap;
  assert.ok(Math.min(a.width, a.height, b.width, b.height) >= 44);
  assert.ok(gap > 0, "Enqueue and Stop need separate touch targets");
}

async function enqueue({ id, input, stop, stream, calls }, prompt) {
  const before = calls("queue.update").length;
  await input.fill(prompt);
  await expect(id("queue-enqueue")).toBeEnabled();
  await expect(stop).toBeEnabled();
  await id("queue-enqueue").tap();
  await expect(input).toHaveValue("");
  const sent = calls("queue.update");
  assert.equal(sent.length, before + 1);
  const operation = sent.at(-1);
  assert.equal(operation.action, "enqueue");
  assert.equal(operation.prompt, prompt);
  assert.equal(operation.workspaceId, stream.workspaceId);
  assert.equal(operation.expectedRunId, stream.runId);
  const { items } = await stream.state();
  const item = items.find((i) => i.prompt === prompt);
  assert.ok(item);
  return item.id;
}

async function taskQueue(ctx) {
  const { stream, calls, input, id, page, stop, shot, result, fixture } = ctx;
  await expect.poll(() => calls("queue.list").length).toBeGreaterThan(0);
  await stream.publish(delta("正在汇总基线指标，接下来可以继续添加任务。"));
  const [one, two, three] = [
    "核对缺失记录。",
    "整理数据列名。",
    "先检查样本数量。",
  ];
  const a = await enqueue(ctx, one);
  await expect(id("queue-trigger")).toContainText(one);
  await id("queue-pause").tap();
  await expect(id("queue-resume")).toBeEnabled();
  const b = await enqueue(ctx, two);
  const c = await enqueue(ctx, three);
  const draft = "保留作下一次提问。";
  await input.fill(draft);
  await expect(id("queue-trigger")).toContainText("3");
  await queueTargets(ctx);
  await shot("paused");
  await id("queue-trigger").tap();
  const sheet = id("queue-sheet");
  await expect(sheet).toBeInViewport({ ratio: 1 });
  for (const text of [one, two, three]) await expect(sheet).toContainText(text);
  await expect(id("queue-next-" + a)).toBeDisabled();
  await shot("list");
  await id("queue-next-" + c).tap();
  await expect(id("queue-next-" + c)).toBeDisabled();
  await expect(id("queue-next-" + a)).toBeEnabled();
  assert.deepEqual(
    (await stream.state()).items.map((x) => x.id),
    [c, a, b],
  );
  await id("queue-down-" + a).tap();
  await expect(id("queue-down-" + a)).toBeDisabled();
  await expect(id("queue-down-" + b)).toBeEnabled();
  assert.deepEqual(
    (await stream.state()).items.map((x) => x.id),
    [c, b, a],
  );
  await id("queue-up-" + a).tap();
  await expect(id("queue-down-" + a)).toBeEnabled();
  assert.deepEqual(
    (await stream.state()).items.map((x) => x.id),
    [c, a, b],
  );
  await page.setViewportSize({ width: 320, height: 568 });
  const edit = "按第 2 列核对缺失记录。";
  await id("queue-edit-" + a).tap();
  await expect(id("queue-input")).toHaveValue(one);
  await expect(id("queue-save")).toBeDisabled();
  await id("queue-input").fill(edit);
  await expect(id("queue-save")).toBeEnabled();
  await shot("edit-320");
  await id("queue-save").tap();
  await expect(sheet).toContainText(edit);
  await expect(id("queue-remove-" + b)).toBeEnabled();
  await id("queue-remove-" + b).tap();
  await expect(id("queue-confirm-remove")).toBeEnabled();
  await id("queue-cancel").tap();
  assert.equal(
    calls("queue.update").filter((x) => x.action === "remove").length,
    0,
  );
  await id("queue-remove-" + b).tap();
  await id("queue-confirm-remove").tap();
  await expect(sheet).not.toContainText(two);
  await expect(id("queue-close")).toBeEnabled();
  await shot("order-320");
  await id("queue-close").tap();
  await expect(sheet).toBeHidden();
  await expect(input).toHaveValue(draft);
  assert.deepEqual(stream.dispatched, []);
  await stream.publish(delta("第一轮完成。"), status("completed"));
  await expect(stop).toHaveCount(0);
  assert.equal((await stream.state()).paused, true);
  assert.deepEqual(stream.dispatched, []);
  await id("queue-resume").tap();
  await expect(stop).toBeEnabled();
  await expect
    .poll(() => stream.dispatched.map((x) => x.prompt))
    .toEqual([three]);
  await stream.publish(status("awaiting_confirmation"), first);
  await expect(id("approval-allow")).toBeEnabled();
  await expect(id("approval-allow")).toBeInViewport({ ratio: 1 });
  assert.deepEqual(
    (await stream.state()).items.map((x) => x.prompt),
    [edit],
  );
  await queueTargets(ctx);
  await shot("approval-320");
  await id("approval-deny").tap();
  await expect(id("approval-dock")).toBeHidden();
  assert.equal(stream.dispatched.length, 1);
  await stream.publish(delta("样本数量已复核。"), status("completed"));
  await expect
    .poll(() => stream.dispatched.map((x) => x.prompt))
    .toEqual([three, edit]);
  await expect(stop).toBeEnabled();
  await stream.publish(delta("已整理缺失记录。"), status("completed"));
  await expect(stop).toHaveCount(0);
  await expect(id("queue-trigger")).toBeHidden({ timeout: 12000 });
  await expect(input).toHaveValue(draft);
  const mutations = calls("queue.update");
  assert.deepEqual(
    mutations.map((x) => x.action),
    [
      "enqueue",
      "pause",
      "enqueue",
      "enqueue",
      "move",
      "move",
      "move",
      "edit",
      "remove",
      "resume",
    ],
  );
  assert.equal(
    new Set(mutations.map((x) => x.operationId)).size,
    mutations.length,
  );
  assert.ok(
    mutations.every(
      (x) =>
        x.workspaceId === stream.workspaceId &&
        x.sessionId === fixture.sessions[0].id,
    ),
  );
  assert.deepEqual(calls("turn.abort"), []);
  result.queueActions = mutations.map((x) => x.action);
  result.dispatched = stream.dispatched.map((x) => x.prompt);
}

async function taskQueueConflict(ctx) {
  const { id, calls, input, shot, stream, result } = ctx;
  const initial = "检查两组数据。";
  const local = "按样本来源分组。";
  const other = "先去除重复样本。";
  const next = "之后对比观察周期。";
  const a = await enqueue(ctx, initial);
  await enqueue(ctx, other);
  await input.fill(next);
  await id("queue-trigger").tap();
  await id("queue-edit-" + a).tap();
  await id("queue-input").fill(local);
  const before = calls("queue.list").length;
  // A second authorized phone may remove tasks, but only the owner may edit.
  stream.raceNextUpdate({ action: "remove", id: a });
  await id("queue-save").tap();
  await expect.poll(() => calls("queue.list").length).toBeGreaterThan(before);
  await expect(id("queue-input")).toHaveValue(local);
  await expect(id("queue-save")).toBeDisabled();
  await expect(id("queue-cancel")).toBeEnabled();
  await shot("conflict");
  await id("queue-cancel").tap();
  await expect(id("queue-sheet")).toContainText(other);
  await expect(id("queue-sheet")).not.toContainText(initial);
  await id("queue-close").tap();
  await expect(id("queue-sheet")).toBeHidden();
  await expect(input).toHaveValue(next);
  assert.deepEqual(
    (await stream.state()).items.map((x) => x.prompt),
    [other],
  );
  assert.deepEqual(
    calls("queue.update").map((x) => x.action),
    ["enqueue", "enqueue", "edit"],
  );
  assert.deepEqual(stream.dispatched, []);
  result.reloadedWithoutReplay = true;
}

const queueModel = { providerId: "qa", modelId: "study" };
function withQueuedPermissions(record, send) {
  const stream = createQueuedStream(record, send);
  const caps = stream.rpc["capabilities.get"];
  stream.rpc["capabilities.get"] = () => ({ ...caps(), ...restrictedModes });
  stream.rpc["model.list"] = () => ({
    models: [
      { ...queueModel, modelName: "研究模型", providerName: "本地测试" },
    ],
  });
  return stream;
}

async function taskQueueInterrupted(ctx) {
  const { id, button, calls, input, stop, stream, fixture, result, shot } = ctx;
  await button("选择模型：跟随电脑").tap();
  await button("本地测试 · 研究模型").tap();
  await expect(button("选择模型：研究模型")).toBeEnabled();
  await id("permission-trigger").tap();
  await id("permission-plan").tap();
  await expect(id("permission-sheet")).toBeHidden();
  await input.fill("只整理研究计划，暂不执行。");
  await button("发送任务").tap();
  await expect(stop).toBeEnabled();
  assert.equal(calls("turn.send")[0].permissionMode, "plan");
  assert.deepEqual(calls("turn.send")[0].model, queueModel);
  const active = stream.runId;
  const next = "列出补充的统计方案。";
  await enqueue(ctx, next);
  assert.equal(calls("queue.update")[0].permissionMode, "plan");
  assert.deepEqual(calls("queue.update")[0].model, queueModel);
  const draft = "等待下次检查。";
  await input.fill(draft);
  await stop.tap();
  await expect(stop).toHaveCount(0);
  assert.deepEqual(calls("turn.abort"), [
    {
      workspaceId: stream.workspaceId,
      sessionId: fixture.sessions[0].id,
      expectedRunId: active,
    },
  ]);
  await expect(id("queue-resume")).toBeEnabled({ timeout: 12000 });
  const state = await stream.state();
  assert.equal(state.paused, true);
  assert.equal(state.items[0].permissionMode, "plan");
  assert.deepEqual(stream.dispatched, []);
  await expect(id("queue-trigger")).toContainText("中断");
  await shot("paused");
  // Changing permissions and model for a new draft cannot change a queued turn.
  await id("permission-trigger").tap();
  await id("permission-ask").tap();
  await expect(id("permission-trigger")).toContainText("询问模式");
  await button("选择模型：研究模型").tap();
  await button("跟随电脑模型").tap();
  await expect(button("选择模型：跟随电脑")).toBeEnabled();
  await id("queue-resume").tap();
  await expect(stop).toBeEnabled();
  assert.equal(stream.dispatched.length, 1);
  assert.equal(stream.dispatched[0].prompt, next);
  assert.equal(stream.dispatched[0].remotePermissionMode, "plan");
  assert.deepEqual(stream.dispatched[0].model, queueModel);
  assert.notEqual(stream.runId, active);
  await stream.publish(delta("补充方案已列出。"), status("completed"));
  await expect(stop).toHaveCount(0);
  await expect(id("queue-trigger")).toBeHidden({ timeout: 12000 });
  await expect(input).toHaveValue(draft);
  await expect(id("permission-trigger")).toContainText("询问模式");
  assert.equal(calls("turn.send").length, 1);
  result.dispatchedPermission = stream.dispatched[0].remotePermissionMode;
  result.dispatchedModel = stream.dispatched[0].model;
}

async function taskQueueSendNow(ctx) {
  const { id, calls, input, stream, fixture, result, stop, shot, page } = ctx;
  const original = stream.runId;
  const firstPrompt = "稍后归档统计结果。";
  const priority = "先核对分层依据。";
  const draft = "保留这段草稿。";
  await enqueue(ctx, firstPrompt);
  const selected = await enqueue(ctx, priority);
  await input.fill(draft);
  await page.setViewportSize({ width: 320, height: 568 });
  await id("queue-trigger").tap();
  const sheet = id("queue-sheet");
  const now = id("queue-now-" + selected);
  const confirm = id("queue-confirm-now");
  await expect(sheet).toBeInViewport({ ratio: 1 });
  await expect(now).toBeEnabled();
  await expect(now).toBeInViewport({ ratio: 1 });
  await shot("options-320");
  await now.tap();
  await expect(sheet).toContainText(priority);
  await expect(sheet).toContainText("不会撤销");
  await expect(confirm).toBeEnabled();
  await expect(confirm).toBeInViewport({ ratio: 1 });
  await shot("confirm-320");
  await id("queue-cancel").tap();
  await expect(now).toBeEnabled();
  assert.equal(calls("queue.update").length, 2);
  assert.equal(stream.runId, original);
  assert.deepEqual(stream.interrupts, []);
  // A new desktop turn invalidates the confirmation for the previous one.
  await now.tap();
  await expect(confirm).toBeEnabled();
  await stream.publish(
    delta("本轮核对已完成。"),
    status("completed"),
    stream.begin("电脑已启动另一轮检查。"),
    status("thinking"),
  );
  await expect(confirm).toBeDisabled();
  await expect(sheet).toContainText("重新选择");
  await shot("changed-320");
  await id("queue-cancel").tap();
  await expect(now).toBeEnabled();
  assert.equal(calls("queue.update").length, 2);
  assert.deepEqual(stream.interrupts, []);
  const active = stream.runId;
  assert.notEqual(active, original);
  await now.tap();
  await confirm.tap();
  await expect
    .poll(() => stream.dispatched.map((x) => x.prompt))
    .toEqual([priority]);
  const scope = {
    sessionId: fixture.sessions[0].id,
    workspaceId: stream.workspaceId,
    expectedRunId: active,
    confirmed: true,
  };
  assert.deepEqual(stream.interrupts, [scope]);
  assert.notEqual(stream.runId, active);
  assert.equal(stream.dispatched[0].remoteCommandId, selected);
  assert.deepEqual(stream.dispatched[0].queuePredecessor, {
    hostEpoch: "qa-stream",
    lastRunId: active,
  });
  const mutations = calls("queue.update");
  assert.deepEqual(
    mutations.map((x) => x.action),
    ["enqueue", "enqueue", "interrupt"],
  );
  assert.deepEqual(mutations[2], {
    ...scope,
    action: "interrupt",
    id: selected,
    revision: mutations[1].revision + 1,
    operationId: mutations[2].operationId,
  });
  await expect(confirm).toBeHidden();
  if (await sheet.isVisible()) {
    await expect(sheet).not.toContainText(priority);
    await expect(sheet).toContainText(firstPrompt);
    await id("queue-close").tap();
  }
  await expect(id("queue-trigger")).toContainText(firstPrompt);
  await expect(input).toHaveValue(draft);
  await expect(stop).toBeEnabled();
  await stream.publish(delta("分层依据已核对。"), status("completed"));
  await expect
    .poll(() => stream.dispatched.map((x) => x.prompt))
    .toEqual([priority, firstPrompt]);
  await stream.publish(delta("归档完成。"), status("completed"));
  await expect(stop).toHaveCount(0);
  await expect(id("queue-trigger")).toBeHidden({ timeout: 12000 });
  await expect(input).toHaveValue(draft);
  assert.deepEqual(calls("turn.abort"), []);
  result.interrupts = stream.interrupts;
  result.dispatched = stream.dispatched.map((x) => x.prompt);
}

try {
  const only = process.env.NEXUS_STREAM_CASES?.split(",");
  for (const [test, options] of [
    [revealAndTool],
    ...(only?.includes("referenceTurn") ? [[referenceTurn]]:[]),
    [scroll],
    [approvals],
    [reconnect],
    [gap],
    [interruptedPress],
    [missingFinal],
    [permissionLegacy],
    [permissionScope, { startTurn: false, createStream: withRestrictedModes }],
    [permissionModes, { startTurn: false, createStream: withPermissionModes }],
    [
      permissionRevoked,
      { startTurn: false, createStream: withPermissionModes },
    ],
    [planReview, { createStream: withReviewPlans }],
    [planLegacy],
    [taskQueue, { createStream: createQueuedStream }],
    [taskQueueConflict, { createStream: createQueuedStream }],
    [taskQueueSendNow, { createStream: createQueuedStream }],
    [
      taskQueueInterrupted,
      { startTurn: false, createStream: withQueuedPermissions },
    ],
  ])
    if (!only || only.includes(test.name))
      await scenario(test.name, test, options);
  assert.ok(Object.keys(report.cases).length);
  report.passed = Object.values(report.cases).every((test) => test.passed);
  if (!report.passed) process.exitCode = 1;
} finally {
  await browser.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await writeFile(
    path.join(evidence, "browser.json"),
    JSON.stringify(report, null, 2),
  );
  console.log(JSON.stringify(report, null, 2));
}
