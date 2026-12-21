// Run from the repository root. Each pair opens the same DOCX in both editors,
// then opens the version saved through the local storage broker in both.
const fs = require("node:fs"),
  assert = require("node:assert/strict");
const JSZip = require("jszip"),
  { chromium } = require("playwright");
const { build, sha } = require("../updesk/build.cjs");
const { render, localFiles, out } = require("../vtable/run.cjs");

const run = (s, size, style = "") =>
  "<w:r><w:rPr>" +
  (size ? '<w:sz w:val="' + size + '"/>' : "") +
  style +
  "</w:rPr>" +
  s +
  "</w:r>";
const t = (s, size, style) => run("<w:t>" + s + "</w:t>", size, style);
const br = (size) => run("<w:br/>", size);
const sup = '<w:vertAlign w:val="superscript"/>';
const sub = '<w:vertAlign w:val="subscript"/>';
const font = '<w:rFonts w:ascii="Arial" w:eastAsia="宋体"/>';
const indent = '<w:ind w:firstLine="480"/>';
const soft = [
  ["start", t("Start")],
  ["leading", br(12) + t("甲")],
  ["two", br(36) + br(14) + t("乙")],
  ["three", t("中") + br() + br(40) + br(12) + t("后")],
  ["inherit", br() + t("RUN", 44, font)],
  ["lead-indent", br(12) + t("首行缩进"), indent],
  ["mid-indent", t("前") + br() + br(12) + t("续行"), indent],
  [
    "mid-style",
    t("前") + br() + br(12) + t("带样式续行"),
    '<w:pStyle w:val="Indented"/>',
  ],
  ["mixed", t("中文A") + t("2", 48, sup) + t("文B")],
  ["mixedsub", t("左Q", 24) + t("2", 42, sub) + t("右S", 24)],
  ["super", t("abc") + t("8", 56, sup) + t("d")],
  ["end", t("End")],
];
const after = (before = 0) =>
  '<w:spacing w:before="' +
  before +
  '" w:after="0" w:line="480" w:lineRule="exact"/>';
const lead = (kind) => [
  ...Array.from({ length: kind === "flow" ? 13 : 6 }, (_, i) => [
    "pad" + i,
    t("正文" + i) +
      (i === 5 && kind === "trailing" ? run('<w:br w:type="page"/>') : ""),
    i === 5 && kind === "after"
      ? after().replace('after="0"', 'after="120"')
      : after(i === 0 ? 240 : 0),
  ]),
  [
    "target",
    (kind === "leading" ? run('<w:br w:type="page"/>') : "") + t("页首标题"),
    (kind === "manual" || kind === "modern" || kind === "after"
      ? "<w:pageBreakBefore/>"
      : "") + after(360),
  ],
  ["next", t("次段"), after(120)],
  ["end", t("End"), after()],
];
async function make(rows, key) {
  const z = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/format.docx"),
  );
  const small = key !== "soft";
  if (key === "modern")
    z.file(
      "word/settings.xml",
      '<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>',
      { date: new Date(2020, 0, 1) },
    );
  const xml = await z.file("word/document.xml").async("string");
  const body = rows
    .map(
      ([, runs, p = '<w:spacing w:after="120"/>']) =>
        "<w:p><w:pPr>" + p + "</w:pPr>" + runs + "</w:p>",
    )
    .join("");
  z.file(
    "word/document.xml",
    xml.replace(
      /<w:body>[\s\S]*<\/w:body>/,
      "<w:body>" +
        body +
        '<w:sectPr><w:pgSz w:w="8640" w:h="' +
        (small ? 8400 : 16200) +
        '"/><w:pgMar w:left="900" w:right="900" w:top="900" w:bottom="900"/></w:sectPr></w:body>',
    ),
    { date: new Date(2020, 0, 1) },
  );
  z.file(
    "word/styles.xml",
    (await z.file("word/styles.xml").async("string")).replace(
      "</w:styles>",
      '<w:style w:type="paragraph" w:styleId="Indented"><w:name w:val="Indented"/><w:pPr>' +
        indent +
        "</w:pPr></w:style></w:styles>",
    ),
    { date: new Date(2020, 0, 1) },
  );
  return z.generateAsync({ type: "nodebuffer" });
}
function measure() {
  const page = document.querySelector(".doc-page"),
    root = page.getBoundingClientRect();
  const rows = [...page.querySelectorAll(":scope > p")].map((el) => {
    const b = el.getBoundingClientRect();
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT),
      r = document.createRange(),
      chars = [];
    while (walk.nextNode()) {
      const n = walk.currentNode;
      if (n.parentElement.closest(".page-gap")) continue;
      for (let i = 0; i < n.length; i++) {
        r.setStart(n, i);
        r.setEnd(n, i + 1);
        const q = r.getBoundingClientRect();
        chars.push([n.data[i], q.x - b.x, q.y - b.y, q.width, q.height]);
      }
    }
    return {
      y: b.y - root.y,
      h: b.height,
      mt: getComputedStyle(el).marginTop,
      chars,
      cls: el.className,
    };
  });
  return {
    gaps: page.querySelectorAll(".page-gap").length,
    zoom: getComputedStyle(page.closest(".doc-zoom")).zoom,
    rows,
  };
}
async function main() {
  console.log(out);
  const { files } = await build(),
    own = await localFiles(files["index.html"]),
    browser = await chromium.launch({ channel: "chrome", headless: true });
  const all = {};
  try {
    for (const [key, rows] of Object.entries({
      soft,
      flow: lead("flow"),
      manual: lead("manual"),
      modern: lead("modern"),
      leading: lead("leading"),
      trailing: lead("trailing"),
      after: lead("after"),
    })) {
      const input = await make(rows, key);
      fs.writeFileSync(out + "/" + key + "-input.docx", input);
      for (const reopen of [false, true]) {
        const nameKey = key + (reopen ? "-reopen" : "");
        const current = reopen
          ? fs.readFileSync(out + "/" + key + ".docx")
          : input;
        if (reopen) {
          assert.notEqual(sha(current), sha(input));
          const xml = await (await JSZip.loadAsync(current))
            .file("word/document.xml")
            .async("string");
          assert.match(xml, /新增/);
          const original = await (await JSZip.loadAsync(input))
            .file("word/document.xml")
            .async("string");
          for (const tag of [
            "br",
            "vertAlign",
            "sz",
            "spacing",
            "pageBreakBefore",
            "ind",
          ]) {
            const tags = (s) =>
              s.match(new RegExp("<w:" + tag + "\\b[^>]*>", "g")) || [];
            assert.deepEqual(tags(xml), tags(original), tag);
          }
        }
        const result = (all[nameKey] = { hash: sha(current) });
        for (const local of [false, true]) {
          const r = await render(
            browser,
            local ? own : files,
            local,
            current,
            nameKey,
            {
              edit:
                local && !reopen
                  ? async (page) => {
                      const last = page.locator(".doc-page > p").last();
                      await last.click();
                      await page.keyboard.press("Control+End");
                      await page.keyboard.insertText("新增");
                      assert((await last.innerText()).endsWith("新增"));
                    }
                  : undefined,
              ready: ".doc-page p",
              inspect: async (page, r) => {
                r.boxes = await page.evaluate(measure);
              },
            },
          );
          result[local ? "local" : "up"] = { ms: r.visibleMs, ...r.boxes };
        }
        assert.equal(result.up.zoom, "1");
        assert.equal(result.local.zoom, "1");
        for (const r of [result.up, result.local]) {
          assert.equal(r.rows.length, rows.length);
          assert.equal(r.gaps, key === "soft" ? 0 : 1, nameKey);
          assert.equal(
            r.rows
              .at(-1)
              .chars.map((c) => c[0])
              .join(""),
            reopen ? "End新增" : "End",
          );
        }
        result.deltas = rows.map(([name], i) => {
          const a = result.up.rows[i],
            b = result.local.rows[i];
          assert.deepEqual(
            a.chars.map((x) => x[0]),
            b.chars.map((x) => x[0]),
          );
          const max = (k) =>
            Math.max(...a.chars.map((x, j) => Math.abs(x[k] - b.chars[j][k])));
          return {
            name,
            y: a.y,
            dy: b.y - a.y,
            h: a.h,
            dh: b.h - a.h,
            x: max(1),
            top: max(2),
          };
        });
        console.log(nameKey, result.up.ms, result.local.ms);
        console.table(result.deltas);
        fs.writeFileSync(out + "/soft.json", JSON.stringify(all, null, 2));
        // Subpixel line-height and glyph rounding differ between the two font chains.
        for (const d of result.deltas) {
          assert(
            Math.abs(d.dh) < 0.25 &&
              Math.abs(d.dy) < (key === "soft" ? 2.5 : 0.1),
            nameKey + ": " + JSON.stringify(d),
          );
          assert(d.x < 1 && d.top < 2, nameKey + ": " + JSON.stringify(d));
        }
        if (key === "soft") assert(Math.abs(result.deltas.at(-1).dy) < 1);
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
