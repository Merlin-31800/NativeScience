const fs = require("node:fs");
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const JSZip = require("jszip");
const { build, sha } = require("../updesk/build.cjs");
const { localFiles, render, out } = require("../vtable/run.cjs");

async function fixture() {
  const z = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/adjacent.docx"),
  );
  const styles = await z.file("word/styles.xml").async("string");
  const xml = await z.file("word/document.xml").async("string");
  z.file(
    "word/styles.xml",
    styles.replace(
      "</w:styles>",
      '<w:style w:type="table" w:styleId="Lab"><w:name w:val="Lab"/>' +
        '<w:tblStylePr w:type="firstRow"><w:rPr><w:b/><w:color w:val="FFFFFF"/></w:rPr>' +
        '<w:tcPr><w:shd w:val="clear" w:fill="225599"/></w:tcPr></w:tblStylePr></w:style></w:styles>',
    ),
  );
  const table = (prefix) => {
    const edge = (side) =>
      "<w:" + side + ' w:val="single" w:sz="12" w:color="456789"/>';
    const rows = Array.from(
      { length: 3 },
      (_, i) =>
        "<w:tr>" +
        [1, 2]
          .map(
            (c) =>
              '<w:tc><w:tcPr><w:tcW w:w="3000" w:type="dxa"/>' +
              (i === 1 && c === 1
                ? "<w:tcBorders>" +
                  edge("top") +
                  '</w:tcBorders><w:shd w:val="clear" w:fill="E5C569"/>'
                : "") +
              "</w:tcPr><w:p><w:r>" +
              (i === 2 && c === 2
                ? '<w:rPr><w:i/><w:color w:val="CC0000"/></w:rPr>'
                : "") +
              "<w:t>" +
              prefix +
              i +
              c +
              "</w:t></w:r></w:p></w:tc>",
          )
          .join("") +
        "</w:tr>",
    ).join("");
    return (
      '<w:tbl><w:tblPr><w:tblStyle w:val="Lab"/><w:tblW w:w="6000" w:type="dxa"/>' +
      "<w:tblBorders>" +
      ["top", "left", "bottom", "right", "insideH", "insideV"]
        .map(edge)
        .join("") +
      "</w:tblBorders>" +
      '<w:tblLook w:firstRow="1" w:noVBand="1"/></w:tblPr>' +
      '<w:tblGrid><w:gridCol w:w="3000"/><w:gridCol w:w="3000"/></w:tblGrid>' +
      rows +
      "</w:tbl>"
    );
  };
  z.file(
    "word/document.xml",
    xml.replace(
      /<w:body>[\s\S]*?(?=<w:sectPr)/,
      "<w:body>" + table("Ref") + "<w:p/>" + table("Edit") + "<w:p/>",
    ),
  );
  return z.generateAsync({ type: "nodebuffer" });
}
function snapshot() {
  return [...document.querySelectorAll(".doc-page .doc-table")].map((t) => ({
    style: t.getAttribute("data-tbl-style"),
    cells: [...t.querySelectorAll("td,th")].map((c) => {
      const e = getComputedStyle(c),
        s = getComputedStyle(c.querySelector("p") || c);
      const r = c.getBoundingClientRect();
      return {
        text: c.innerText,
        fill: e.backgroundColor,
        color: s.color,
        weight: s.fontWeight,
        border: [e.borderTopWidth, e.borderTopColor, e.borderTopStyle],
        rect: [r.x, r.y, r.width, r.height],
      };
    }),
  }));
}
const frames = () =>
  new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))),
  );
async function clear(p, side, trace) {
  p.setDefaultTimeout(5000);
  await p.getByText("Edit11", { exact: true }).first().click();
  await p.getByText("表格设计", { exact: true }).first().click();
  await p.evaluate(frames);
  trace.before = await p.evaluate(snapshot);
  const more = p.locator(".tbl-gallery-more");
  await more.click();
  await p.screenshot({ path: out + "/" + side + "-gallery.png" });
  const btn = p.locator(".tbl-gallery-clear");
  const t = performance.now();
  await btn.click();
  await p.evaluate(frames);
  trace.ms = performance.now() - t;
  trace.after = await p.evaluate(snapshot);
  trace.panels = await p.locator(".tbl-gallery-panel:visible").count();
  await p.screenshot({ path: out + "/" + side + "-after.png" });
  console.log(side, trace.ms, trace.after[1].cells[0]);
  await p.keyboard.press("Control+z");
  await p.waitForTimeout(250);
  trace.undo = await p.evaluate(snapshot);
  await p.keyboard.press("Control+y");
  await p.waitForTimeout(250);
  trace.redo = await p.evaluate(snapshot);
}
async function main() {
  console.log(out);
  const bytes = await fixture();
  fs.writeFileSync(out + "/input.docx", bytes);
  const { files, meta } = await build(),
    own = await localFiles(files["index.html"]);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const report = {
    source: meta.rev,
    input: sha(bytes),
    browser: browser.version(),
    js: sha(own["main.js"]),
    css: sha(own["main.css"]),
  };
  try {
    for (const side of ["up", "local"]) {
      const local = side === "local",
        trace = (report[side] = {});
      const r = await render(
        browser,
        local ? own : files,
        local,
        bytes,
        "clear",
        {
          [local ? "edit" : "inspect"]: async (p) => clear(p, side, trace),
        },
      );
      trace.visibleMs = r.visibleMs;
    }
    const saved = fs.readFileSync(out + "/clear.docx");
    report.saved = sha(saved);
    const xml = await (await JSZip.loadAsync(saved))
      .file("word/document.xml")
      .async("string");
    fs.writeFileSync(out + "/saved.xml", xml);
    for (const side of ["up", "local"]) {
      const local = side === "local";
      const r = await render(
        browser,
        local ? own : files,
        local,
        saved,
        "reopen",
        {
          inspect: async (p) => {
            report[side].reopen = await p.evaluate(snapshot);
          },
        },
      );
      report[side].reopenMs = r.visibleMs;
    }
    const orig = await (await JSZip.loadAsync(bytes))
      .file("word/document.xml")
      .async("string");
    const tables = (x) => x.match(/<w:tbl>[\s\S]*?<\/w:tbl>/g);
    const [ref, target] = tables(orig);
    assert.equal(tables(xml).length, 2);
    assert.equal(tables(xml)[0], ref);
    assert.equal(
      tables(xml)[1],
      target.replace(
        /<w:tblStyle\b[^>]*\/>|<w:shd\b[^>]*\/>|<w:(tblBorders|tcBorders)>[\s\S]*?<\/w:\1>/g,
        "",
      ),
    );
    const appearance = (t) => ({
      style: t.style,
      cells: t.cells.map(({ rect, ...cell }) => cell),
    });
    for (const s of [report.up, report.local]) {
      assert.equal(s.panels, 0);
      assert.equal(s.before[1].style, "Lab");
      assert.equal(s.before[1].cells[0].fill, "rgb(34, 85, 153)");
      assert.equal(s.before[1].cells[2].fill, "rgb(229, 197, 105)");
      assert.equal(s.after[1].style, null);
      assert(
        s.after[1].cells.every(
          (c) => c.fill === "rgba(0, 0, 0, 0)" && c.border[0] === "0px",
        ),
      );
      assert.deepEqual(s.undo, s.before);
      assert.deepEqual(s.redo, s.after);
      assert.deepEqual(s.reopen, s.after);
      assert.deepEqual(s.after[0], s.before[0]);
    }
    let max = 0;
    for (const stage of ["before", "after", "undo", "redo", "reopen"])
      for (const i of [0, 1]) {
        const a = report.up[stage][i],
          b = report.local[stage][i];
        assert.deepEqual(appearance(a), appearance(b));
        a.cells.forEach((cell, j) =>
          cell.rect.forEach((v, k) => {
            max = Math.max(max, Math.abs(v - b.cells[j].rect[k]));
          }),
        );
      }
    report.maxCellDeltaPx = max;
    assert(max <= 1);
    console.log("PASS", max, report.up.ms, report.local.ms);
  } finally {
    fs.writeFileSync(out + "/clear.json", JSON.stringify(report, null, 2));
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
