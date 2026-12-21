// Compare four TOC levels, cached PAGEREF results, and leaders in both production editors.
const fs = require("node:fs"),
  assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { chromium } = require("playwright");
const JSZip = require("jszip");
const { bundle } = require("../../paired-tools.cjs");
const hash = (b) => createHash("sha256").update(b).digest("hex");
const run = (text, props = "") =>
  "<w:r><w:rPr>" +
  props +
  '</w:rPr><w:t xml:space="preserve">' +
  text +
  "</w:t></w:r>";
const para = (style, body, more = "") =>
  '<w:p><w:pPr><w:pStyle w:val="' +
  style +
  '"/>' +
  more +
  "</w:pPr>" +
  body +
  "</w:p>";
const spacing = (line, rule = "auto", before = 0, after = 120) =>
  '<w:spacing w:before="' +
  before +
  '" w:after="' +
  after +
  '" w:line="' +
  line +
  '" w:lineRule="' +
  rule +
  '"/>';
const entries = [
  [1, "前言", "iv", 7800, "none"],
  [1, "第一章 材料的特性", "1", 8400, "dot"],
  [2, "样品制备", "3", 8400, "hyphen"],
  [3, "晶体结构", "10", 8400, "underscore"],
  [4, "图表与参数", "11", 8400, "middleDot"],
  [2, "电导率的温度依赖性", "17", 7200, undefined, "1.2"],
  [
    2,
    "反应机理及不同湿度下测试结果的系统分析与讨论，包括材料分子结构变化、温度梯度的影响以及实验参数验证",
    "32",
    8400,
    "dot",
  ],
  [3, "对照组和重复试验", "44", 8100, "heavy", "1.3.2"],
  [1, "附录", "113", null, "dot"],
];
const tab = "<w:r><w:tab/></w:r>";
const manuscript = entries.map(([level, title, page, stop, leader, num], i) => {
  const anchor = "_Toc" + (400 + i);
  const field = (part) =>
    '<w:r><w:fldChar w:fldCharType="' + part + '"/></w:r>';
  const tabs = stop
    ? "<w:tabs>" +
      (num ? '<w:tab w:val="left" w:pos="960"/>' : "") +
      '<w:tab w:val="right" w:pos="' +
      stop +
      '"' +
      (leader ? ' w:leader="' + leader + '"' : "") +
      "/></w:tabs>"
    : "";
  return para(
    "TOC" + level,
    '<w:hyperlink w:anchor="' +
      anchor +
      '">' +
      (num ? run(num) + tab : "") +
      run(title) +
      tab +
      field("begin") +
      "<w:r><w:instrText> PAGEREF " +
      anchor +
      " \\h </w:instrText></w:r>" +
      field("separate") +
      run(page) +
      field("end") +
      "</w:hyperlink>",
    tabs,
  );
});
async function doc() {
  const z = new JSZip(),
    put = (f, s) => z.file(f, s, { date: new Date("2000-12-31T16:00:00Z") });
  const ns = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const rel = (name, file) =>
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/' +
    name +
    '" Target="' +
    file +
    '"/></Relationships>';
  put(
    "[Content_Types].xml",
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>',
  );
  put("_rels/.rels", rel("officeDocument", "word/document.xml"));
  put("word/_rels/document.xml.rels", rel("styles", "styles.xml"));
  put(
    "word/document.xml",
    '<w:document xmlns:w="' +
      ns +
      '"><w:body>' +
      manuscript.join("") +
      '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:left="1440" w:right="1440" w:top="1440" w:bottom="1440"/></w:sectPr></w:body></w:document>',
  );
  const face =
    '<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="宋体"/>';
  const style = (id, sp, format = "") =>
    '<w:style w:type="paragraph" w:styleId="' +
    id +
    '"' +
    (id === "Normal" ? ' w:default="1"' : "") +
    '><w:name w:val="' +
    id +
    '"/>' +
    (id === "Normal" || id === "Other" ? "" : '<w:basedOn w:val="Normal"/>') +
    "<w:pPr>" +
    sp +
    "</w:pPr><w:rPr>" +
    format +
    "</w:rPr></w:style>";
  put(
    "word/styles.xml",
    '<w:styles xmlns:w="' +
      ns +
      '"><w:docDefaults><w:rPrDefault><w:rPr>' +
      face +
      '<w:sz w:val="24"/></w:rPr></w:rPrDefault></w:docDefaults>' +
      style("Normal", spacing(360), face + '<w:sz w:val="24"/>') +
      [1, 2, 3, 4]
        .map((l) =>
          style(
            "TOC" + l,
            spacing(300) + '<w:ind w:left="' + (l - 1) * 450 + '"/>',
          ),
        )
        .join("") +
      "</w:styles>",
  );
  // Pin JSZip's automatically created directory timestamps to the original comparison sample.
  for (const entry of Object.values(z.files)) {
    if (entry.dir) entry.date = new Date("2026-12-20T09:48:00Z");
  }
  return z.generateAsync({ type: "nodebuffer" });
}
async function render(input) {
  const a = window.app;
  const t0 = performance.now();
  const parsed = await a.parseDocx(new Uint8Array(input));
  const css = a.docStyleCss(parsed);
  document.head.appendChild(document.createElement("style")).textContent = css;
  const content = a.blocksToPmDoc(
    parsed.blocks,
    parsed.sections,
    a.pmDocOptions(parsed),
  );
  const editor = new a.Editor({
    element: document.querySelector("#mount"),
    extensions: a.editorExtensions,
    content,
    editorProps: { attributes: { class: "doc-page" } },
  });
  window.save = async () => {
    editor.view.dispatch(
      editor.state.tr.insertText("校验内容", editor.state.doc.content.size - 1),
    );
    const plan = a.pmDocToSavePlan(editor.getJSON(), parsed.blocks);
    return Array.from(await a.saveDocx(parsed, plan.saveBlocks));
  };
  editor.storage.listNumbering.styles = parsed.styles;
  await document.fonts.ready;
  await new Promise((r) =>
    requestAnimationFrame(() => requestAnimationFrame(r)),
  );
  const page = editor.view.dom;
  window.parseToPaintMs = performance.now() - t0;
  const origin = page.getBoundingClientRect();
  function rect(el) {
    const r = el.getBoundingClientRect();
    return [r.x - origin.x, r.y - origin.y, r.width, r.height];
  }
  return [...page.querySelectorAll(".doc-toc-line")].map((el) => {
    const find = (cls) => el.querySelector(".doc-toc-" + cls);
    const title = find("title"),
      num = find("num"),
      dots = find("dots"),
      pg = find("page");
    const lines = [...title.getClientRects()].map((r) => [
      r.x - origin.x,
      r.y - origin.y,
      r.width,
      r.height,
    ]);
    return {
      metrics: [el.parentElement, el].map((e) => {
        const s = getComputedStyle(e);
        return [
          "top",
          "--doc-font-box",
          "--doc-lead-top",
          "--doc-lead-gap",
          "--doc-line-factor",
          "--doc-line-factor-cjk",
          "--doc-line-mult",
          "line-height",
          "font-size",
          "font-family",
        ].map((k) => s.getPropertyValue(k));
      }),
      lines,
      title: title.textContent,
      page: pg?.textContent,
      number: num?.textContent,
      leader: dots?.textContent.trim()[0] ?? "",
      box: rect(el),
      text: rect(title),
      dots: dots && rect(dots),
      pg: pg && rect(pg),
      right: pg && rect(pg)[0] + rect(pg)[2],
      html: el.outerHTML,
    };
  });
}
async function main() {
  const input = await doc();
  fs.mkdirSync(".tmp/vtoc", { recursive: true });
  const dir = fs.mkdtempSync(".tmp/vtoc/run-");
  console.log(dir);
  fs.writeFileSync(dir + "/input.docx", input);
  const editDoc = await JSZip.loadAsync(input);
  const docXml = await editDoc.file("word/document.xml").async("string");
  editDoc.file(
    "word/document.xml",
    docXml.replace("<w:sectPr>", para("Normal", run("正文")) + "<w:sectPr>"),
    { date: new Date("2000-12-31T16:00:00Z") },
  );
  const editInput = await editDoc.generateAsync({ type: "nodebuffer" });
  fs.writeFileSync(dir + "/edit-input.docx", editInput);
  const browser = await chromium.launch({ headless: true, channel: "chrome" });
  const results = {
    input: hash(input),
    editInput: hash(editInput),
    browser: browser.version(),
  };
  try {
    for (const local of [false, true]) {
      const label = local ? "local" : "up";
      const code = await bundle(
        local,
        (r) =>
          "export {parseDocx,saveDocx} from '@genoffice/docx-engine';export {blocksToPmDoc,pmDocOptions,pmDocToSavePlan} from './" +
          r +
          "/editor/convert';export {docStyleCss} from './" +
          r +
          "/doc-style-css';",
      );
      const root = local
        ? "src/renderer/src/components/word"
        : ".tmp/dw001-upstream-0688a850/source/apps/docs/src/renderer";
      const style =
        (local ? fs.readFileSync("src/renderer/src/index.css", "utf8") : "") +
        fs.readFileSync(root + "/styles.css", "utf8");
      const p = await browser.newPage({
        offline: true,
        locale: "zh-CN",
        viewport: { width: 1000, height: 950 },
      });
      await p.route("**/*", (r) => r.abort());
      await p.route("https://fixture.invalid/", (r) =>
        r.fulfill({
          contentType: "text/html",
          body: '<!doctype html><html lang="zh-CN"><body><div class="page-wrap" id="mount"></div></body></html>',
        }),
      );
      async function open(bytes) {
        await p.goto("https://fixture.invalid/");
        await p.addStyleTag({ content: style });
        await p.addStyleTag({
          content:
            "#mount { width: 794px; background:white; } #mount .doc-page {box-sizing:border-box;margin:0; width:794px; height:824px; min-height:0; padding:96px; }",
        });
        await p.addScriptTag({ content: code });
        return p.evaluate(render, Array.from(bytes));
      }
      const result = await open(input);
      const png = await p
        .locator(".doc-page")
        .screenshot({ path: dir + "/" + label + ".png" });
      results[label] = {
        code: hash(code),
        style: hash(style),
        png: hash(png),
        rows: result,
      };
      console.table(
        result.map((r) => [
          r.title.slice(0, 8),
          r.page,
          r.number,
          r.leader,
          r.text[0],
          r.text[1],
          r.right,
        ]),
      );
      const side = results[label];
      side.ms = await p.evaluate(() => window.parseToPaintMs);
      side.beforeEdit = await open(editInput);
      const saved = Buffer.from(await p.evaluate(() => window.save()));
      fs.writeFileSync(dir + "/" + label + ".docx", saved);
      const xml = await (await JSZip.loadAsync(saved))
        .file("word/document.xml")
        .async("string");
      assert(xml.includes("校验内容"));
      assert(xml.includes(manuscript.join("")));
      assert.equal((xml.match(/ PAGEREF /g) || []).length, entries.length);
      side.reopened = await open(saved);
      assert((await p.locator(".doc-page").innerText()).includes("校验内容"));
      side.reopenedMs = await p.evaluate(() => window.parseToPaintMs);
      await p
        .locator(".doc-page")
        .screenshot({ path: dir + "/" + label + "-reopened.png" });
      await p.close();
    }
  } finally {
    await browser.close();
  }
  fs.writeFileSync(dir + "/report.json", JSON.stringify(results, null, 2));
  const { up, local } = results;
  for (const set of ["rows", "beforeEdit", "reopened"]) {
    assert.equal(up[set].length, entries.length);
    assert.equal(local[set].length, entries.length);
    for (let i = 0; i < entries.length; i++) {
      const a = up[set][i],
        b = local[set][i],
        [, title, page] = entries[i];
      for (const r of [a, b]) {
        assert.equal(r.title, title);
        assert.equal(r.page, page);
        assert(r.dots[2] > 0);
        if (i === 6) assert(r.lines.length >= 2);
        const last = r.lines.at(-1);
        assert(
          Math.abs(last[1] - r.pg[1]) <= 1 && last[0] + last[2] <= r.pg[0],
        );
        assert(Math.abs(r.pg[0] - (r.dots[0] + r.dots[2])) <= 1);
      }
      assert.equal(a.lines.length, b.lines.length);
      assert.equal(b.leader, a.leader);
      assert.equal(b.number, a.number);
      for (const k of ["text", "dots", "pg"]) {
        for (let j = 0; j < 4; j++)
          assert(
            Math.abs(a[k][j] - b[k][j]) <= 1,
            JSON.stringify([i, k, j, a[k][j], b[k][j]]),
          );
      }
    }
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
