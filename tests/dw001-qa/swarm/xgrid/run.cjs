// Compare per-character coordinates in complete upstream and local Docs renderers.
const fs = require("node:fs"),
  assert = require("node:assert/strict");
const JSZip = require("jszip"),
  { chromium } = require("playwright");
const { build, sha } = require("../updesk/build.cjs");
const { render, localFiles, out } = require("../vtable/run.cjs");

const mixed = "中文网格AB12测量字符排版1234和汉字，报告横向坐标。";
const rows = [
  ["cjk", "", "甲乙丙丁戊己庚辛壬癸".repeat(3)],
  ["mixed", "", mixed],
  ["digits", "", "1234567890ABCDEF1234567890"],
  ["closes", "<w:kinsoku/>", "甲".repeat(13) + "，乙丙丁。"],
  ["opens", "<w:kinsoku/>", "甲".repeat(12) + "《段落》第二段。"],
  [
    "pairs",
    "<w:kinsoku/>",
    "前言：《测试，“中文”》（一）、连续标点。".repeat(2),
  ],
  ["compress", "<w:kinsoku/>", "甲甲、甲甲、甲甲、甲甲、甲甲、甲甲。"],
  [
    "justify",
    "<w:kinsoku/><w:jc w:val='both'/>",
    "第一段正文测试『标点挤压』，测试段落。第二段。",
  ],
  ["end", "", "验证末段"],
];
async function make(key) {
  const zip = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/format.docx"),
  );
  const doc = "word/document.xml";
  const text = await zip.file(doc).async("string");
  const gridType = ["modern", "balanced"].includes(key) ? "linesAndChars" : key;
  const grid =
    key === "plain" || key === "punct"
      ? ""
      : '<w:docGrid w:type="' +
        gridType +
        '" w:linePitch="400" w:charSpace="8192"/>';
  zip.file(
    doc,
    text.replace(
      /<w:body>[\s\S]*<\/w:body>/,
      "<w:body>" +
        rows
          .map(
            ([, prop, str]) =>
              "<w:p><w:pPr>" +
              prop.replaceAll("'", '"') +
              '<w:spacing w:after="120"/></w:pPr><w:r><w:t>' +
              str +
              "</w:t></w:r></w:p>",
          )
          .join("") +
        '<w:sectPr><w:pgSz w:w="5960" w:h="17000"/><w:pgMar w:left="1440" w:right="1440" w:top="1440" w:bottom="1440"/>' +
        grid +
        "</w:sectPr></w:body>",
    ),
    { date: new Date("2021-01-01") },
  );
  if (["punct", "modern", "balanced"].includes(key)) {
    const rel = "word/_rels/document.xml.rels",
      ct = "[Content_Types].xml";
    zip.file(
      rel,
      (await zip.file(rel).async("string")).replace(
        "</Relationships>",
        '<Relationship Id="rGrid" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/></Relationships>',
      ),
    );
    zip.file(
      ct,
      (await zip.file(ct).async("string")).replace(
        "</Types>",
        '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/></Types>',
      ),
    );
    zip.file(
      "word/settings.xml",
      '<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
        (key === "modern"
          ? '<w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat>'
          : key === "balanced"
            ? "<w:compat><w:balanceSingleByteDoubleByteWidth/></w:compat>"
            : '<w:characterSpacingControl w:val="compressPunctuation"/><w:strictFirstAndLastChars/>') +
        "</w:settings>",
    );
  }
  return zip.generateAsync({ type: "nodebuffer" });
}
function measure() {
  const root = document.querySelector(".doc-page");
  const x = root.getBoundingClientRect().x;
  return [...root.querySelectorAll(":scope > p")].map((el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT),
      range = document.createRange(),
      chars = [];
    const y = el.getBoundingClientRect().y;
    while (walker.nextNode()) {
      const n = walker.currentNode;
      for (let i = 0; i < n.length; i++) {
        range.setStart(n, i);
        range.setEnd(n, i + 1);
        const rect = range.getBoundingClientRect();
        chars.push([n.data[i], rect.x - x, rect.y - y, rect.width]);
      }
    }
    return {
      chars,

      height: el.getBoundingClientRect().height,
      align: getComputedStyle(el).textAlign,
    };
  });
}
async function main() {
  console.log(out);
  const { files } = await build(),
    own = await localFiles(files["index.html"]);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const evidence = {};
  try {
    for (const key of [
      "balanced",
      "modern",
      "snapToChars",
      "linesAndChars",
      "lines",
      "punct",
      "plain",
    ]) {
      const input = await make(key);
      fs.writeFileSync(out + "/input-" + key + ".docx", input);
      for (const reopen of process.env.FAST ? [false] : [false, true]) {
        const nameKey = key + (reopen ? "-reopen" : "");
        const current = reopen
          ? fs.readFileSync(out + "/" + key + ".docx")
          : input;
        if (reopen) assert.notEqual(sha(current), sha(input));
        const compare = {};
        for (const local of [false, true]) {
          const report = await render(
            browser,
            local ? own : files,
            local,
            current,
            nameKey,
            {
              edit:
                !reopen && local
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
                r.paras = await page.evaluate(measure);
              },
            },
          );
          assert.equal(report.paras.length, rows.length);
          compare[local ? "local" : "up"] = {
            ms: report.visibleMs,
            paras: report.paras,
          };
        }
        const metrics = rows.map(([name], i) => {
          const a = compare.up.paras[i],
            b = compare.local.paras[i];
          assert.deepEqual(
            a.chars.map((c) => c[0]),
            b.chars.map((c) => c[0]),
            name,
          );
          assert(a.chars.length);
          if (reopen && i === rows.length - 1)
            assert(
              a.chars
                .map((c) => c[0])
                .join("")
                .endsWith("新增"),
            );
          const diff = (k) =>
            Math.max(...a.chars.map((c, j) => Math.abs(c[k] - b.chars[j][k])));
          return {
            name,
            dx: diff(1),
            dy: diff(2),
            height: b.height - a.height,
            width: diff(3),
            align: a.align === b.align,
          };
        });
        console.table(metrics);
        evidence[nameKey] = { sha: sha(current), metrics, ...compare };
        fs.writeFileSync(out + "/grid.json", JSON.stringify(evidence, null, 2));
        for (const row of metrics) {
          if (
            row.dx > 1 ||
            row.dy > 1 ||
            Math.abs(row.height) > 1 ||
            !row.align ||
            row.width > 1
          )
            process.exitCode = 1;
        }
      }
    }
    for (const source of ["up", "local"]) {
      const capacity = (key, index) => {
        const { chars } = evidence[key][source].paras[index];
        return chars.findIndex((c) => c[2] > chars[0][2] + 10);
      };
      assert(
        capacity("punct", 6) > capacity("plain", 6),
        "Punctuation compression must affect wrapping",
      );
      assert(
        capacity("snapToChars", 0) < capacity("plain", 0),
        "Grid pitch must affect CJK wrapping",
      );
      assert(
        capacity("linesAndChars", 0) < capacity("modern", 0),
        "Legacy grid right indent must change wrapping",
      );
    }
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
