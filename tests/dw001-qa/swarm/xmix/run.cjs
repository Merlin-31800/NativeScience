// Inter-script gaps must use the Latin face, even across separate runs.
// Compare each glyph in both editors before and after a real local save.
const fs = require("node:fs"),
  assert = require("node:assert/strict");
const JSZip = require("jszip"),
  { chromium } = require("playwright");
const { build, sha } = require("../updesk/build.cjs");
const { render, localFiles, out } = require("../vtable/run.cjs");
const faces = ["Arial", "Times New Roman", "Cambria", "Calibri"];
const run = (face, text) =>
  '<w:r><w:rPr><w:rFonts w:eastAsia="SimSun" w:ascii="' +
  face +
  '" w:hAnsi="' +
  face +
  '"/><w:sz w:val="32"/></w:rPr><w:t>' +
  text +
  "</w:t></w:r>";

async function fixture() {
  const z = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/format.docx"),
  );
  const f = "word/document.xml",
    xml = await z.file(f).async("string");
  // Explicit default paragraph style must inherit the very same slots
  // as no pStyle, including at a seam before ASCII punctuation.
  const styles = await z.file("word/styles.xml").async("string");
  z.file("word/styles.xml", styles.replaceAll('"Normal"', '"BodyDefault"'), {
    date: new Date(2000, 0, 1),
  });
  const paras = faces
    .map((face, i) => {
      const alt = faces[(i + 1) % faces.length];
      return (
        "<w:p>" +
        (run(face, "试剂R5") + run(alt, "值M") + run(face, "组2份")).repeat(5) +
        "</w:p>"
      );
    })
    .join("");
  z.file(
    f,
    xml.replace(
      /<w:body>[\s\S]*<\/w:body>/,
      "<w:body>" +
        paras +
        '<w:p><w:pPr><w:pStyle w:val="BodyDefault"/></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t>DATA 中文! 进度? 状态!</w:t></w:r></w:p>' +
        '<w:p><w:r><w:t>末段</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:left="1440" w:right="1440" w:top="1440" w:bottom="1440"/></w:sectPr></w:body>',
    ),
    { date: new Date(2000, 0, 1) },
  );
  return z.generateAsync({ type: "nodebuffer" });
}

function positions() {
  const root = document.querySelector(".doc-page"),
    box = root.getBoundingClientRect();
  return [...root.querySelectorAll(":scope > p")].map((p) => {
    const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT),
      range = document.createRange(),
      chars = [];
    while (walker.nextNode()) {
      const n = walker.currentNode;
      for (let i = 0; i < n.length; i++) {
        range.setStart(n, i);
        range.setEnd(n, i + 1);
        const r = range.getBoundingClientRect();
        chars.push([n.data[i], r.x - box.x, r.y - box.y, r.width, r.height]);
      }
    }
    return chars;
  });
}

async function main() {
  console.log(out);
  const { files, meta } = await build(),
    own = await localFiles(files["index.html"]);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const source = await fixture();
    fs.writeFileSync(out + "/input.docx", source);
    for (const name of ["first", "reopen"]) {
      const first = name === "first",
        data = first ? source : fs.readFileSync(out + "/first.docx");
      if (!first) assert.notEqual(sha(source), sha(data));
      const record = { rev: meta.rev, input: sha(data) };
      for (const local of [false, true]) {
        const view = await render(
          browser,
          local ? own : files,
          local,
          data,
          name,
          {
            ready: ".doc-page p",
            inspect: async (page, r) => {
              r.glyphs = await page.evaluate(positions);
            },
            edit:
              first && local
                ? async (page) => {
                    const last = page.locator(".doc-page > p").last();
                    await last.click();
                    await page.keyboard.press("Control+End");
                    await page.keyboard.insertText("改");
                    assert((await last.innerText()).endsWith("改"));
                  }
                : undefined,
          },
        );
        assert.equal(view.glyphs.length, faces.length + 2);
        assert.equal(
          view.glyphs
            .at(-1)
            .map((c) => c[0])
            .join(""),
          first ? "末段" : "末段改",
        );
        record[local ? "local" : "up"] = {
          ms: view.visibleMs,
          glyphs: view.glyphs,
        };
      }
      const metrics = [...faces, "BodyDefault"].map((face, i) => {
        const a = record.up.glyphs[i],
          b = record.local.glyphs[i];
        assert.equal(
          a.length,
          i < faces.length ? 45 : "DATA 中文! 进度? 状态!".length,
        );
        assert.deepEqual(
          a.map((x) => x[0]),
          b.map((x) => x[0]),
        );
        const delta = (k) =>
          Math.max(...a.map((c, j) => Math.abs(c[k] - b[j][k])));
        return { face, x: delta(1), y: delta(2), w: delta(3), h: delta(4) };
      });
      console.table(metrics);
      fs.writeFileSync(
        out + "/" + name + "-mixed.json",
        JSON.stringify({ ...record, metrics }, null, 2),
      );
      for (const m of metrics)
        assert(m.x <= 1 && m.y <= 1 && m.w <= 1 && m.h <= 1, JSON.stringify(m));
    }
  } finally {
    await browser.close();
  }
}
main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
