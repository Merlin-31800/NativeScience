// Synthetic DrawingML paragraphs with fixed-height and overflowing text bodies.
const fs = require("node:fs");
const assert = require("node:assert/strict");
const JSZip = require("jszip");
const { chromium } = require("playwright");
const { render, localFiles, out } = require("../vtable/run.cjs");
const { build, sha } = require("../updesk/build.cjs");

const wraps = "one two three four";
const cases = [
  ["ctr", 19, "T"],
  ...["t", "ctr", "b"].flatMap((a) => [
    [a, 70, "T"],
    [a, 110, wraps],
    [a, 28, wraps],
  ]),
];
const uri = "http://schemas.microsoft.com/office/word/2010/wordprocessingShape";
function box([anchor, h, text], k) {
  const ext =
    k === 0 ? 'cx="501650" cy="184150"' : 'cx="762000" cy="' + h * 9525 + '"';
  const offset = k === 0 ? 276225 : 76200;
  return `<w:p><w:pPr><w:spacing w:line="${(h + 5) * 15}" w:lineRule="exact" w:after="0"/></w:pPr>
   <w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="${k + 1}" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">
   <wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="page"><wp:posOffset>${offset}</wp:posOffset></wp:positionH>
   <wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>
   <wp:extent ${ext}/><wp:wrapNone/><wp:docPr id="${k + 1}" name="box${k}"/>
   <a:graphic><a:graphicData uri="${uri}"><wps:wsp><wps:cNvSpPr/><wps:spPr>
   <a:xfrm><a:off x="0" y="0"/><a:ext ${ext}/></a:xfrm>
   <a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="3685C1"/></a:solidFill>
   </wps:spPr><wps:txbx><w:txbxContent><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:txbxContent></wps:txbx><wps:bodyPr lIns="0" rIns="0" bIns="0" tIns="0" anchor="${anchor}"><a:noAutofit/></wps:bodyPr></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>
   <w:r><w:t>  - ${anchor} ${h} </w:t></w:r></w:p>`;
}
async function fixture() {
  const zip = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/wrap.docx"),
  );
  const doc = (await zip.file("word/document.xml").async("string")).replace(
    "<w:document ",
    '<w:document xmlns:wps="' + uri + '" ',
  );
  zip.file(
    "word/document.xml",
    doc.replace(
      /<w:body>[\s\S]*<w:sectPr/,
      "<w:body>" +
        cases.map(box).join("") +
        "<w:p><w:r><w:t>End</w:t></w:r></w:p><w:sectPr",
    ),
    { createFolders: false, date: new Date("2024-01-01T00:00:00Z") },
  );
  return zip.generateAsync({ type: "nodebuffer" });
}
function measure() {
  const root = document.querySelector(".doc-page");
  return Array.from(root.querySelectorAll(".doc-textbox"), (el) => {
    const p = el.querySelector(".doc-textbox-para");
    const b = el.getBoundingClientRect(),
      pb = p.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(p);
    const cs = getComputedStyle(p);
    const lines = Array.from(range.getClientRects(), (r) => [
      r.left - b.left,
      r.top - b.top,
      r.width,
      r.height,
    ]);
    const chars = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
    const rows = new Map();
    while (chars.nextNode()) {
      const n = chars.currentNode;
      for (let j = 0; j < n.length; j++) {
        range.setStart(n, j);
        range.setEnd(n, j + 1);
        const y = range.getBoundingClientRect().top;
        rows.set(y, (rows.get(y) ?? "") + n.data[j]);
      }
    }
    return {
      rows: [...rows.values()],
      text: p.textContent,
      w: b.width,
      h: b.height,
      align: getComputedStyle(el).justifyContent,
      lh: cs.lineHeight,
      top: cs.top,
      paray: pb.y - b.y,
      ph: pb.height,
      lines,
    };
  });
}
async function main() {
  console.log(out);
  const raw = await fixture();
  fs.writeFileSync(out + "/input.docx", raw);
  const { files } = await build(),
    own = await localFiles(files["index.html"]);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const results = {};
  try {
    for (const key of [
      ...(process.argv[2] ? ["tabs"] : []),
      "anchor",
      "reopen",
    ]) {
      const buf =
        key === "tabs"
          ? fs.readFileSync(process.argv[2])
          : key === "anchor"
            ? raw
            : fs.readFileSync(out + "/anchor.docx");
      const data = (results[key] = { hash: sha(buf) });
      // Optional byte-identical input from ../xtabs/run.cjs at 810900d.
      if (key === "tabs")
        assert.equal(
          data.hash,
          "b8aa4a399a13dde3d059d08f50991e8ee3fe3901d0a534c64f686c47f837cd0e",
        );
      for (const local of [false, true]) {
        const report = await render(
          browser,
          local ? own : files,
          local,
          buf,
          key,
          {
            ready: ".doc-page .doc-textbox-para",
            inspect: async (page, r) => {
              r.metrics = await page.evaluate(measure);
            },
            edit:
              local && key === "anchor"
                ? async (page) => {
                    const para = page
                      .locator(".doc-page .doc-textbox-para")
                      .nth(4);
                    await para.dblclick({ timeout: 3000 });
                    await page.keyboard.press("End");
                    await page.keyboard.insertText("est");
                    assert.equal(await para.textContent(), "Test");
                    await page.locator(".doc-page > p").last().click();
                  }
                : undefined,
          },
        );
        data[local ? "local" : "up"] = {
          metrics: report.metrics,
          ms: report.visibleMs,
        };
        fs.writeFileSync(
          out + "/anchor.json",
          JSON.stringify(results, null, 2),
        );
      }
      data.diff = data.up.metrics.map((a, i) => {
        const b = data.local.metrics[i];
        const delta = Math.max(
          ...a.lines.flat().map((v, j) => Math.abs(v - b.lines.flat()[j])),
        );
        return {
          i,
          up: a.paray,
          local: b.paray,
          first: a.lines[0][1],
          here: b.lines[0][1],
          ph: a.ph,
          bh: b.ph,
          delta,
        };
      });
      console.log(
        key,
        data.up.ms,
        data.local.ms,
        Math.max(...data.diff.map((x) => x.delta)),
      );
      fs.writeFileSync(out + "/anchor.json", JSON.stringify(results, null, 2));
    }
    for (const [key, data] of Object.entries(results)) {
      const count = key === "tabs" ? 15 : cases.length;
      assert.equal(data.up.metrics.length, count);
      assert.equal(data.local.metrics.length, count);
      for (const { i, delta } of data.diff) {
        const a = data.up.metrics[i],
          b = data.local.metrics[i];
        const [mode, height, text] = key === "tabs" ? cases[0] : cases[i];
        assert.equal(a.text, key === "reopen" && i === 4 ? "Test" : text);
        assert.equal(b.text, a.text);
        assert.equal(b.w, a.w);
        assert.equal(b.h, a.h);
        assert.equal(a.h, height);
        assert.equal(a.rows.length, text === wraps ? 2 : 1);
        assert.deepEqual(a.rows, b.rows);
        assert.equal(a.lines.length, b.lines.length);
        assert.ok(
          delta <= 0.5,
          key + " box " + i + " differs by " + delta + "px",
        );
        for (const x of [a, b]) {
          assert.ok(x.lines[0][1] >= 0, "first line cropped");
          if (height === 28) assert.ok(x.ph > height);
          if (mode === "t" || x.ph >= height) assert.ok(Math.abs(x.paray) < 1);
        }
      }
      if (key !== "tabs") {
        for (const { metrics: m } of [data.up, data.local]) {
          for (const j of [1, 2]) {
            assert.ok(m[j + 3].paray > m[j].paray + 10);
            assert.ok(m[j + 6].paray > m[j + 3].paray + 10);
          }
        }
      }
    }
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
