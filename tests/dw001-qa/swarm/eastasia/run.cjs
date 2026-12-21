// Offline Chromium, production paragraph DOM, stylesheets and flow measurement.
const fs = require("node:fs");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { chromium } = require("playwright");
const { bundle } = require("../../paired-tools.cjs");

function run() {
  const { Editor, editorExtensions, measureBlocks } = window.app;
  const mount = document.querySelector("#mount");
  const para = (text, multiple = 1, attrs = {}) => ({
    type: "docParagraph",
    attrs: { lineRule: "auto", lineRawTwips: multiple * 240, ...attrs },
    content: [{ type: "text", text }],
  });
  const content = [
    para("测量结果 0，重复三次。"),
    para("测量结果 1，重复三次。", 1.5),
    para("段落内换行测试".repeat(12), 2),
    para("Plain"),
    para("文字", 1, { lineRule: "exact", lineRawTwips: 400 }),
    para("家庭", 1.5),
    para("初稿", 1.5),
    para("Latin", 1.5),
  ];
  content[5].content.push({
    type: "docInlineImage",
    attrs: { wrap: "front", widthPx: 12, heightPx: 12 },
  });
  const editor = new Editor({
    element: mount,
    extensions: editorExtensions,
    content: { type: "doc", content },
  });
  const pm = editor.view.dom;
  const p = [...pm.children];
  const origin = pm.getBoundingClientRect().top;
  const rows = p.map((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return {
      text: el.textContent,
      ea: el.classList.contains("doc-ea-strut"),
      gap: el.style.getPropertyValue("--doc-lead-gap"),
      top: el.getBoundingClientRect().top - origin,
      ink: range.getBoundingClientRect().top - origin,
      height: el.getBoundingClientRect().height,
      shift: parseFloat(getComputedStyle(el).top) || 0,
      anchor: el.classList.contains("doc-anchor-origin"),
    };
  });
  const flow = measureBlocks(pm, origin, 1).blocks.map((b) => [
    b.top,
    b.height,
  ]);
  const picture = p[5].querySelector("img");
  const position = () => [
    picture.getBoundingClientRect().x,
    picture.getBoundingClientRect().y,
  ];
  const before = position();
  p[5].style.setProperty("--doc-line-mult", "1");
  const after = position();
  p[5].style.setProperty("--doc-line-mult", "1.5");
  const html = editor.getHTML();
  const last = editor.state.doc.content.size - 1;
  editor.view.dispatch(editor.state.tr.insertText("汉字", last));
  const edited = {
    ea: pm.lastElementChild.classList.contains("doc-ea-strut"),
    gap: pm.lastElementChild.style.getPropertyValue("--doc-lead-gap"),
    shift: parseFloat(getComputedStyle(pm.lastElementChild).top) || 0,
  };
  window.editor = editor;
  return { rows, flow, html, edited, before, after };
}
function longDoc() {
  const { Editor, editorExtensions, measureBlocks, computePageSlices } =
    window.app;
  const el = document.querySelector("#mount");
  window.editor.destroy();
  const editor = new Editor({
    element: el,
    extensions: editorExtensions,
    content: {
      type: "doc",
      content: Array.from({ length: 100 }, (_, i) => ({
        type: "docParagraph",
        attrs: { lineRule: "auto", lineRawTwips: 360 },
        content: [{ type: "text", text: "测量结果 " + i + "，重复三次。" }],
      })),
    },
  });
  const pm = editor.view.dom;
  const gap = pm.firstElementChild.style.getPropertyValue("--doc-lead-gap");
  const html = editor.getHTML();
  const probe = () => {
    const origin = pm.getBoundingClientRect().top;
    const measured = measureBlocks(pm, origin, 1);
    return [357, 360, 361].map((limit) =>
      computePageSlices(measured.blocks, limit, measured.totalHeight).map(
        (s) => s.start,
      ),
    );
  };
  const pages = probe();
  const durations = [];
  for (let i = 0; i < 10; i++) {
    const start = performance.now();
    probe();
    durations.push(performance.now() - start);
  }
  pm.style.setProperty("--doc-grid-single-mult", "1");
  pm.style.setProperty("--doc-lead-grid", "1");
  const unshifted = probe();
  const grid = pm.firstElementChild;
  grid.style.setProperty("--doc-grid-single-mult", "1");
  grid.style.setProperty("--doc-lead-grid", "1");
  const shift = parseFloat(getComputedStyle(grid).top) || 0;
  editor.destroy();
  return { gap, html, pages, durations, shift, unshifted };
}
async function main() {
  fs.mkdirSync(".tmp/eastasia", { recursive: true });
  const dir = fs.mkdtempSync(".tmp/eastasia/run-");
  console.log(dir);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const sides = [];
    for (const local of [false, true]) {
      const code = await bundle(
        local,
        (root) =>
          "export {measureBlocks} from './" +
          root +
          "/pagination-measure';export {computePageSlices} from './" +
          root +
          "/pagination-slices';",
      );
      const base = local
        ? "src/renderer/src/components/word"
        : ".tmp/dw001-upstream-0688a850/source/apps/docs/src/renderer";
      const css = fs.readFileSync(base + "/styles.css", "utf8");
      const page = await browser.newPage({ locale: "zh-CN", offline: true });
      await page.route("**/*", (r) => r.abort());
      await page.route("https://fixture.invalid/", (r) =>
        r.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
      );
      await page.goto("https://fixture.invalid/");
      await page.setContent(
        '<!doctype html><body><div class="doc-page"><div id="mount"></div></div></body>',
      );
      await page.addStyleTag({ content: css });
      await page.addStyleTag({
        content:
          ".doc-page { --doc-line-factor-cjk:1.5; width:360px; padding:0; } #mount p { margin:0; font:16px/1.5 SimSun; }",
      });
      await page.addScriptTag({ content: code });
      const result = await page.evaluate(run);
      const png = await page.locator("#mount").screenshot();
      const long = await page.evaluate(longDoc);
      console.log(
        long.pages.map((s) => s.slice(0, 3)),
        long.durations,
      );
      result.long = long;
      const label = local ? "local" : "up";
      fs.writeFileSync(dir + "/" + label + ".png", png);
      const hash = (x) => createHash("sha256").update(x).digest("hex");
      fs.writeFileSync(
        dir + "/" + label + ".json",
        JSON.stringify(
          { ...result, bundle: hash(code), css: hash(css), png: hash(png) },
          null,
          2,
        ),
      );
      console.log(
        label,
        result.rows.map((r) => [r.ea, r.gap, r.ink, r.shift, r.height]),
        result.flow,
        result.edited,
      );
      sides.push({ page, result });
    }
    const [up, local] = sides.map((s) => s.result);
    for (const i of [0, 1, 2, 3, 6])
      assert.deepEqual(local.rows[i], up.rows[i]);
    assert.equal(local.long.gap, "0px");
    assert.equal(local.long.shift, 0);
    assert.equal(local.long.html, up.long.html);
    assert.deepEqual(local.long.pages, up.long.pages);
    assert.deepEqual(local.long.unshifted, up.long.unshifted);
    // 360 is a boundary probe. Upstream uses the CSS top value rather than the
    // rounded layout offset, so ten 36px rows can miss an exact fit.
    assert.equal(Math.round(local.long.pages[0][1]), 324);
    assert.equal(Math.round(local.long.pages[2][1]), 360);
    assert.equal(local.long.unshifted[1][1], 360);
    assert.deepEqual(local.edited, up.edited);
    assert.deepEqual(local.flow.slice(0, 7), up.flow.slice(0, 7));
    assert.equal(local.rows[5].anchor, true);
    assert.deepEqual(local.before, local.after);
    assert.equal(local.rows[5].shift, 0);
    assert.equal(local.rows[4].shift, 0);
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
