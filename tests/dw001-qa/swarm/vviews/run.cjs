// Exercise display modes, rulers and navigation in two offline renderers. Keep every screenshot.
const fs = require("node:fs"),
  path = require("node:path"),
  assert = require("node:assert/strict");
const { chromium } = require("playwright");
const JSZip = require("jszip");
const { createRequire } = require("node:module");
const { compileFunction } = require("node:vm");
// Reuse the two existing renderer drivers with isolated evidence directories.
function scoped(entry) {
  const filename = require.resolve(entry);
  let source = fs
    .readFileSync(filename, "utf8")
    .replaceAll(".tmp/updesk", ".tmp/vviews/updesk")
    .replaceAll(".tmp/vtable", ".tmp/vviews");

  if (entry === "../vtable/run.cjs") {
    // The shared table driver takes a page-tall locator screenshot before
    // inspect(). Our 4-page document is taller than the window. Use only
    // viewport shots here so the capture cannot induce a fit-width resize.
    const start = source.indexOf(
      'await page\n      .locator(".doc-page")\n      .first()\n      .screenshot(',
    );
    const end = source.indexOf("if (inspect) await inspect(page, report);");
    assert(
      start > 0 && end > start,
      "check shared driver's screenshot boundary",
    );
    source = source.slice(0, start) + source.slice(end);
  }
  const mod = { exports: {} };
  compileFunction(source, ["module", "require", "__dirname"], { filename })(
    mod,
    createRequire(filename),
    path.dirname(filename),
  );
  return mod.exports;
}
const { localFiles, render, out } = scoped("../vtable/run.cjs");
const { build, sha } = scoped("../updesk/build.cjs");
async function fixture() {
  const zip = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/format.docx"),
  );
  const xml = await zip.file("word/document.xml").async("string");
  const ps = Array.from(
    { length: 4 },
    (_, i) =>
      '<w:p><w:pPr><w:pStyle w:val="Heading1"/>' +
      (i ? "<w:pageBreakBefore/>" : "") +
      '<w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>第' +
      (i + 1) +
      '章 抽样</w:t></w:r></w:p><w:p><w:pPr><w:pStyle w:val="Heading2"/><w:outlineLvl w:val="1"/></w:pPr><w:r><w:t>阶段 ' +
      (i + 1) +
      "</w:t></w:r></w:p>" +
      Array.from(
        { length: 9 },
        (_, k) =>
          "<w:p><w:r><w:t>结果 " +
          (i + 1) +
          "-" +
          (k + 1) +
          " 实验序号，重复测量并计算平均值。</w:t></w:r></w:p>",
      ).join(""),
  ).join("");
  zip.file(
    "word/document.xml",
    xml.replace(/<w:body>.*?<w:sectPr/s, "<w:body>" + ps + "<w:sectPr"),
    { date: new Date(Date.UTC(2001, 0, 1)), createFolders: false },
  );
  return zip.generateAsync({ type: "nodebuffer" });
}
function measure() {
  const one = (s) => document.querySelector(s),
    all = (s) => [...document.querySelectorAll(s)];
  const rect = (e) => {
    if (!e) return null;
    const { x, y, width, height } = e.getBoundingClientRect();
    return [x, y, width, height];
  };
  const sc = one(".editor-scroll"),
    page = one(".editor-scroll .doc-page");
  const anchor = [...page.querySelectorAll("p")].find((p) =>
    p.innerText.startsWith("结果 2-3"),
  );
  return {
    anchor: rect(anchor),
    classes: one(".doc-zoom").className,
    zoom: one(".zoom-value").textContent,
    paper: rect(page),
    rows: [...page.children]
      .filter((e) => e.innerText.includes("章 抽样"))
      .map((e) => [e.innerText, ...rect(e)]),
    text: page.innerText,
    sc: rect(sc),
    available: sc.clientWidth,
    scroll: [sc.scrollLeft, sc.scrollTop, sc.scrollWidth, sc.scrollHeight],
    ruler: rect(one(".ruler")),
    vruler: rect(one(".vruler")),
    nav: rect(one(".nav-pane")),
    headings: all(".nav-row-text,.nav-item").map((e) => e.innerText),
    thumbs: all(".nav-thumb").length,
    results: all(".nav-result").length,
    status: one(".status-left")?.innerText,
    editable: page.isContentEditable,
  };
}
async function main() {
  console.log(out);
  const { meta, files } = await build(),
    local = await localFiles(files["index.html"]),
    bytes = await fixture();
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const result = {
    browser: browser.version(),
    rev: meta.rev,
    input: sha(bytes),
  };
  try {
    for (const side of ["up", "local"]) {
      const rec = (result[side] = {});
      await render(
        browser,
        side === "local" ? local : files,
        side === "local",
        bytes,
        "views",
        {
          ready: ".doc-page p",
          height: 900,
          inspect: async (page, s) => {
            result[side + "ReadyMs"] = s.visibleMs;
            result[side + "InitialPaper"] = s.page;
            assert(
              Math.abs(s.page[2] - 11906 / 15) < 0.1,
              "initial A4 width at 100%",
            );
            const save = async (key) => {
              await page.waitForTimeout(420);
              rec[key] = await page.evaluate(measure);
              fs.writeFileSync(
                out + "/report.json",
                JSON.stringify(result, null, 2),
              );
              await page.screenshot({
                path: out + "/" + side + "-" + key + ".png",
              });
              console.log(
                side,
                key,
                rec[key].zoom,
                rec[key].status,
                rec[key].headings.length,
              );
            };
            await page
              .locator(".editor-scroll")
              .evaluate((e) => e.scrollTo(0, 0));
            await save("open");

            const pick = (label) =>
              page.getByText(label, { exact: true }).first().click();
            await pick("视图");
            const hit = async (label, key) => {
              await pick(label);
              await save(key);
            };
            await hit("标尺", "rulers");
            await page
              .locator(".editor-scroll")
              .evaluate((e) => (e.scrollTop = e.scrollHeight * 0.52));
            await save("scroll");
            await hit("导航窗格", "nav");
            await page.locator(".nav-row-text,.nav-item").last().click();
            await save("jump");
            if (await page.locator(".nav-search-input").count()) {
              await page.locator(".nav-twisty:not(.leaf)").first().click();
              await save("fold");
              await page.locator(".nav-search-input").fill("结果 2-3");
              await save("search");
              await page.locator(".nav-result").first().click();
              await save("result");
              await page.locator(".nav-search-input").fill("");
              await page.locator(".nav-tab").nth(1).click();
              await page.locator(".nav-thumb").nth(3).waitFor();
              await save("thumbs");
              await page.locator(".nav-thumb").first().click();
              await save("pick");
              const handle = await page
                .locator(".nav-pane-resizer")
                .boundingBox();
              await page.mouse.move(handle.x + 1, handle.y + 30);
              await page.mouse.down();
              await page.mouse.move(handle.x + 41, handle.y + 30, { steps: 5 });
              await page.mouse.up();
              await save("wider");
            }
            await page.locator(".nav-pane-close").click();
            await hit("整页", "whole");
            await page.setViewportSize({ width: 1250, height: 652 });
            await save("small");
            await page.setViewportSize({ width: 1440, height: 900 });
            await page.waitForTimeout(300);
            await hit("页宽", "width");
            await hit("标尺", "hide");
            await hit("Web 版式", "web");
            await hit("大纲", "outline");
            await hit(side === "up" ? "草稿" : "草稿视图", "draft");
            await hit("页面视图", "print");
            await hit("网格线", "grid");
            await hit("阅读视图", "read");
            await page.keyboard.press("Escape");
            await save("exit");
            await page.setViewportSize({ width: 543, height: 900 });
            await save("narrow");
            await page.setViewportSize({ width: 1440, height: 900 });
            await save("restored");
          },
        },
      );
    }

    const { up, local: ours } = result;
    assert.deepEqual(Object.keys(ours), Object.keys(up));
    for (const [key, ref] of Object.entries(up)) {
      const check = ours[key];
      const text = (t) => t.replace(/[▼⊖\s]/gu, "");
      assert.equal(text(check.text), text(ref.text), key + " visible text");
      assert.equal(check.editable, ref.editable, key + " editable");
      assert.equal(check.zoom, ref.zoom, key + " zoom");
      assert.deepEqual(check.nav, ref.nav, key + " pane");
      assert.deepEqual(check.headings, ref.headings, key + " headings");
      assert.equal(check.results, ref.results, key + " search");
      assert.equal(check.thumbs, ref.thumbs, key + " thumbnails");
    }
    for (const k of ["rulers", "nav", "scroll"]) {
      for (const id of ["ruler", "vruler"]) {
        assert(ours[k][id] && up[k][id]);
        assert(
          ours[k][id].every((n, i) => Math.abs(n - up[k][id][i]) <= 1),
          k + " " + id,
        );
      }
    }
    for (const x of [up, ours]) {
      assert.equal(x.open.zoom, "100%");
      assert(Math.abs(x.open.paper[2] - 11906 / 15) < 0.1);
      assert(
        x.narrow.paper[2] > 400 && x.narrow.paper[2] <= x.narrow.available,
      );
      assert(x.narrow.scroll[2] <= x.narrow.available);
      assert.equal(x.restored.zoom, x.hide.zoom);
      assert.equal(x.nav.headings.length, 8);
      assert.equal(x.fold.headings.length, 7);
      assert.equal(x.search.results, 1);
      assert.equal(x.thumbs.thumbs, 4);
      assert.equal(x.wider.nav[2], 272);
      assert.match(x.jump.status, /第 4 页/);
      assert.match(x.pick.status, /第 1 页/);
      assert(
        x.result.anchor[1] > x.result.sc[1] &&
          x.result.anchor[1] < x.result.sc[1] + x.result.sc[3],
        "search hit visible",
      );
      assert.equal(x.small.zoom, "39%");
      assert.equal(x.read.editable, false);
      assert.equal(x.exit.editable, true);
      assert(x.grid.classes.includes("show-grid"));
      for (const k of ["web", "outline", "draft", "print"])
        assert(x[k].classes.includes("view-" + k));
    }
    console.log("verified", Object.keys(ours).length);
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
