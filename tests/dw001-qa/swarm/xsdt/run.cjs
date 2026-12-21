// DW-001 supplemental 31/32. Fixed offline Docs renderer and real local storage.
const { localFiles, render, out } = require("../vtable/run.cjs");
const { build, sha } = require("../updesk/build.cjs");
const { chromium } = require("playwright");
const JSZip = require("jszip");
const fs = require("node:fs");
const assert = require("node:assert/strict");
const key = "word/document.xml";
const para = (text) => "<w:p><w:r><w:t>" + text + "</w:t></w:r></w:p>";
const frame = (id, name, content) =>
  "<w:sdt><w:sdtPr><w:alias w:val='" +
  name +
  "'/><w:tag w:val='tag" +
  id +
  "'/><w:id w:val=\"" +
  id +
  '"/><w:richText/></w:sdtPr><w:sdtContent>' +
  content +
  "</w:sdtContent></w:sdt>";
const box = (on, id, custom) =>
  '<w:sdt><w:sdtPr><w:id w:val="' +
  id +
  '"/><w14:checkbox><w14:checked w14:val="' +
  (on ? "1" : "0") +
  '"/>' +
  (custom
    ? '<w14:checkedState w14:val="2605" w14:font="Segoe UI Symbol"/><w14:uncheckedState w14:val="2606" w14:font="Segoe UI Symbol"/>'
    : "") +
  '</w14:checkbox></w:sdtPr><w:sdtContent><w:r><w:rPr><w:rFonts w:ascii="Segoe UI Symbol" w:hAnsi="Segoe UI Symbol"/></w:rPr><w:t>' +
  (custom ? (on ? "★" : "☆") : on ? "☒" : "☐") +
  "</w:t></w:r></w:sdtContent></w:sdt>";
const table =
  '<w:tbl><w:tblPr><w:tblW w:w="6000" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="3000"/><w:gridCol w:w="3000"/></w:tblGrid><w:tr>' +
  ["甲项", "乙项"]
    .map(
      (t) =>
        '<w:tc><w:tcPr><w:tcW w:w="3000" w:type="dxa"/></w:tcPr>' +
        para(t) +
        "</w:tc>",
    )
    .join("") +
  "</w:tr></w:tbl>";
const blocks = frame(
  5,
  "调查结果",
  para("内容开始") + table + para("内容结束"),
);
const nested = (t) => frame(6, "外层", frame(7, "内层", para(t)));
async function fixture() {
  const zip = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/format.docx"),
  );
  let xml = await zip.file(key).async("string");
  if (!xml.includes("xmlns:w14="))
    xml = xml.replace(
      "<w:document ",
      '<w:document xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" ',
    );
  const checks = [0, 1, 2, 3]
    .map(
      (i) =>
        "<w:p><w:r><w:t>选项" +
        (i + 1) +
        "　</w:t></w:r>" +
        box(i % 2 === 1, i + 1, i >= 2) +
        "<w:r><w:t>　保留文字</w:t></w:r></w:p>",
    )
    .join("");
  const body =
    para("普通段落☐") +
    checks +
    blocks +
    para("控件之外") +
    nested("嵌套内容") +
    para("末段") +
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>';
  zip.file(
    key,
    xml.replace(
      /<w:body[^>]*>[\s\S]*?<\/w:body>/,
      "<w:body>" + body + "</w:body>",
    ),
    { date: new Date("2020-01-01T00:00:00Z") },
  );
  return zip.generateAsync({ type: "nodebuffer" });
}
const report = {};
const saveReport = () =>
  fs.writeFileSync(out + "/sdt.json", JSON.stringify(report, null, 2));
async function main() {
  console.log(out);
  const { files, meta } = await build(),
    own = await localFiles(files["index.html"]);
  const before = await fixture(),
    browser = await chromium.launch({ channel: "chrome", headless: true });
  report.input = sha(before);
  fs.writeFileSync(out + "/input.docx", before);
  report.upstream = meta.rev;
  const run = async (local, bytes, label) => {
    const id = (local ? "local" : "up") + "-" + label;
    const row = (report[id] = {});
    const options = {
      ready: ".doc-page [data-ctrl-checkbox]",
      inspect: async (page, s) => {
        const text = () =>
          page.locator(".doc-page [data-ctrl-checkbox]").allTextContents();
        row.visibleMs = s.visibleMs;
        row.geometry = await page
          .locator(".doc-page[contenteditable=true]")
          .first()
          .evaluate((root) => {
            const origin = root.getBoundingClientRect();
            const symbols = Array.from(
              root.querySelectorAll(".doc-sym-fb"),
              (el) => [el.textContent, getComputedStyle(el).fontFamily],
            );
            const blocks = Array.from(root.children, (el) => {
              const r = el.getBoundingClientRect();
              return [r.x - origin.x, r.y - origin.y, r.width, r.height];
            });
            const runs = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
            const range = document.createRange();
            const glyphs = [];
            while (runs.nextNode()) {
              const n = runs.currentNode;
              let i = 0;
              for (const ch of n.data) {
                range.setStart(n, i);
                i += ch.length;
                if (!ch.trim()) continue;
                range.setEnd(n, i);
                for (const r of range.getClientRects())
                  glyphs.push({
                    ch,
                    rect: [
                      r.x - origin.x,
                      r.y - origin.y + r.height / 2,
                      r.width,
                      r.height,
                    ],
                  });
              }
            }
            return { blocks, glyphs, symbols };
          });
        row.order = await page
          .locator(".doc-page > p,.doc-page > table")
          .evaluateAll((els) => els.map((el) => el.textContent.trim()));
        row.boxes = await text();
        if (label === "reopen")
          row.bold = await page
            .locator(".doc-page > p")
            .filter({ hasText: "嵌套内容" })
            .evaluate((p) => {
              const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
              while (walker.nextNode())
                if (walker.currentNode.data.includes("!"))
                  return getComputedStyle(walker.currentNode.parentElement)
                    .fontWeight;
            });
        row.glyphs = await page
          .locator(".doc-page [data-ctrl-checkbox]")
          .evaluateAll((els) =>
            els.map((el) => {
              const glyph = el.firstElementChild ?? el;
              const c = getComputedStyle(glyph),
                r = glyph.getBoundingClientRect(),
                origin = el.closest(".doc-page").getBoundingClientRect();
              return {
                font: c.fontFamily,
                size: c.fontSize,
                x: r.x - origin.x,
                y: r.y - origin.y,
                w: r.width,
                h: r.height,
              };
            }),
          );
        await page
          .locator(".doc-page > p")
          .filter({ hasText: "内容结束" })
          .click();
        row.chrome = await page
          .locator(".doc-page .has-sdt")
          .evaluateAll((els) =>
            els.map((el) => [
              el.textContent,
              el.getAttribute("data-sdt-alias"),
            ]),
          );
        await page.screenshot({ path: out + "/" + id + "-focus.png" });
        if (label === "first") {
          row.toggles = [];
          row.toggleMs = [];
          for (let i = 0; i < 4; i++) {
            const ctrl = page.locator(".doc-page [data-ctrl-checkbox]").nth(i);
            const start = performance.now();
            await ctrl.click();
            await page.waitForFunction(
              ([i, expected]) =>
                document.querySelectorAll(".doc-page [data-ctrl-checkbox]")[i]
                  ?.textContent === expected,
              [i, ["☒", "☐", "★", "☆"][i]],
              { timeout: 4000 },
            );
            row.toggleMs.push(performance.now() - start);
            row.toggles.push(await text());
          }
          await page
            .locator(".doc-page > p")
            .filter({ hasText: "嵌套内容" })
            .click();
          row.nested = await page
            .locator(".doc-page [data-sdt-alias]")
            .getAttribute("data-sdt-alias");
          await page.keyboard.press("End");
          await page.keyboard.press("Control+b");
          await page.keyboard.type("!");
          await page.screenshot({ path: out + "/" + id + "-edited.png" });
        }
        console.log(id, row.order, row.chrome, row.toggles?.at(-1), row.nested);
        saveReport();
      },
    };
    if (local && label === "first") options.edit = async () => {};
    await render(browser, local ? own : files, local, bytes, label, options);
  };
  try {
    await run(false, before, "first");
    await run(true, before, "first");
    const bytes = fs.readFileSync(out + "/first.docx");
    const xml = await (await JSZip.loadAsync(bytes)).file(key).async("string");
    fs.writeFileSync(out + "/saved.xml", xml);
    report.save = {
      blocks: xml.includes(blocks),
      nested:
        xml.includes(nested("").split("<w:p>")[0]) &&
        xml.includes("</w:p></w:sdtContent></w:sdt></w:sdtContent></w:sdt>"),
      states: [...xml.matchAll(/<w14:checked w14:val="(\d)"/g)].map(
        (m) => +m[1],
      ),
    };
    console.log("save", report.save);
    await run(false, bytes, "reopen");
    await run(true, bytes, "reopen");
    for (const label of ["first", "reopen"]) {
      const up = report["up-" + label],
        ours = report["local-" + label];
      for (const part of ["order", "boxes", "chrome", "toggles", "nested"])
        assert.deepEqual(ours[part], up[part], part);
      const start = label === "first";
      assert.equal(ours.chrome[0][1], "调查结果");
      if (start) assert.equal(ours.nested, "外层");
      else assert(+ours.bold >= 600 && ours.bold === up.bold);
      ours.glyphs.forEach((g, i) => {
        for (const k of ["font", "size", "x", "w", "h"])
          assert.equal(g[k], up.glyphs[i][k], k);
      });
      ours.deltaY = ours.glyphs.map((g, i) => g.y - up.glyphs[i].y);
      console.log(label, "glyph y delta px", ours.deltaY);
      const a = ours.geometry,
        b = up.geometry;
      assert.deepEqual(a.symbols, b.symbols);
      assert.equal(a.symbols.length, 5);
      assert.equal(a.blocks.length, b.blocks.length);
      assert.deepEqual(
        a.glyphs.map((g) => g.ch),
        b.glyphs.map((g) => g.ch),
      );
      const delta = (l, r) => l.map((v, i) => v - r[i]);
      const max = (rows) =>
        rows[0].map((_, k) => Math.max(...rows.map((r) => Math.abs(r[k]))));
      ours.blockDeltas = a.blocks.map((r, i) => delta(r, b.blocks[i]));
      ours.glyphDeltas = a.glyphs.map((g, i) =>
        delta(g.rect, b.glyphs[i].rect),
      );
      console.log(
        label,
        "max block and glyph deltas",
        max(ours.blockDeltas),
        max(ours.glyphDeltas),
      );
      assert(
        max(ours.blockDeltas).every((v) => v <= 1),
        "Block geometry exceeds 1px",
      );
      assert(
        max(ours.glyphDeltas)
          .slice(0, 3)
          .every((v) => v <= 1),
        "Text position or width exceeds 1px",
      );
      assert.deepEqual(
        ours.boxes,
        start ? ["☐", "☒", "☆", "★"] : ["☒", "☐", "★", "☆"],
      );
      assert.deepEqual(ours.order.slice(5), [
        "内容开始",
        "甲项乙项",
        "内容结束",
        "控件之外",
        start ? "嵌套内容" : "嵌套内容!",
        "末段",
      ]);
      if (start) assert.deepEqual(ours.toggles.at(-1), ["☒", "☐", "★", "☆"]);
    }
    assert.deepEqual(report.save, {
      blocks: true,
      nested: true,
      states: [1, 0, 1, 0],
    });
  } finally {
    saveReport();
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
