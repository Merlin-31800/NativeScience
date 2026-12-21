// Synthetic manuscript opened by the two production DOCX parsers and editors.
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
const manuscript = [
  para("Heading1", run("一、材料的电导率与溶解特性")),
  para(
    "Normal",
    run("摘要：") +
      run(
        "本实验使用不同温度下的水溶液进行对照，记录时间为 24 ms。实验方案重复进行三次，所有样品均使用相同的测量条件。",
      ),
  ),
  para(
    "Normal",
    run("水分子 H") +
      run("2", '<w:vertAlign w:val="subscript"/>') +
      run("O 的扩散系数为 2.3 × 10") +
      run("−9", '<w:vertAlign w:val="superscript"/>') +
      run(" m²/s。"),
  ),
  para("Heading2", run("1.1  材料与方法")),
  para(
    "Exact",
    run(
      "固定行距：在 25 °C 下，测定各样品的电导率，观察不同浓度对结果的影响。",
    ),
  ),
  para("Minimum", run("最小行距：用相同体积的去离子水配制样品。")),
  para("Other", run("独立样式：与默认段落样式无继承关系。")),
  para(
    "Normal",
    run("直接固定行距：样品 A 组与 B 组。"),
    spacing(480, "exact"),
  ),
  para("Normal", run("直接最小行距：仪器校准完成。"), spacing(510, "atLeast")),
  para("Normal", run("双倍行距：测量结果如表 1 所示。"), spacing(480)),
  para(
    "Normal",
    run("结论：测量重复性良好。", "<w:b/>"),
    spacing(240, "auto", 200, 0),
  ),
];
async function doc() {
  const z = new JSZip(),
    put = (f, s) => z.file(f, s, { date: new Date(2001, 0, 1) });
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
      style(
        "Heading1",
        spacing(320, "auto", 0, 240) + '<w:outlineLvl w:val="0"/>',
        '<w:b/><w:sz w:val="36"/>',
      ) +
      style(
        "Heading2",
        spacing(300, "auto", 180, 160) + '<w:outlineLvl w:val="1"/>',
        '<w:b/><w:sz w:val="28"/>',
      ) +
      style("Exact", spacing(480, "exact")) +
      style("Minimum", spacing(540, "atLeast")) +
      style("Other", "") +
      "</w:styles>",
  );
  return z.generateAsync({ type: "nodebuffer" });
}
async function render(input) {
  const a = window.app;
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
  window.snapshot = () => JSON.stringify(editor.getJSON());
  editor.storage.listNumbering.styles = parsed.styles;
  await document.fonts.ready;
  await new Promise((r) =>
    requestAnimationFrame(() => requestAnimationFrame(r)),
  );
  const page = editor.view.dom;
  const origin = page.getBoundingClientRect();
  const rows = [...page.children].map((p) => {
    const range = document.createRange();
    const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
    const lines = [],
      scripts = [],
      chinese = [];
    let text = "",
      t;
    while ((t = walker.nextNode())) {
      if (t.parentElement.closest(".doc-heading-fold-toggle")) continue;
      text += t.data;
      for (const m of t.data.matchAll(/[方法甲乙]/g)) {
        range.setStart(t, m.index);
        range.setEnd(t, m.index + 1);
        const box = range.getBoundingClientRect();
        chinese.push([
          box.x - origin.x,
          box.y - origin.y,
          box.width,
          box.height,
        ]);
      }
      range.selectNodeContents(t);
      const align = getComputedStyle(t.parentElement).verticalAlign;
      if (align === "super" || align === "sub")
        scripts.push([
          align,
          range.getBoundingClientRect().y - p.getBoundingClientRect().y,
        ]);
      for (const b of range.getClientRects())
        lines.push([b.x - origin.x, b.y - origin.y, b.width, b.height]);
    }
    const rect = p.getBoundingClientRect();
    const css = getComputedStyle(p);
    return {
      text,
      top: rect.top - origin.top,
      height: rect.height,
      shift: css.top,
      lh: css.lineHeight,
      spacing: [css.marginTop, css.marginBottom],
      font: css.fontFamily,
      size: css.fontSize,
      lines,
      scripts,
      chinese,
      html: p.outerHTML,
    };
  });
  return { css, rows, doc: page.className };
}
async function main() {
  const input = await doc(),
    format = fs.readFileSync("tests/dw001-qa/layout/inputs/format.docx");
  fs.mkdirSync(".tmp/vtext", { recursive: true });
  const dir = fs.mkdtempSync(".tmp/vtext/run-");
  console.log(dir);
  fs.writeFileSync(dir + "/sample.docx", input);
  const browser = await chromium.launch({ headless: true, channel: "chrome" });
  const results = {
    format: hash(format),
    input: hash(input),
    browser: browser.version(),
  };
  try {
    for (const local of [false, true]) {
      const label = local ? "local" : "up";
      const code = await bundle(
        local,
        (r) =>
          "export {parseDocx} from '@genoffice/docx-engine';export {blocksToPmDoc,pmDocOptions} from './" +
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
      if (local) {
        const initial = await p.evaluate(() => window.snapshot());
        const heading = p.locator("#mount h1");
        const control = heading.locator(".doc-heading-fold-toggle");
        await heading.hover();
        await p.waitForTimeout(210);
        await p.locator(".doc-page").screenshot({ path: dir + "/hover.png" });
        const widget = await control.boundingBox();
        const h = await heading.boundingBox();
        assert(
          widget && widget.x + widget.width <= h.x,
          "fold widget covers heading",
        );
        await control.click({ timeout: 2000 });
        await p
          .locator("#mount p")
          .first()
          .waitFor({ state: "hidden", timeout: 2000 });
        assert.equal(await control.getAttribute("aria-label"), "expand");
        assert.equal(await p.evaluate(() => window.snapshot()), initial);
        await p.locator(".doc-page").screenshot({ path: dir + "/folded.png" });
        await control.click({ timeout: 2000 });
        await p
          .locator("#mount p")
          .first()
          .waitFor({ state: "visible", timeout: 2000 });
        assert.equal(await control.getAttribute("aria-label"), "collapse");
        assert.equal(await p.evaluate(() => window.snapshot()), initial);
        assert.equal(await p.locator("#mount .doc-collapsed-block").count(), 0);
        assert.match(
          await heading.evaluate((h) => getComputedStyle(h).fontSynthesis),
          /weight/,
        );
      }

      const second = await open(format);
      const formatPng = await p
        .locator(".doc-page")
        .screenshot({ path: dir + "/" + label + "-format.png" });
      const boxes = second.rows.slice(0, 3).map((r) => r.chinese);
      assert.deepEqual(
        boxes.map((a) => a.length),
        [2, 2, 2],
      );
      const ink = await p.evaluate(
        async ({ data, boxes }) => {
          const img = new Image();
          img.src = "data:image/png;base64," + data;
          await img.decode();
          const c = document.createElement("canvas");
          c.width = img.width;
          c.height = img.height;
          const ctx = c.getContext("2d");
          ctx.drawImage(img, 0, 0);
          return boxes.map((row) =>
            row.reduce((sum, [x, y, w, h]) => {
              const pixels = ctx.getImageData(
                Math.round(x),
                Math.round(y),
                Math.round(w),
                Math.round(h),
              ).data;
              let ink = 0;
              for (let i = 0; i < pixels.length; i += 4)
                ink += 1 - (pixels[i] + pixels[i + 1] + pixels[i + 2]) / 765;
              return sum + Math.round(ink);
            }, 0),
          );
        },
        { data: formatPng.toString("base64"), boxes },
      );
      results[label] = {
        ...result,
        bundle: hash(code),
        style: hash(style),
        png: hash(png),
        ink,
        boxes,
        formatPng: hash(formatPng),
      };
      console.log({ ink });
      console.table(
        result.rows.map(({ text, top, height, shift, lh, spacing, lines }) => [
          text.slice(0, 5),
          top,
          height,
          shift,
          lh,
          spacing.join("/"),
          lines[0]?.[1],
          lines.at(-1)?.[1],
        ]),
      );
      await p.close();
    }

    const rows = results.local.rows;
    assert.equal(rows.length, manuscript.length);
    assert.equal(results.up.rows.length, rows.length);
    const stats = rows.map((row, i) => {
      const ref = results.up.rows[i];
      assert.equal(row.text, ref.text);
      assert.deepEqual(row.spacing, ref.spacing);
      assert.equal(row.size, ref.size);
      const box = (r) => [
        Math.min(...r.lines.map((b) => b[0])),
        Math.min(...r.lines.map((b) => b[1])),
        Math.max(...r.lines.map((b) => b[0] + b[2])),
        Math.max(...r.lines.map((b) => b[1] + b[3])),
      ];
      const [left, top, right, bottom] = box(row);
      assert(
        left >= 95 && right <= 699 && top > 0 && bottom < 824 && bottom > top,
      );
      if (i) assert(top > box(rows[i - 1])[3], "overlapping paragraphs");
      const diff = box(row).map((v, k) => v - box(ref)[k]);
      return {
        i,
        diff,
        top: row.top - ref.top,
        height: row.height - ref.height,
      };
    });
    results.geometry = stats;
    console.log(stats);
    assert.deepEqual(
      rows[2].scripts.map(([align]) => align),
      ["sub", "super"],
    );
    assert.deepEqual(rows[2].scripts, results.up.rows[2].scripts);
    // Limits for this Chrome fixture only. Keep exact and minimum line spacing within a fraction of a pixel.
    for (const { i, diff, top, height } of stats) {
      assert(
        Math.abs(top) < ([4, 5, 7, 8].includes(i) ? 0.15 : 1.1) &&
          Math.abs(height) < 1.1,
        "paragraph geometry " + i,
      );
      assert(
        diff.every((d, k) => Math.abs(d) < (k % 2 ? 1.1 : 0.05)),
        "glyph bounds " + i,
      );
    }
    results.local.ink.forEach((value, i) =>
      assert(
        value > 0 && Math.abs(value / results.up.ink[i] - 1) < 0.1,
        "CJK weight " + i,
      ),
    );
  } finally {
    fs.writeFileSync(dir + "/result.json", JSON.stringify(results, null, 2));
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
