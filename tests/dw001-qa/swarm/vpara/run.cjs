// Compare per-character coordinates in complete upstream and local Docs renderers.
const fs = require("node:fs"),
  assert = require("node:assert/strict");
const JSZip = require("jszip"),
  { chromium } = require("playwright");
const { build, sha } = require("../updesk/build.cjs");
const { render, localFiles, out } = require("../vtable/run.cjs");
const body = "中文段落用于验证对齐方式及首行缩进，整段在下一行继续排版。";
const align = ["left", "center", "right", "both", "distribute"].map((a) => [
  a,
  '<w:jc w:val="' + a + '"/>',
  a === "distribute" ? "分散对齐" : a === "both" ? body.repeat(2) : "对齐方式",
]);
const tab = (v, p, l = "none") =>
  '<w:tab w:val="' + v + '" w:pos="' + p + '" w:leader="' + l + '"/>';
const tabs = [
  ["default", "", "开始\t字段\t第二列"],
  ...["left", "center", "right", "decimal"].map((v, i) => [
    v + "-tab",
    "<w:tabs>" +
      tab(v, 4800, ["none", "dot", "hyphen", "underscore"][i]) +
      "</w:tabs>",
    "示例\t" + (v === "decimal" ? "123.45 元" : "字段"),
  ]),
  [
    "combo",
    "<w:tabs>" + tab("left", 2000) + tab("right", 6000, "dot") + "</w:tabs>",
    "前文\t标题\t36",
  ],
  ["indent-tab", '<w:ind w:left="720" w:hanging="720"/>', "一、\t标题"],
  [
    "justify-tab",
    "<w:tabs>" + tab("right", 7200, "dot") + '</w:tabs><w:jc w:val="both"/>',
    "报告标题\t2026年",
  ],
  ["multi-default", "", "\t\t制表\t\t结束"],
  ["style-tab", '<w:pStyle w:val="StyledTab"/>', "继承样式\t63"],
];
const edge = [
  [
    "right-edge",
    "<w:tabs>" + tab("right", 9000, "dot") + "</w:tabs>",
    "标题\t第十二页",
  ],
  [
    "overflow",
    "<w:tabs>" + tab("right", 9000, "dot") + "</w:tabs>",
    body + "内容已到右边缘。\t通讯作者",
  ],
  ["bar-stop", "<w:tabs>" + tab("bar", 5500) + "</w:tabs>", "前文\t右侧"],
  ["tab-wrap", "<w:tabs>" + tab("left", 8000) + "</w:tabs>", "段落\t" + body],
  ["tab-near", "<w:tabs>" + tab("left", 460) + "</w:tabs>", "标题\t靠近"],
  ["one-twip", "<w:tabs>" + tab("left", 451) + "</w:tabs>", "标题\t靠近"],
  ["near-grid", "", "章节名\t靠近"],
  [
    "near-chain",
    "<w:tabs>" + tab("left", 460) + tab("right", 3600, "dot") + "</w:tabs>",
    "标题\t靠近\t121",
  ],
  [
    "decimal-plain",
    "<w:tabs>" + tab("decimal", 4700) + "</w:tabs>",
    "数字\t12.3",
  ],
  [
    "decimal-long",
    "<w:tabs>" + tab("decimal", 4700) + "</w:tabs>",
    "数字\t7.1234",
  ],
  [
    "punct-first",
    '<w:kinsoku/><w:jc w:val="left"/>',
    "甲".repeat(40) + "，" + "乙".repeat(10),
  ],
  [
    "punct-end",
    '<w:kinsoku/><w:jc w:val="left"/>',
    "甲".repeat(39) + "（" + "乙".repeat(10) + "）",
  ],
];
const para = [
  ...align,
  ["distribute-multi", '<w:jc w:val="distribute"/>', body.repeat(2)],
  ...["firstLine", "hanging"].map((v) => [
    v,
    '<w:ind w:left="720" w:right="240" w:' + v + '="480"/>',
    body.repeat(2),
  ]),
  ["first-chars", '<w:ind w:firstLineChars="200"/>', body.repeat(2)],
  [
    "punct",
    '<w:kinsoku/><w:jc w:val="both"/>',
    "测量文本（首行），句号。细则「冒号：」；行末《标点符号》？".repeat(3),
  ],
  [
    "latin",
    '<w:jc w:val="both"/>',
    "The quick brown fox jumps over the lazy dog. ".repeat(3),
  ],
];
async function make(rows) {
  const zip = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/format.docx"),
  );
  const file = "word/document.xml";
  const xml = await zip.file(file).async("string");
  zip.file(
    file,
    xml.replace(
      /<w:body>[\s\S]*<\/w:body>/,
      "<w:body>" +
        rows
          .map(
            ([, fmt, text]) =>
              "<w:p><w:pPr>" +
              fmt +
              '<w:spacing w:after="120"/></w:pPr><w:r><w:t>' +
              text.replaceAll("\t", "</w:t><w:tab/><w:t>") +
              "</w:t></w:r></w:p>",
          )
          .join("") +
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:left="1440" w:right="1440" w:top="1440" w:bottom="1440"/></w:sectPr></w:body>',
    ),
    { date: new Date(2021, 0, 1) },
  );
  const style = "word/styles.xml";
  zip.file(
    style,
    (await zip.file(style).async("string")).replace(
      "</w:styles>",
      '<w:style w:type="paragraph" w:styleId="StyledTab"><w:name w:val="StyledTab"/><w:pPr><w:tabs>' +
        tab("right", 6600, "dot") +
        "</w:tabs></w:pPr></w:style></w:styles>",
    ),
    { date: new Date(2021, 0, 1) },
  );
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
      leaders: [...el.querySelectorAll(".doc-tab")].map(
        (e) => e.className.match(/doc-tab-leader-\w+/)?.[0] || "none",
      ),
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
    for (const [key, rows] of Object.entries({ para, tabs, edge })) {
      const input = await make(rows);
      fs.writeFileSync(out + "/input-" + key + ".docx", input);
      for (const reopen of [false, true]) {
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
          if (name === "distribute")
            assert(b.chars.at(-1)[1] - b.chars[0][1] > 500);
          if (name === "distribute-multi")
            assert(b.chars.at(-1)[2] > b.chars[0][2]);
          if (name === "style-tab")
            assert.deepEqual(b.leaders, ["doc-tab-leader-dot"]);
          const diff = (k) =>
            Math.max(...a.chars.map((c, j) => Math.abs(c[k] - b.chars[j][k])));
          return {
            name,
            dx: diff(1),
            dy: diff(2),
            height: b.height - a.height,
            leaders: JSON.stringify(a.leaders) === JSON.stringify(b.leaders),
            align: a.align === b.align,
          };
        });
        console.table(metrics);
        evidence[nameKey] = { sha: sha(current), metrics, ...compare };
        fs.writeFileSync(out + "/para.json", JSON.stringify(evidence, null, 2));
        for (const row of metrics) {
          if (
            row.dx > 1 ||
            row.dy > 1 ||
            Math.abs(row.height) > 1 ||
            !row.align ||
            !row.leaders
          )
            process.exitCode = 1;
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
