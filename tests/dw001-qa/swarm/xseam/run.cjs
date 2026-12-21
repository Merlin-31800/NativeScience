const fs = require("node:fs"),
  assert = require("node:assert/strict");
const { chromium } = require("playwright"),
  zip = require("jszip");
const { createCanvas, loadImage } = require("@napi-rs/canvas");
const { build, sha } = require("../updesk/build.cjs");
const { render, localFiles, out } = require("../vtable/run.cjs");
async function fixture(explicit) {
  const z = await zip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/format.docx"),
  );
  const f = "word/document.xml",
    xml = await z.file(f).async("string");
  const p = (t) =>
    '<w:p><w:pPr><w:spacing w:after="240"/></w:pPr><w:r><w:rPr>' +
    (explicit
      ? '<w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:eastAsia="SimSun"/>'
      : "") +
    '<w:sz w:val="32"/></w:rPr><w:t>' +
    t +
    "</w:t></w:r></w:p>";
  const tc = (t) =>
    '<w:tc><w:tcPr><w:tcW w:w="3900" w:type="dxa"/></w:tcPr>' +
    p(t) +
    "</w:tc>";
  const table =
    '<w:tbl><w:tblPr><w:tblW w:w="7800" w:type="dxa"/><w:tblLayout w:type="fixed"/></w:tblPr><w:tblGrid><w:gridCol w:w="3900"/><w:gridCol w:w="3900"/></w:tblGrid><w:tr>' +
    tc("表格A值92次") +
    tc("样品B值65次") +
    "</w:tr></w:tbl>";
  z.file(
    f,
    xml.replace(
      /<w:body>[\s\S]*<\/w:body>/,
      "<w:body>" +
        p("甲A乙B丙1丁2戊") +
        p("正文测量A试剂有效率99点5数据".repeat(5)) +
        table +
        p("末段M校验6次") +
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:left="1440" w:right="1440" w:top="1440" w:bottom="1440"/></w:sectPr></w:body>',
    ),
    { date: new Date(2000, 0, 1) },
  );
  return z.generateAsync({ type: "nodebuffer" });
}
function state() {
  const el = document.querySelector(".doc-page"),
    pm = el.editor;
  const r = el.getBoundingClientRect(),
    s = pm.state.selection,
    sc = el.closest(".editor-scroll").getBoundingClientRect();
  // Measure gaps from adjacent glyphs independently of the extension's decorations.
  const gaps = [];
  for (const p of el.querySelectorAll("p")) {
    const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT),
      rng = document.createRange();
    let before = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      for (let i = 0; i < node.length; i++) {
        rng.setStart(node, i);
        rng.setEnd(node, i + 1);
        const g = rng.getBoundingClientRect();
        if (
          before &&
          g.left > before.right + 1 &&
          Math.abs(g.top - before.top) < 10
        )
          gaps.push({
            left: before.right,
            right: g.left,
            top: g.top,
            bottom: g.bottom,
          });
        before = g;
      }
    }
  }
  const seams = [...document.querySelectorAll(".go-selection-seam")].map(
    (t) => {
      const b = t.getBoundingClientRect();
      return {
        atGap: gaps.some((g) =>
          ["left", "right", "top", "bottom"].every(
            (n) => Math.abs(b[n] - g[n]) < 0.1,
          ),
        ),
        x: b.x - r.x,
        y: b.y - r.y,
        w: b.width,
        h: b.height,
        cx: Math.floor(b.x + b.width / 2),
        cy: Math.floor(b.y + b.height / 2),
        color: getComputedStyle(t).backgroundColor,
        inside:
          b.top >= sc.top &&
          b.bottom <= sc.bottom &&
          b.left >= sc.left &&
          b.right <= sc.right,
      };
    },
  );
  return {
    focus: document.activeElement === el,
    undo: pm.can().undo(),
    redo: pm.can().redo(),
    doc: JSON.stringify(pm.getJSON()),
    from: s.from,
    to: s.to,
    back: s.anchor > s.head,
    selected: pm.state.doc.textBetween(s.from, s.to, " "),
    cells: el.querySelectorAll(".selectedCell").length,
    seams,
  };
}
async function test(page, side) {
  const data = {},
    start = await page.evaluate(state);
  const save = async (k) => {
    await page.waitForTimeout(190);
    const row = await page.evaluate(state);
    assert(row.doc === start.doc, "PM mutated " + k);
    assert.equal(row.undo, false);
    assert.equal(row.redo, false);
    delete row.doc;
    const shot = await page.screenshot({
      path: out + "/" + side + "-" + k + ".png",
    });
    const png = await loadImage(shot);
    const ctx = createCanvas(png.width, png.height).getContext("2d");
    ctx.drawImage(png, 0, 0);
    for (const m of row.seams)
      m.rgb = [...ctx.getImageData(m.cx, m.cy, 1, 1).data].slice(0, 3);
    console.log(
      side,
      k,
      row.seams.length,
      row.focus,
      row.from,
      row.to,
      row.cells,
      row.seams[0]?.rgb,
    );
    data[k] = row;
  };
  const click = async (sel) => {
    await page
      .locator(sel)
      .first()
      .click({ position: { x: 25, y: 10 } });
    await page.waitForTimeout(150);
  };
  const key = (k) => page.keyboard.press(k);
  await click(".doc-page > p");
  await key("Home");
  await key("Shift+End");
  await save("forward");
  await key("End");
  await key("Shift+Home");
  await save("reverse");
  await key("Home");
  await key("ArrowRight");
  await key("Shift+End");
  await save("edge");
  await key("Home");
  for (let i = 0; i < 34; i++) await key("Shift+ArrowRight");
  await save("lines");
  await click(".doc-page td p");
  await key("Home");
  await key("Shift+End");
  await save("celltext");
  await key("ArrowRight");
  await page.waitForTimeout(200);
  const [a, b] = await page
    .locator(".doc-page td")
    .evaluateAll((list) =>
      list.map((el) => el.getBoundingClientRect().toJSON()),
    );
  await page.mouse.move(a.x + 22, a.y + 13);
  await page.mouse.down();
  await page.mouse.move(b.x + 25, b.y + 13, { steps: 12 });
  await page.mouse.up();
  await save("drag");
  await key("ArrowRight");
  await page.waitForTimeout(220);
  await click(".doc-page td p");
  await key("Home");
  await page.waitForTimeout(150);
  await page.keyboard.down("Shift");
  await page.mouse.click(b.x + 30, b.y + 18);
  await page.keyboard.up("Shift");
  await save("cells");
  await click(".doc-page > p");
  await key("Control+a");
  await save("all");
  await page.emulateMedia({ media: "print" });
  data.printVisible = await page.locator(".go-selection-seam:visible").count();
  await page.emulateMedia({ media: "screen" });
  await page.evaluate(() => document.activeElement.blur());
  await save("blur");
  await click(".doc-page > p");
  await key("Home");
  await save("empty");
  await page.mouse.move(a.x + 22, a.y + 13);
  await page.mouse.down();
  await page.mouse.move(b.x + 25, b.y + 13, { steps: 12 });
  await page.mouse.up();
  await page.waitForTimeout(150);
  await page.keyboard.type("X");
  await page.waitForTimeout(200);
  data.replaced = await page.locator(".doc-page td").allInnerTexts();
  await key("Control+z");
  await page.waitForTimeout(200);
  const after = await page.evaluate(state);
  assert.equal(after.undo, false);
  assert.equal(after.redo, true);
  assert(after.doc === start.doc, "undo changed table");
  data.undoRestored = true;
  await page.evaluate(() =>
    document.querySelector(".doc-page").editor.setEditable(false, false),
  );
  await key("Delete");
  await page.waitForTimeout(120);
  const ro = await page.evaluate(state);
  assert.equal(ro.doc === start.doc, true, "read-only changed table");
  assert.equal(ro.undo, false);
  data.readOnly = await page.evaluate(
    () => !document.querySelector(".doc-page").editor.view.editable,
  );
  assert.equal(data.readOnly, true);
  console.log(side, "replaced", data.replaced);
  return data;
}
async function main() {
  console.log(out);
  const { files, meta } = await build(),
    local = await localFiles(files["index.html"]);
  const br = await chromium.launch({ channel: "chrome", headless: true });
  try {
    for (const mode of ["default", "explicit"]) {
      const bytes = await fixture(mode === "explicit");
      const report = {
        source: meta.rev,
        input: sha(bytes),
        browser: br.version(),
        layoutDifferences: {},
      };
      for (const side of ["up", "local"]) {
        const isLocal = side === "local";
        const r = await render(
          br,
          isLocal ? local : files,
          isLocal,
          bytes,
          mode,
          {
            height: 1040,
            inspect: async (page) => {
              report[side] = await test(page, mode + "-" + side);
            },
          },
        );
        report[side + "Ms"] = r.visibleMs;
      }
      assert.equal(
        sha(fs.readFileSync(out + "/" + mode + ".docx")),
        report.input,
      );
      try {
        for (const k of [
          "forward",
          "reverse",
          "edge",
          "lines",
          "celltext",
          "drag",
          "cells",
          "all",
          "blur",
          "empty",
        ]) {
          const a = report.up[k],
            b = report.local[k];
          for (const prop of [
            "focus",
            "from",
            "to",
            "back",
            "selected",
            "cells",
          ])
            assert.equal(b[prop], a[prop], k + ": " + prop);
          assert.equal(b.seams.length, a.seams.length, k);
          b.seams.forEach((r, i) => {
            const u = a.seams[i];
            assert(r.inside && r.w <= 24 && r.w > 0);
            assert.deepEqual(r.rgb, u.rgb);
            assert.equal(r.color, u.color);
            assert(
              r.atGap && u.atGap,
              k + " seam " + i + " not aligned with surrounding glyphs",
            );
            for (const n of ["x", "y", "w", "h"]) {
              const delta = Math.abs(r[n] - u[n]);
              if (delta > 2) {
                const diff = (report.layoutDifferences[k] ??= {});
                diff[n] = Math.max(diff[n] || 0, delta);
              }
            }
          });
        }
        assert.deepEqual(report.local.replaced, report.up.replaced);
        assert.equal(report.local.replaced.length, 2);
        assert(report.local.replaced[0].includes("X"));
        assert(
          report.local.drag.seams.length > 0 && report.local.drag.cells === 0,
        );
        assert.equal(report.local.printVisible, 0);
        assert(
          report.local.forward.seams.length > 0 && report.local.reverse.back,
        );
        assert(
          report.local.edge.seams.length < report.local.forward.seams.length,
        );
        assert(
          report.local.lines.seams.length > report.local.forward.seams.length &&
            report.local.celltext.seams.length > 0,
        );
        assert.equal(report.local.cells.cells, 2);
        for (const k of ["cells", "blur", "empty"])
          assert.equal(report.local[k].seams.length, 0);
        assert.equal(report.local.blur.focus, false);
        assert.equal(report.local.empty.focus, true);
      } finally {
        fs.writeFileSync(
          out + "/" + mode + "-seams.json",
          JSON.stringify(report, null, 2),
        );
      }
      console.log(mode, "open ms", report.upMs, report.localMs);
      if (Object.keys(report.layoutDifferences).length) {
        console.warn(
          "Open font/layout differences > 2px",
          report.layoutDifferences,
        );
        if (process.argv.includes("--strict-layout")) process.exitCode = 1;
      }
    }
  } finally {
    await br.close();
  }
}
main().catch((e) => {
  console.error(e.stack);
  process.exitCode = 1;
});
