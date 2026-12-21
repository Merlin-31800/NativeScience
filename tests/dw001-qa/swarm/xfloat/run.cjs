const fs = require("node:fs"),
  assert = require("node:assert/strict"),
  JSZip = require("jszip");
const { chromium } = require("playwright");
const { build, sha } = require("../updesk/build.cjs"),
  { localFiles, out, render } = require("../vtable/run.cjs");
const doc = "word/document.xml";
const section = (landscape = false) =>
  '<w:sectPr><w:type w:val="nextPage"/><w:pgSz ' +
  (landscape
    ? 'w:h="11906" w:w="16838" w:orient="landscape"'
    : 'w:w="11906" w:h="16838"') +
  '/><w:pgMar w:left="1440" w:right="1440" w:top="1440" w:bottom="1440"/></w:sectPr>';
function para(text, opts = "", spacing = 'w:before="180" w:after="180"') {
  return (
    "<w:p><w:pPr><w:spacing " +
    spacing +
    "/>" +
    opts +
    "</w:pPr><w:r><w:t>" +
    text +
    "</w:t></w:r></w:p>"
  );
}
function table(side = "", width = 3150, percent = false) {
  const pos = side
    ? '<w:tblpPr w:horzAnchor="margin" w:vertAnchor="text" w:tblpXSpec="' +
      side +
      '" w:tblpY="0" w:leftFromText="150" w:rightFromText="150"/>'
    : "";
  const row = (data) =>
    "<w:tr>" +
    data
      .map(
        (t) =>
          '<w:tc><w:tcPr><w:tcW w:w="' +
          width / 3 +
          '" w:type="dxa"/></w:tcPr>' +
          para(t, "", 'w:before="0" w:after="0"') +
          "</w:tc>",
      )
      .join("") +
    "</w:tr>";
  const borders = ["top", "bottom", "left", "right", "insideH", "insideV"]
    .map((k) => "<w:" + k + ' w:val="single" w:sz="6" w:color="315471"/>')
    .join("");
  return (
    "<w:tbl><w:tblPr>" +
    pos +
    "<w:tblW " +
    (percent ? 'w:type="pct" w:w="5000"' : 'w:type="dxa" w:w="' + width + '"') +
    "/><w:tblBorders>" +
    borders +
    '</w:tblBorders><w:tblLayout w:type="fixed"/></w:tblPr><w:tblGrid>' +
    ('<w:gridCol w:w="' + width / 3 + '"/>').repeat(3) +
    "</w:tblGrid>" +
    row(["指标甲", "指标乙", "指标丙"]) +
    row([
      width > 6000 ? "测量列宽变化对中文连续文本折行位置的影响。" : "一",
      "结果值",
      "第三列",
    ]) +
    "</w:tbl>"
  );
}
const common = "浮动表格和正文在同一版面中的位置。";
function block(side, auto = false) {
  const spacing = auto
    ? 'w:beforeAutospacing="1" w:afterAutospacing="1"'
    : undefined;
  return (
    para("上段" + side, "", spacing) +
    table(side) +
    para(common.repeat(4), "", spacing)
  );
}
const variants = {
  spacing:
    block("left") +
    block("right") +
    block("") +
    block("left", true) +
    para("末段") +
    section(),
  sections:
    para("纵向") +
    table("", 11700) +
    table("", 7500, true) +
    para("分节", section()) +
    para("横向") +
    table("", 11700) +
    table("", 7500, true) +
    para("末段") +
    section(true),
  center:
    para("窄浮表") +
    table("center") +
    para(common.repeat(4)) +
    para("浮表") +
    table("center", 11100) +
    para(common.repeat(4)) +
    para("末段") +
    section(),
};
async function make(body) {
  const zip = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/format.docx"),
  );
  zip.file(
    doc,
    (await zip.file(doc).async("string")).replace(
      /<w:body>[\s\S]*<\/w:body>/,
      "<w:body>" + body + "</w:body>",
    ),
    { date: new Date(2024, 0, 1) },
  );
  return zip.generateAsync({ type: "nodebuffer" });
}
async function tables(bytes) {
  const xml = await (await JSZip.loadAsync(bytes)).file(doc).async("string");
  return xml.match(/<w:tbl>[\s\S]*?<\/w:tbl>/g);
}
function measure() {
  const root = document.querySelector(".doc-page");
  const origin = root.getBoundingClientRect();
  const bounds = (e) => {
    const b = e.getBoundingClientRect();
    return [b.x - origin.x, b.y - origin.y, b.width, b.height];
  };
  const rows = [...root.querySelectorAll(":scope > table,:scope > p")].map(
    (el) => {
      const style = getComputedStyle(el);
      const line = [];
      const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      while (walk.nextNode()) {
        if (!walk.currentNode.data.trim()) continue;
        const r = document.createRange();
        r.selectNodeContents(walk.currentNode);
        line.push(
          ...[...r.getClientRects()].map((b) => [
            b.x - origin.x,
            b.y - origin.y,
            b.width,
          ]),
        );
      }
      let hit = null;
      if (style.float !== "none" && el.tagName === "TABLE") {
        const b = el.rows[1].cells[0].getBoundingClientRect();
        hit =
          document
            .elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)
            ?.closest("table") === el;
      }
      return {
        hit,
        tag: el.tagName,
        text: el.textContent,
        box: bounds(el),
        float: style.float,
        before: style.marginTop,
        after: style.marginBottom,
        lines: line,
        cells: [...el.querySelectorAll("td,th")].map(bounds),
      };
    },
  );
  return rows;
}
async function edit(page) {
  const last = page.locator(".doc-page > p").last();
  await last.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("修改");
  assert((await last.innerText()).endsWith("修改"));
}
async function main() {
  console.log(out);
  const { files, meta } = await build(),
    local = await localFiles(files["index.html"]);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const evidence = {};
  try {
    for (const [key, body] of Object.entries(variants)) {
      const original = await make(body);
      fs.writeFileSync(out + "/" + key + "-input.docx", original);
      for (const reopen of [false, true]) {
        const input = reopen
          ? fs.readFileSync(out + "/" + key + ".docx")
          : original;
        if (reopen) {
          assert.notEqual(sha(input), sha(original));
          assert.deepEqual(await tables(input), await tables(original));
        }
        const name = key + (reopen ? "-reopen" : "");
        const data = (evidence[name] = { input: sha(input), rev: meta.rev });
        for (const side of ["up", "local"]) {
          const own = side === "local";
          const r = await render(
            browser,
            own ? local : files,
            own,
            input,
            name,
            {
              edit: own && !reopen ? edit : undefined,
              height: key === "sections" ? 2470 : 1440,
              inspect: async (page, r) => {
                r.rows = await page.evaluate(measure);
              },
            },
          );
          data[side] = { ms: r.visibleMs, rows: r.rows };
        }
        fs.writeFileSync(
          out + "/float.json",
          JSON.stringify(evidence, null, 2),
        );
        console.log(name, data.up.ms, data.local.ms);
      }
    }
  } finally {
    await browser.close();
  }
  for (const [name, data] of Object.entries(evidence)) {
    const a = data.up.rows,
      b = data.local.rows;
    assert.equal(a.length, b.length);
    assert.equal(a.at(-1).text, name.endsWith("-reopen") ? "末段修改" : "末段");
    let max = 0;
    for (const [i, u] of a.entries()) {
      const v = b[i],
        label = name + " row " + i;
      for (const k of ["tag", "text", "float", "after", "hit"])
        assert.equal(v[k], u[k], label + " " + k);
      // A page gap can absorb a section-leading paragraph's margin. Compare its rendered position below.
      if (name.startsWith("sections") && i === 4 && u.before !== v.before)
        console.warn(
          label,
          "section lead CSS margin differs",
          u.before,
          v.before,
          "visual y delta",
          v.box[1] - u.box[1],
        );
      else assert.equal(v.before, u.before, label + " before");
      if (u.float !== "none" && u.tag === "TABLE")
        assert.equal(v.hit, true, label + " cell hit");
      for (const k of ["box", "cells", "lines"]) {
        assert.equal(v[k].length, u[k].length, label + " " + k);
        const actual = v[k].flat();
        u[k].flat().forEach((val, j) => {
          const diff = Math.abs(actual[j] - val);
          max = Math.max(max, diff);
          assert(
            diff <= 1,
            label + " " + k + "[" + j + "] " + actual[j] + " vs " + val,
          );
        });
      }
    }
    const t = b.filter((x) => x.tag === "TABLE");
    if (name.startsWith("spacing")) {
      assert.deepEqual(
        t.map((x) => x.float),
        ["left", "right", "none", "left"],
      );
      assert.deepEqual(
        [2, 5, 8, 11].map((i) => Math.round(parseFloat(b[i].before) * 3)),
        [72, 72, 36, 112],
      );
    } else if (name.startsWith("sections")) {
      assert.equal(t.length, 4);
      assert.equal(t[0].box[2], t[2].box[2]);
      assert.equal(t[1].box[2], b[0].box[2]);
      assert.equal(t[3].box[2], b[4].box[2]);
      assert(t[3].box[2] > t[1].box[2]);
    } else {
      assert.equal(t.length, 2);
      assert.deepEqual(
        t.map((x) => x.float),
        ["left", "none"],
      );
      for (const x of t)
        assert(
          Math.abs(x.box[0] + x.box[2] / 2 - b[0].box[0] - b[0].box[2] / 2) < 1,
        );
    }
    console.log(name, "max coordinate delta", max);
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
