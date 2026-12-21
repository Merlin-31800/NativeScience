// Run node tests/dw001-qa/swarm/vmath/run.cjs from the repository root.
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const sha = (data) =>
  require("node:crypto").createHash("sha256").update(data).digest("hex");
const { chromium } = require("playwright");
const JSZip = require("jszip");
const { bundle } = require("../../paired-tools.cjs");
fs.mkdirSync(".tmp/vmath", { recursive: true });
const dir = fs.mkdtempSync(".tmp/vmath/run-");
console.log(dir);
const write = (file, b) => fs.writeFileSync(path.join(dir, file), b);
const run = (t, pr = "") =>
  "<m:r>" +
  (pr ? "<m:rPr>" + pr + "</m:rPr>" : "") +
  "<m:t>" +
  t +
  "</m:t></m:r>";
const text = (t) => "<w:r><w:t>" + t + "</w:t></w:r>";
const math = (m) => "<m:oMath>" + m + "</m:oMath>";
const inline = (before, m, after, ind = "") =>
  "<w:p>" + ind + text(before) + math(m) + text(after) + "</w:p>";
const display = (m) => "<w:p><m:oMathPara>" + math(m) + "</m:oMathPara></w:p>";
const power =
  "<m:sSubSup><m:e>" +
  run("x") +
  "</m:e><m:sub>" +
  run("i") +
  "</m:sub><m:sup>" +
  run("2") +
  "</m:sup></m:sSubSup>";
const root =
  '<m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg/><m:e>' +
  power +
  run("+1") +
  "</m:e></m:rad>";
const frac =
  "<m:f><m:num>" + root + "</m:num><m:den>" + run("α+β") + "</m:den></m:f>";
const op = (ch, loc = "") =>
  '<m:nary><m:naryPr><m:chr m:val="' +
  ch +
  '"/>' +
  loc +
  "</m:naryPr><m:sub>" +
  run("0") +
  "</m:sub><m:sup>" +
  run("n") +
  "</m:sup><m:e>" +
  power +
  "</m:e></m:nary>";
const styled =
  run("R", '<m:scr m:val="double-struck"/>') +
  run("∋") +
  run("X", '<m:sty m:val="b"/>') +
  run("+") +
  run("B", '<m:scr m:val="script"/>') +
  run("−") +
  run("H", '<m:scr m:val="fraktur"/>') +
  run("=") +
  run("α", '<m:sty m:val="bi"/>');
const body = [
  "<w:p>" + text("公式排版检查  ·  DOCX") + "</w:p>",
  inline(
    "下标与上标：",
    power,
    "，与正文基线比较。",
    '<w:pPr><w:ind w:firstLine="480"/></w:pPr>',
  ),
  inline("根号与分数：", frac, "，测试上下空间。"),
  inline("数学字体：", styled, "。"),
  inline("二重积分：", op("∬"), "；显式上下限："),
  inline("积分：", op("∬", '<m:limLoc m:val="undOvr"/>'), "。"),
  inline("求和：", op("∑"), "。"),
  display(frac + run("=") + op("∑")),
  display('<m:r><w:rPr><w:sz w:val="34"/></w:rPr><m:t>π≈3.14</m:t></m:r>'),
  display(power).replace(
    "<w:p>",
    '<w:p><w:pPr><w:rPr><w:sz w:val="30"/></w:rPr></w:pPr>',
  ),
  "<w:p>" + text("下一行正文不应被公式遮住。") + "</w:p>",
].join("");
async function seed(page) {
  const zip = await JSZip.loadAsync(
    Buffer.from(
      await page.evaluate(async () => [...(await app.buildBlankDocx())]),
    ),
  );
  const xml = await zip.file("word/document.xml").async("string");
  let doc = xml.replace("<w:p/>", body);
  assert.notEqual(xml, doc);
  if (!doc.includes("xmlns:m="))
    doc = doc.replace(
      "<w:document ",
      '<w:document xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" ',
    );
  zip.file("word/document.xml", doc);
  return zip.generateAsync({ type: "nodebuffer" });
}
async function inspect(bytes) {
  const a = window.app;
  const host = document.querySelector(".doc-zoom");
  window.editor?.destroy();
  host.replaceChildren();
  const start = performance.now();
  const parsed = await a.parseDocx(new Uint8Array(bytes));
  const ed = (window.editor = new a.Editor({
    element: host,
    extensions: a.editorExtensions,
    content: a.blocksToPmDoc(parsed.blocks, parsed.sections),
    editorProps: { attributes: { class: "doc-page" } },
  }));
  const ms = performance.now() - start;
  window.commitTest = async () => {
    ed.view.dispatch(
      ed.state.tr.insertText("!", ed.state.doc.content.size - 1),
    );
    const plan = a.pmDocToSavePlan(ed.getJSON(), parsed.blocks);
    return [...(await a.saveDocx(parsed, plan.saveBlocks))];
  };
  const page = ed.view.dom;
  page.blur();
  await document.fonts.ready;
  await new Promise((r) =>
    requestAnimationFrame(() => requestAnimationFrame(r)),
  );
  const rect = (el) => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return { x, y, width, height };
  };
  const rows = [...page.children].map((e) => ({
    cls: e.className,
    box: rect(e),
    text: e.innerText,
  }));
  const formulas = [...page.querySelectorAll("math")].map((e) => ({
    box: rect(e),
    mml: e.outerHTML,
    font: getComputedStyle(e).fontFamily,
    size: getComputedStyle(e).fontSize,
    leaves: [...e.querySelectorAll("mi,mo,mn,mtext")].map((n) => ({
      text: n.textContent,
      ...rect(n),
    })),
  }));
  const styled = String.raw`\mathbb{R}+\mathbf{X}+\mathcal{B}+\mathfrak{H}+\boldsymbol{\alpha}`;
  const styledOmml = a.latexToOmml(styled);
  return {
    ms,
    rows,
    formulas,
    styledOmml,
    reverse: a.ommlToLatex("<m:oMath>" + styledOmml + "</m:oMath>"),
  };
}
async function main() {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const report = { browser: browser.version() };
  try {
    let bytes;
    for (const local of [false, true]) {
      const name = local ? "local" : "up";
      const page = await browser.newPage({
        offline: true,
        viewport: { width: 800, height: 800 },
        locale: "zh-CN",
      });
      const errors = [];
      page.on("pageerror", (e) => errors.push(String(e)));
      await page.route("**/*", (r) => r.abort());
      await page.route(
        "https://fixture.invalid/",
        (r) =>
          r.fulfill({
            contentType: "text/html",
            body: '<!doctype html><html><body><div class="doc-zoom"></div></body></html>',
          }),
        { times: 1 },
      );
      await page.goto("https://fixture.invalid/");
      let css;
      const code = await bundle(local, (r) => {
        css = fs.readFileSync(r + "/styles.css", "utf8");
        return (
          "export {buildBlankDocx,parseDocx,saveDocx,latexToOmml,ommlToLatex} from '@genoffice/docx-engine';export {blocksToPmDoc,pmDocToSavePlan} from './" +
          r +
          "/editor/convert'"
        );
      });
      await page.addStyleTag({ content: css });
      await page.addStyleTag({
        content:
          "body{padding:20px;background:white}.doc-page{position:relative;width:700px;min-height:600px}",
      });
      await page.addScriptTag({ content: code });
      if (!bytes) {
        bytes = await seed(page);
        write("input.docx", bytes);
        report.input = sha(bytes);
      }
      const first = await page.evaluate(inspect, [...bytes]);
      // Paper content only. Native page shadows differ to the left of x=50.
      const clip = { x: 60, y: 60, width: 675, height: 540 };
      const image = await page.screenshot({
        clip,
        caret: "hide",
        animations: "disabled",
      });
      write(name + ".png", image);
      report[name] = {
        first,
        bundle: sha(code),
        css: sha(css),
        image: sha(image),
        errors,
      };
      console.log(
        name,
        first.rows.map((r) => r.box.height),
        first.formulas.map((f) => f.leaves.map((l) => l.text).join("")),
      );
      const edited = Buffer.from(
        await page.evaluate(() => window.commitTest()),
      );
      write(name + ".docx", edited);
      const zip = await JSZip.loadAsync(edited, { checkCRC32: true });
      const xml = await zip.file("word/document.xml").async("string");
      const omml = xml.match(/<m:oMath>[\s\S]*?<\/m:oMath>/g);
      assert.deepEqual(omml, body.match(/<m:oMath>[\s\S]*?<\/m:oMath>/g));
      assert(xml.includes("下一行正文不应被公式遮住。!"));
      const reopened = await page.evaluate(inspect, [...edited]);
      report[name].reopened = reopened;
      const second = await page.screenshot({
        clip,
        caret: "hide",
        animations: "disabled",
      });
      report[name].reopenImage = sha(second);
      write(name + "-reopened.png", second);
      // Use Chromium's CSS zoom, as on the document canvas.
      await page.setViewportSize({ width: 1050, height: 900 });
      await page
        .locator(".doc-zoom")
        .evaluate((el) => (el.style.zoom = "1.25"));
      const zoomed = await page.evaluate(inspect, [...bytes]);
      report[name].zoomed = zoomed;
      const zoomClip = await page.locator(".doc-page").evaluate((el) => {
        const r = el.getBoundingClientRect();
        return {
          x: Math.ceil(r.left) + 10,
          y: Math.ceil(r.top) + 10,
          width: Math.floor(r.width) - 20,
          height: Math.floor(r.height) - 20,
        };
      });
      const third = await page.screenshot({
        clip: zoomClip,
        caret: "hide",
        animations: "disabled",
      });
      report[name].zoomImage = sha(third);
      write(name + "-125.png", third);
      // Keep full-page evidence. Compare pixels from the first formula row
      // onward separately: Chrome varies the title's final X at 125%.
      const top = Math.floor(zoomed.rows[1].box.y) - 4;
      report[name].zoomMathImage = sha(
        await page.screenshot({
          clip: {
            ...zoomClip,
            y: top,
            height: zoomClip.y + zoomClip.height - top,
          },
          caret: "hide",
          animations: "disabled",
        }),
      );
      await page.close();
    }
  } finally {
    write("report.json", JSON.stringify(report, null, 2));
    await browser.close();
  }
  for (const side of [report.up, report.local]) {
    assert.deepEqual(side.errors, []);
    const { formulas, rows } = side.first;
    assert.equal(formulas.length, 9);
    assert.equal(rows.length, 11);
    assert.deepEqual(side.reopened.formulas, formulas);
    assert.equal(side.reopened.rows.at(-1).text, "下一行正文不应被公式遮住。!");
    assert(side.zoomed.formulas[6].box.width > formulas[6].box.width * 1.15);
    assert.match(formulas[0].mml, /<msubsup>/);
    assert.match(formulas[1].mml, /<mfrac>.*<msqrt>/);
    assert.equal(formulas[2].leaves.map((n) => n.text).join(""), "ℝ∋𝐗+ℬ−ℌ=𝜶");
    assert.match(formulas[3].mml, /<msubsup><mo[^>]*>∬/);
    assert.match(formulas[4].mml, /<munderover><mo[^>]*>∬/);
    assert.match(formulas[5].mml, /<munderover><mo[^>]*>∑/);
    assert(Math.abs(parseFloat(formulas[7].size) - (34 * 2) / 3) < 0.001);
    assert(Math.abs(parseFloat(formulas[8].size) - 20) < 0.001);
    for (const [i, f] of formulas.entries()) {
      const above = rows[i].box,
        below = rows[i + 2].box;
      assert(f.leaves.length > 0);
      for (const leaf of f.leaves) {
        assert(leaf.width > 0 && leaf.height > 0, leaf.text);
        assert(
          leaf.y >= above.y + above.height && leaf.y + leaf.height <= below.y,
          leaf.text,
        );
        assert(
          leaf.x >= rows[i + 1].box.x &&
            leaf.x + leaf.width <= rows[i + 1].box.x + rows[i + 1].box.width,
        );
      }
    }
    assert.match(side.first.reverse, /mathbb/);
  }
  assert.deepEqual(report.up.first.formulas, report.local.first.formulas);
  assert.deepEqual(report.up.first.rows, report.local.first.rows);
  assert.equal(report.up.first.styledOmml, report.local.first.styledOmml);
  assert.equal(report.up.first.reverse, report.local.first.reverse);
  assert.deepEqual(report.up.zoomed.formulas, report.local.zoomed.formulas);
  assert.deepEqual(report.up.zoomed.rows, report.local.zoomed.rows);
  assert.equal(report.up.zoomMathImage, report.local.zoomMathImage);
  assert.equal(report.up.image, report.local.image);
  assert.equal(report.up.reopenImage, report.local.reopenImage);
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
