// Compare Word frame layout in two complete offline renderers using the same document.
const fs = require("node:fs"),
  assert = require("node:assert/strict"),
  JSZip = require("jszip");
const { chromium } = require("playwright"),
  { build, sha } = require("../updesk/build.cjs");
const { render, localFiles, out } = require("../vtable/run.cjs");
const flow = "正文必须沿较宽一侧绕开段落框，直至底边后恢复整行宽度。".repeat(6);
const para = (text, props = "") =>
  "<w:p><w:pPr>" +
  props +
  '<w:spacing w:before="0" w:after="0" w:line="360" w:lineRule="exact"/></w:pPr><w:r><w:t>' +
  text +
  "</w:t></w:r></w:p>";
function frame(text, position, dir = "", rule = "exact") {
  return para(
    text,
    '<w:framePr w:w="1800" w:h="1440" w:hRule="' +
      rule +
      '" w:wrap="around" w:hSpace="240" w:vSpace="120" w:vAnchor="text" ' +
      position +
      "/>" +
      '<w:shd w:fill="CEE5F3"/>' +
      (dir ? '<w:textDirection w:val="' + dir + '"/>' : ""),
  );
}
const left = 'w:hAnchor="margin" w:x="120"',
  right = 'w:hAnchor="margin" w:x="6720"';
const fixture = {
  sides:
    frame("右端文字框", right) +
    para(flow) +
    frame("左端文字框", left) +
    para(flow) +
    frame("对纸张定位", 'w:hAnchor="page" w:x="8160"') +
    para(flow),
  group:
    frame("第一行", left) +
    frame("第二行", left) +
    frame("第三行", left) +
    para(flow) +
    frame("右框一", right, "", "atLeast") +
    frame("右框二", right, "", "atLeast") +
    para(flow),
  vertical:
    frame("竖向中文", right, "tbRl") +
    para(flow) +
    frame("Latin XYZ", 'w:xAlign="left"', "tbRlV") +
    para(flow) +
    frame("Bottom", 'w:xAlign="right"', "btLr") +
    para(flow),
  break:
    para("分页之前") +
    frame("分页后首段", right).replace(
      "<w:pPr>",
      "<w:pPr><w:pageBreakBefore/>",
    ) +
    para(flow),
};
async function sample(body) {
  const zip = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/format.docx"),
  );
  const key = "word/document.xml";
  const doc = await zip.file(key).async("string");
  zip.file(
    key,
    doc.replace(
      /<w:body>[\s\S]*<\/w:body>/,
      "<w:body>" +
        para("段落框复验") +
        body +
        para("末段") +
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:left="1440" w:right="1440" w:top="1440" w:bottom="1440"/></w:sectPr></w:body>',
    ),
    { date: new Date(2021, 0, 1) },
  );
  return zip.generateAsync({ type: "nodebuffer" });
}
function measure() {
  const page = document.querySelector(".doc-page"),
    base = page.getBoundingClientRect();
  const box = (r) => [r.x - base.x, r.y - base.y, r.width, r.height];
  return [...page.querySelectorAll(":scope>p")].map((el) => {
    const cs = getComputedStyle(el),
      range = document.createRange();
    const chars = [];
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) {
      const n = walk.currentNode;
      for (let i = 0; i < n.length; i++) {
        range.setStart(n, i);
        range.setEnd(n, i + 1);
        chars.push(box(range.getBoundingClientRect()));
      }
    }
    return {
      text: el.textContent,
      frame: el.classList.contains("doc-para-frame"),
      side: cs.cssFloat,
      mode: cs.writingMode,
      orientation: cs.textOrientation,
      rect: box(el.getBoundingClientRect()),
      lines: chars,
    };
  });
}
async function inspect(page, r) {
  r.paras = await page.evaluate(measure);
}
async function edit(page) {
  await page.locator(".doc-page>p").last().click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("补字");
}
async function main() {
  console.log(out);
  const { files, meta } = await build(),
    own = await localFiles(files["index.html"]);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const result = { rev: meta.rev, version: browser.version(), cases: {} };
  try {
    for (const [name, body] of Object.entries(fixture)) {
      const seed = await sample(body);
      fs.writeFileSync(out + "/input-" + name + ".docx", seed);
      const xml = async (bytes) =>
        await (await JSZip.loadAsync(bytes))
          .file("word/document.xml")
          .async("string");
      const tags = (s) => s.match(/<w:(?:framePr|textDirection)\b[^>]*>/g);
      for (const saved of [false, true]) {
        const key = name + (saved ? "-saved" : ""),
          input = saved ? fs.readFileSync(out + "/" + name + ".docx") : seed;
        if (saved) {
          assert.notEqual(sha(seed), sha(input));
          assert.deepEqual(tags(await xml(input)), tags(await xml(seed)));
        }
        const row = (result.cases[key] = { sha: sha(input) });
        for (const local of [false, true]) {
          const r = await render(
            browser,
            local ? own : files,
            local,
            input,
            key,
            {
              ready: ".doc-page p",
              inspect,
              edit: !saved && local ? edit : undefined,
            },
          );
          row[local ? "local" : "up"] = { ms: r.visibleMs, paras: r.paras };
        }
        const a = row.up.paras,
          b = row.local.paras;
        assert.deepEqual(
          a.map((r) => r.text),
          b.map((r) => r.text),
        );
        assert.equal(b.at(-1).text, "末段" + (saved ? "补字" : ""));
        assert.equal(
          a.filter((r) => r.frame).length,
          (body.match(/w:framePr/g) || []).length,
        );
        const delta = (a, b) =>
          Math.max(...a.map((v, i) => Math.abs(v - b[i])));
        row.diff = a.map((r, i) => ({
          i,
          side: [r.side, b[i].side],
          mode: r.mode,
          rect: delta(r.rect, b[i].rect),
          lines: [r.lines.length, b[i].lines.length],
          glyph:
            r.lines.length === b[i].lines.length
              ? Math.max(0, ...r.lines.map((l, k) => delta(l, b[i].lines[k])))
              : null,
          attrs:
            r.frame === b[i].frame &&
            r.side === b[i].side &&
            r.mode === b[i].mode &&
            r.orientation === b[i].orientation,
        }));
        console.log(
          key,
          row.diff.map((d) => [
            d.side.join("/"),
            d.rect,
            d.glyph,
            d.lines.join("/"),
          ]),
        );
        fs.writeFileSync(out + "/frames.json", JSON.stringify(result, null, 2));
        if (
          row.diff.some(
            (d) => !d.attrs || d.rect > 2 || d.glyph === null || d.glyph > 2,
          )
        )
          process.exitCode = 1;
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
