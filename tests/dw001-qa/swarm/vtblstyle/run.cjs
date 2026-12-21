const assert = require("node:assert/strict");
const fs = require("node:fs");
const { build, sha } = require("../updesk/build.cjs");
const { localFiles, render, out } = require("../vtable/run.cjs");
const { chromium } = require("playwright");
const JSZip = require("jszip");

const sides = ["top", "left", "bottom", "right", "insideH", "insideV"];
const edge = (name, size = 8, color = "333333", kind = "single") =>
  "<w:" +
  name +
  ' w:val="' +
  kind +
  '" w:sz="' +
  size +
  '" w:color="' +
  color +
  '"/>';
const fill = (c) => '<w:shd w:val="clear" w:fill="' + c + '"/>';
const conds = {
  firstRow: "225599",
  lastRow: "A2B9CF",
  firstCol: "E2B9C0",
  lastCol: "DED063",
  band1Horz: "BDE6E3",
  band2Horz: "F2EFE8",
  band1Vert: "DAB1DF",
  band2Vert: "96E0FF",
};
const style =
  '<w:style w:type="table" w:styleId="Lab"><w:name w:val="Lab"/>' +
  Object.entries(conds)
    .map(
      ([key, color]) =>
        '<w:tblStylePr w:type="' +
        key +
        '">' +
        (key === "firstRow"
          ? '<w:rPr><w:b/><w:color w:val="FFFFFF"/></w:rPr>'
          : "") +
        "<w:tcPr>" +
        fill(color) +
        "</w:tcPr></w:tblStylePr>",
    )
    .join("") +
  "</w:style>";

function table(which) {
  const direct = which === "direct";
  const row = which === "rows";
  const props = direct ? "" : '<w:tblStyle w:val="Lab"/>';
  const look = direct
    ? ""
    : '<w:tblLook w:firstRow="1" w:lastRow="1" w:firstColumn="1" w:lastColumn="1" w:noHBand="' +
      Number(!row) +
      '" w:noVBand="' +
      Number(row) +
      '"/>';
  const n = direct ? 3 : 5;
  let rows = "";
  for (let r = 0; r < 5; r++) {
    let cells = "";
    for (let c = 0; c < n; c++) {
      let pr = "";
      let label = which[0] + (r + 1) + (c + 1);
      const hj = ["left", "center", "right"][c % 3];
      const vj = ["top", "center", "bottom"][r % 3];
      if (which === "cols" && r === 1) {
        if (c === 1 || c === 2) pr += "<w:tcFitText/>";
        if (c === 3) pr += '<w:tcFitText w:val="0"/>';
        if (c === 1 || c === 3) label = "试验用多行长文字应在一行里完整显示";
        if (c === 2) label = "短文";
      }
      if (direct && r === 3) {
        const diag = [edge("tl2br", 12, "DC1427"), edge("tr2bl", 24, "0776DD")];
        pr +=
          "<w:tcBorders>" +
          (c === 2 ? diag.join("") : diag[c]) +
          "</w:tcBorders>" +
          fill("FFF9F0");
      }
      if (direct && r === 4) {
        pr +=
          "<w:tcBorders>" +
          edge("bottom", 18, "5A1375", ["double", "dashed", "dotted"][c]) +
          "</w:tcBorders>";
        if (c < 2)
          pr += '<w:textDirection w:val="' + ["tbRl", "btLr"][c] + '"/>';
        label = ["上下", "Up", "横排"][c];
      }
      if (r === 2 && c === 2) pr += fill("16CB8A");
      cells +=
        '<w:tc><w:tcPr><w:tcW w:w="' +
        9000 / n +
        '" w:type="dxa"/>' +
        pr +
        '<w:vAlign w:val="' +
        vj +
        '"/></w:tcPr>' +
        '<w:p><w:pPr><w:jc w:val="' +
        hj +
        '"/></w:pPr><w:r><w:t>' +
        label +
        "</w:t></w:r></w:p></w:tc>";
    }
    rows +=
      '<w:tr><w:trPr><w:trHeight w:val="' +
      (direct ? 1050 : 475) +
      '" w:hRule="atLeast"/></w:trPr>' +
      cells +
      "</w:tr>";
  }
  return (
    "<w:tbl><w:tblPr>" +
    props +
    '<w:tblW w:w="9000" w:type="dxa"/><w:tblBorders>' +
    sides.map((s) => edge(s)).join("") +
    '</w:tblBorders><w:tblLayout w:type="fixed"/>' +
    look +
    "</w:tblPr><w:tblGrid>" +
    ('<w:gridCol w:w="' + 9000 / n + '"/>').repeat(n) +
    "</w:tblGrid>" +
    rows +
    "</w:tbl>"
  );
}
async function seed() {
  const z = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/adjacent.docx"),
  );
  const doc = await z.file("word/document.xml").async("string");
  const styles = await z.file("word/styles.xml").async("string");
  z.file(
    "word/styles.xml",
    styles.replace("</w:styles>", style + "</w:styles>"),
  );
  z.file(
    "word/document.xml",
    doc.replace(
      /<w:body>[\s\S]*?<w:sectPr/,
      "<w:body><w:p><w:r><w:t>表格显示</w:t></w:r></w:p>" +
        ["direct", "rows", "cols"].map(table).join("<w:p/>") +
        "<w:sectPr",
    ),
  );
  z.forEach((_, f) => (f.date = new Date("2026-01-01T00:00:00Z")));
  return z.generateAsync({ type: "nodebuffer" });
}
async function inspect(page, report) {
  report.features = await page.evaluate(() =>
    [...document.querySelectorAll(".doc-page .doc-table")].map((t) =>
      [...t.rows].map((tr) =>
        [...tr.cells].map((td) => {
          const cs = getComputedStyle(td);
          const inner = td.querySelector(".cell-vert") || td;
          const p = td.querySelector("p") || td;
          return [
            cs.backgroundColor,
            cs.backgroundImage,
            cs.color,
            cs.fontWeight,
            getComputedStyle(p).textAlign,
            cs.verticalAlign,
            getComputedStyle(inner).writingMode,
            cs.borderBottom,
          ];
        }),
      ),
    ),
  );
}
async function main() {
  console.log(out);
  const { files, meta } = await build(),
    own = await localFiles(files["index.html"]);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const results = {
    upstream: meta.rev,
    localJs: sha(own["main.js"]),
    localCss: sha(own["main.css"]),
  };
  try {
    const before = await seed();
    const both = async (input, key, edit) => {
      const up = await render(browser, files, false, input, key, { inspect });
      const local = await render(browser, own, true, input, key, {
        inspect,
        edit,
      });
      const diff = [];
      let maxDelta = 0;
      up.features.forEach((rows, i) =>
        rows.forEach((cells, r) =>
          cells.forEach((f, c) => {
            const g = local.features[i][r][c];
            const a = up.tables[i].rows[r].cells[c],
              b = local.tables[i].rows[r].cells[c];
            const delta = Math.max(
              ...a.lines.flat().map((v, j) => Math.abs(v - b.lines.flat()[j])),
            );
            maxDelta = Math.max(delta, maxDelta);
            const changed = f.flatMap((v, j) =>
              v === g[j] ? [] : [[j, v, g[j]]],
            );
            assert.deepEqual(a.text, b.text);
            assert.equal(a.lines.length, b.lines.length);
            assert(a.lines.length);
            if (changed.length || delta > 3)
              diff.push({ at: [i, r, c], changed, delta });
          }),
        ),
      );
      results[key] = {
        input: sha(input),
        ms: [up.visibleMs, local.visibleMs],
        maxDelta,
        diff,
        up: up.features,
        local: local.features,
      };
      fs.writeFileSync(out + "/styles.json", JSON.stringify(results, null, 2));
      console.log(maxDelta, JSON.stringify(diff).slice(0, 1800));
      assert.deepEqual(
        up.features.map((t) => t.flat().length),
        [15, 25, 25],
      );
      assert.deepEqual(local.features, up.features);
      assert.match(
        local.features[0][3][2][1],
        /right top.*220, 20, 39.*1px.*right bottom.*7, 118, 221.*2px/,
      );
      assert.equal(local.features[1][1][1][0], "rgb(189, 230, 227)");
      assert.equal(local.features[1][2][1][0], "rgb(242, 239, 232)");
      assert.equal(local.features[2][1][1][0], "rgba(0, 0, 0, 0)");
      assert.equal(local.features[1][2][2][0], "rgb(22, 203, 138)");
      assert.equal(local.features[0][4][0][6], "vertical-rl");
      assert.equal(local.features[0][4][1][6], "sideways-lr");
      assert(maxDelta < 2);
      const cells = local.tables[2].rows[1].cells;
      assert.deepEqual(
        cells.slice(1, 4).map((c) => c.lines.length),
        [1, 1, 3],
      );
      for (const col of [1, 2]) {
        const [x, , width] = cells[col].box;
        const [left, , right] = cells[col].lines[0];
        assert(left > x && right < x + width && right - left > 100);
      }
    };
    await both(before, "styles", async (page) => {
      const cell = page
        .locator(".doc-page .doc-table")
        .nth(2)
        .locator("tr")
        .nth(1)
        .locator("td")
        .nth(1);
      await cell.locator(".doc-fit-squeezed").click();
      await page.keyboard.press("End");
      await page.keyboard.insertText("修改");
      await page.waitForTimeout(350);
      assert.match(await cell.innerText(), /修改/);
    });
    const saved = fs.readFileSync(out + "/styles.docx");
    const xml = await (await JSZip.loadAsync(saved))
      .file("word/document.xml")
      .async("string");
    assert.match(xml, /修改/);
    assert.equal((xml.match(/<w:tcFitText\b/g) || []).length, 3);
    assert.equal((xml.match(/<w:tl2br\b/g) || []).length, 2);
    assert.equal((xml.match(/<w:tr2bl\b/g) || []).length, 2);
    await both(saved, "reopen");
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
