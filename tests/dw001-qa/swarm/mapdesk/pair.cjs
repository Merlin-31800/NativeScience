// Same DOCX + same model tree, two offline editor bundles and real browser downloads.
// This comparison does not contain the Electron permission UI (run.cjs covers that separately).
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { bundle } = require("../../paired-tools.cjs");
const { validate } = require("./verify.cjs");
const test = require("./cases.cjs")[0];
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function render({ name, args, data }) {
  const a = window.app;
  const doc = await a.parseDocx(Uint8Array.from(data));
  const ed = new a.Editor({
    extensions: a.editorExtensions,
    content: a.blocksToPmDoc(doc.blocks, doc.sections),
  });
  ed.commands.setTextSelection({ from: 19, to: 31 });
  const { doc: before, selection } = ed.state;
  const excerpt = before.textBetween(selection.from, selection.to);
  const start = performance.now();
  const result = await a.executeTool(
    ed,
    { id: "mapdesk", name, input: args },
    { bullet: null, ordered: null },
  );
  if (result.isError || result.mutated || result.display?.kind !== "mindmap")
    throw Error(result.output);
  const clicks = [];
  const root = a.createRoot(document.getElementById("root"));
  root.render(
    React.createElement(a.MindMapCard, {
      tree: result.display.tree,
      onAsk: (label) => clicks.push(["ask", label]),
      onJumpBlock: (index) => clicks.push(["jump", index]),
    }),
  );
  await new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(resolve)),
  );
  window.check = () => ({
    clicks,
    unchanged:
      ed.state.doc.eq(before) &&
      ed.state.selection.eq(selection) &&
      !ed.can().undo(),
  });
  return {
    excerpt,
    tree: result.display.tree,
    output: result.output,
    renderMs: performance.now() - start,
  };
}

async function pair(browser, dir, before, local) {
  const side = local ? "local" : "up";
  const fixture = path.join(dir, side + ".docx");
  fs.writeFileSync(fixture, before, { flag: "wx" });
  const page = await browser.newPage({
    locale: "zh-CN",
    offline: true,
    acceptDownloads: true,
  });
  const errors = [];
  page.setDefaultTimeout(6000);
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/*", (r) => {
    errors.push(r.request().url());
    return r.abort();
  });
  await page.route(
    "https://fixture.invalid/",
    (r) =>
      r.fulfill({
        contentType: "text/html",
        body: '<!DOCTYPE html><html lang="zh-CN"><div id="root"></div></html>',
      }),
    { times: 1 },
  );
  await page.goto("https://fixture.invalid/");
  const code = await bundle(
    local,
    (r) =>
      "import * as React from 'react';window.React=React;export {createRoot} from 'react-dom/client';" +
      "export {parseDocx} from '@genoffice/docx-engine';" +
      "export {blocksToPmDoc} from './" +
      r +
      "/editor/convert';" +
      "export {MindMapCard} from './" +
      r +
      "/ai/MindMapCard';",
  );
  const script = await page.addScriptTag({ content: code });
  assert.equal(hash(await script.textContent()), hash(code));
  const css = local
    ? fs.readFileSync(
        "src/renderer/src/components/word/ai/mind-map.css",
        "utf8",
      )
    : fs
        .readFileSync(
          ".tmp/dw001-upstream-0688a850/source/apps/docs/src/renderer/styles.css",
          "utf8",
        )
        .split("/* ---- interactive mind map card")[1]
        .split("*/")
        .slice(1)
        .join("*/")
        .split("/* Row holding the typing indicator")[0];
  await page.addStyleTag({ content: css });
  const res = await page.evaluate(render, {
    name: test.name,
    args: test.args,
    data: [...fs.readFileSync(fixture)],
  });
  assert.equal(res.excerpt, "反应时间为 24 ms。");
  assert.deepEqual(res.tree, test.args.root);
  const branch = page.locator(
    '.ai-mindmap-node[aria-label="数值"] .ai-mindmap-toggle',
  );
  const nodes = page.locator(".ai-mindmap-node");
  assert.equal(await nodes.count(), 5);
  await branch.click();
  await page.waitForSelector(".ai-mindmap-node.collapsed");
  assert.equal(await nodes.count(), 3);
  await branch.press("Space");
  await page.waitForSelector('.ai-mindmap-node[aria-label="时间量"]');
  assert.equal(await nodes.count(), 5);
  await page.locator(".ai-mindmap-badge").click();
  await page.locator('.ai-mindmap-node[aria-label="时间量"]').press("Enter");
  const dims = () =>
    page
      .locator(".ai-mindmap-canvas svg")
      .evaluate((s) => [s.width.baseVal.value, s.height.baseVal.value]);
  const vertical = await dims();
  await page.locator(".ai-mindmap-layout-btn").click();
  await page.waitForFunction(
    () =>
      document.querySelector(".ai-mindmap-canvas svg").width.baseVal.value >
      500,
  );
  const horizontal = await dims();
  assert.deepEqual(vertical, [374, 276]);
  assert.deepEqual(horizontal, [1030, 54]);
  const prefix = path.join(dir, side);
  for (const [index, suffix] of [
    [3, "svg"],
    [2, "png"],
  ]) {
    const [file] = await Promise.all([
      page.waitForEvent("download"),
      page.locator(".ai-mindmap-btn").nth(index).click(),
    ]);
    assert.equal(file.suggestedFilename(), "mindmap." + suffix);
    await file.saveAs(prefix + "." + suffix);
    assert.equal(await file.failure(), null);
  }
  const check = await page.evaluate(() => window.check());
  assert.deepEqual(check, {
    clicks: [
      ["jump", 0],
      ["ask", "时间量"],
    ],
    unchanged: true,
  });
  assert.deepEqual(errors, []);
  await page.close();
  const after = fs.readFileSync(fixture);
  await test.verify({ before, after, output: res.output, side });
  return {
    ...res,
    vertical,
    horizontal,
    check,
    exports: await validate(prefix, horizontal, browser),
    bundle: hash(code),
  };
}

async function main() {
  fs.mkdirSync(".tmp/mapdesk", { recursive: true });
  const dir = fs.mkdtempSync(".tmp/mapdesk/run-");
  console.log(dir);
  const before = await test.seed();
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const up = await pair(browser, dir, before, false);
    const local = await pair(browser, dir, before, true);
    assert.deepEqual(local.exports, up.exports);
    assert.deepEqual(local.output, up.output);
    const report = {
      up,
      local,
      sha: hash(before),
      browser: browser.version(),
      args: test.args,
    };
    fs.writeFileSync(
      path.join(dir, "pair.json"),
      JSON.stringify(report, null, 2),
      { flag: "wx" },
    );
    console.log(up.renderMs, local.renderMs, local.exports);
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
