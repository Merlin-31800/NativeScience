// DW-001 · Multiple pages, selection, live editing and save/reopen in two offline renderers.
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
    .replaceAll(".tmp/updesk", ".tmp/xmulti/updesk")
    .replaceAll(".tmp/vtable", ".tmp/xmulti");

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
  const sc = document.querySelector(".editor-scroll");
  const grid = sc.querySelector(".doc-zoom");
  const outer = grid.getBoundingClientRect();
  const slots = [...grid.querySelectorAll(".mp-slot,.doc-live")]
    .filter((e) => grid.matches(".multipage"))
    .map((e) => {
      const r = e.getBoundingClientRect();
      return {
        shadow: getComputedStyle(e).boxShadow,
        live: e.matches(".doc-live"),
        index: e.dataset.page,
        x: r.x - outer.x,
        y: r.y - outer.y,
        w: r.width,
        h: r.height,
        title: e.matches(".mp-slot")
          ? e.querySelector("h1,p")?.textContent?.replace(/^[▼▶]/, "")
          : null,
      };
    })
    .sort((a, b) => a.y - b.y || a.x - b.x);
  return {
    slots,
    cropMarks: [...grid.querySelectorAll(".page-wrap")].map((el) =>
      ["::before", "::after"].every((pseudo) =>
        getComputedStyle(el, pseudo).backgroundImage.includes(
          "linear-gradient",
        ),
      ),
    ),
    zoom: Math.round(parseFloat(getComputedStyle(grid).zoom) * 100),
    scroll: sc.scrollTop,
    overflow: sc.scrollWidth - sc.clientWidth,
    current: slots.findIndex((s) => s.live) + 1,
    cols: slots.filter((s) => s.y === 0).length,
    heads: [
      ...grid.querySelectorAll(
        ".doc-live .doc-page > h1,.doc-live .doc-page > p",
      ),
    ]
      .filter((e) => e.textContent.includes("章 抽样"))
      .map((e) => e.textContent.replace(/^[▼▶]/, "")),
  };
}

const marker = "DWTEST";
const pick = (page) =>
  page
    .locator('.mp-slot[data-page="2"]')
    .click({ position: { x: 98, y: 104 } });
const click = (page, label) =>
  page.getByText(label, { exact: true }).first().click();
async function start(page) {
  // Enter the grid directly after opening. Do not move the caret first.
  await click(page, "视图");
}
async function main() {
  console.log(out);
  const { meta, files } = await build(),
    local = await localFiles(files["index.html"]),
    bytes = await fixture();
  fs.writeFileSync(out + "/original.docx", bytes);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const result = { input: sha(bytes), rev: meta.rev };
  const flush = () =>
    fs.writeFileSync(out + "/report.json", JSON.stringify(result, null, 2));
  try {
    for (const side of ["up", "local"]) {
      const rec = (result[side] = {});
      await render(
        browser,
        side === "up" ? files : local,
        side === "local",
        bytes,
        "grid",
        {
          ready: ".doc-page p",
          height: 900,
          inspect: async (page, s) => {
            rec.visibleMs = s.visibleMs;
            const save = async (name) => {
              await page.waitForTimeout(640);
              rec[name] = await page.evaluate(measure);
              await page.screenshot({
                path: out + "/" + side + "-" + name + ".png",
              });
              flush();
              const m = rec[name];
              console.log(
                side,
                name,
                m.cols,
                m.current,
                m.zoom,
                m.scroll,
                m.overflow,
              );
            };
            await start(page);
            await save("view");
            const begin = performance.now();
            await click(page, "多页");
            await page.locator('.mp-slot[data-page="2"] p').first().waitFor();
            rec.gridVisibleMs = performance.now() - begin;
            await save("multi");
            await pick(page);
            await save("pick");
            await page.keyboard.press("Control+End");
            await save("end");
            await page.keyboard.press("Control+Home");
            await save("home");
            for (const width of [1110, 1770, 1440]) {
              await page.setViewportSize({ width, height: 900 });
              await save("width" + width);
            }
            await click(page, "页宽");
            await save("single");
          },
          edit:
            side === "local"
              ? async (page) => {
                  await click(page, "多页");
                  await page
                    .locator('.mp-slot[data-page="2"] p')
                    .first()
                    .waitFor();
                  await pick(page);
                  await page.waitForTimeout(300);
                  await page.keyboard.press("End");
                  await page.keyboard.type(marker);
                  await page.waitForTimeout(500);
                  rec.edit = await page.evaluate(measure);
                  await page.screenshot({ path: out + "/local-edit.png" });
                  assert.equal(rec.edit.current, 2);
                }
              : undefined,
        },
      );
    }
    const saved = fs.readFileSync(out + "/grid.docx");
    result.saved = sha(saved);
    const xml = await (await JSZip.loadAsync(saved))
      .file("word/document.xml")
      .async("string");
    assert.equal(xml.split(marker).length, 2);
    for (const side of ["up", "local"]) {
      await render(
        browser,
        side === "up" ? files : local,
        side === "local",
        saved,
        "reopen",
        {
          ready: ".doc-page p",
          height: 900,
          inspect: async (page) => {
            await start(page);
            await click(page, "多页");
            await page
              .locator('.mp-slot[data-page="2"]')
              .getByText(marker, { exact: false })
              .first()
              .waitFor();
            await page.waitForTimeout(640);
            result[side].reopen = await page.evaluate(measure);
            await page.screenshot({ path: out + "/" + side + "-reopen.png" });
            flush();
          },
        },
      );
    }
    let maxDelta = 0;
    for (const [state, cols, current] of [
      ["view", 0, 0],
      ["multi", 2, 1],
      ["pick", 2, 2],
      ["end", 2, 4],
      ["home", 2, 1],
      ["width1110", 2, 1],
      ["width1770", 3, 1],
      ["width1440", 2, 1],
      ["single", 0, 0],
      ["reopen", 2, 1],
    ]) {
      const a = result.up[state],
        b = result.local[state];
      assert.deepEqual([a.cols, a.current], [cols, current], state);
      assert.equal(a.heads.length, 4);
      for (const k of ["cols", "current", "heads", "zoom", "overflow"])
        assert.deepEqual(b[k], a[k], state + " " + k);
      assert.equal(b.overflow, 0);
      if (cols) assert(Math.abs(a.scroll - b.scroll) <= 1, state + " scroll");
      assert.deepEqual(b.cropMarks, a.cropMarks, state + " cropMarks");
      assert(
        b.cropMarks.every(Boolean) && b.cropMarks.length === (cols ? 4 : 1),
      );
      assert(b.slots.every((s) => s.shadow !== "none"));
      assert.equal(b.slots.length, cols ? 4 : 0);
      if (state === "end") assert(b.scroll > 500 && a.scroll > 500);
      if (state === "home") assert.equal(b.scroll, 0);
      for (const [i, slot] of a.slots.entries()) {
        const ours = b.slots[i];
        for (const k of ["title", "live", "index", "shadow"])
          assert.equal(ours[k], slot[k], state + " " + i + " " + k);
        for (const k of ["x", "y", "w", "h"])
          maxDelta = Math.max(maxDelta, Math.abs(ours[k] - slot[k]));
      }
    }
    result.maxDelta = maxDelta;
    assert(maxDelta <= 1, "slot geometry differed by " + maxDelta + " px");
    result.pass = true;
    console.log(
      "PASS",
      maxDelta,
      result.up.gridVisibleMs,
      result.local.gridVisibleMs,
    );
  } finally {
    flush();
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
