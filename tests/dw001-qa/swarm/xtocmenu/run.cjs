// CTX-047. Exercise real context menus with a stale Word TOC and an ordinary link.
const fs = require("node:fs");
const assert = require("node:assert/strict");
const JSZip = require("jszip");
const { chromium } = require("playwright");
const { build, sha } = require("../updesk/build.cjs");
const { localFiles, render, out } = require("../vtable/run.cjs");

async function fixture(locked) {
  const zip = new JSZip();
  function put(path, text) {
    zip.file(path, text, { date: new Date("2000-01-01T00:00:00Z") });
  }
  const relation = (kind, to) =>
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/' +
    kind +
    '" Target="' +
    to +
    '"/></Relationships>';
  const ns =
    'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  put(
    "[Content_Types].xml",
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>',
  );
  put("_rels/.rels", relation("officeDocument", "word/document.xml"));
  put("word/_rels/document.xml.rels", relation("styles", "styles.xml"));
  const style = (id, level = "") =>
    '<w:style w:type="paragraph" w:styleId="' +
    id +
    '"' +
    (id === "Normal" ? ' w:default="1"' : "") +
    '><w:name w:val="' +
    id +
    '"/><w:pPr><w:spacing w:after="120" w:line="350"/>' +
    level +
    "</w:pPr></w:style>";
  put(
    "word/styles.xml",
    "<w:styles " +
      ns +
      ">" +
      style("Normal") +
      style("Heading1", '<w:outlineLvl w:val="0"/>') +
      style("TOC1") +
      "</w:styles>",
  );
  const run = (str) => "<w:r><w:t>" + str + "</w:t></w:r>";
  const fld = (str) => '<w:r><w:fldChar w:fldCharType="' + str + '"/></w:r>';
  const tocRow = (i) =>
    '<w:p><w:pPr><w:pStyle w:val="TOC1"/><w:tabs><w:tab w:val="right" w:leader="dot" w:pos="8400"/></w:tabs></w:pPr>' +
    (i === 1
      ? '<w:r><w:fldChar w:fldCharType="begin"' +
        (locked ? ' w:fldLock="true"' : "") +
        '/></w:r><w:r><w:instrText xml:space="preserve"> TOC \\o "1-1" \\h \\z \\u </w:instrText></w:r>' +
        fld("separate")
      : "") +
    '<w:hyperlink w:anchor="_Toc' +
    i +
    '">' +
    run("旧题" + i) +
    "<w:r><w:tab/></w:r>" +
    fld("begin") +
    "<w:r><w:instrText> PAGEREF _Toc" +
    i +
    " \\h </w:instrText></w:r>" +
    fld("separate") +
    run("9" + i) +
    fld("end") +
    "</w:hyperlink>" +
    (i === 2 ? fld("end") : "") +
    "</w:p>";
  const heading = (i) =>
    '<w:p><w:pPr><w:pStyle w:val="Heading1"/>' +
    (i === 2 ? "<w:pageBreakBefore/>" : "") +
    '</w:pPr><w:bookmarkStart w:id="' +
    i +
    '" w:name="_Toc' +
    i +
    '"/>' +
    run(i === 1 ? "材料与方法" : "结果与讨论") +
    '<w:bookmarkEnd w:id="' +
    i +
    '"/></w:p>';
  put(
    "word/document.xml",
    "<w:document " +
      ns +
      "><w:body>" +
      tocRow(1) +
      tocRow(2) +
      '<w:p><w:hyperlink w:anchor="_Toc2">' +
      run("普通内部链接") +
      "</w:hyperlink></w:p>" +
      heading(1) +
      "<w:p>" +
      run("实验过程") +
      "</w:p>" +
      heading(2) +
      '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:left="1440" w:right="1440" w:top="1440" w:bottom="1440"/></w:sectPr></w:body></w:document>',
  );
  return zip.generateAsync({ type: "nodebuffer" });
}

async function rows(page) {
  return page.locator(".doc-page .doc-toc-line").evaluateAll((els) =>
    els.map((e) => {
      const title = e.querySelector(".doc-toc-title"),
        num = e.querySelector(".doc-toc-page");
      const box = e.closest(".doc-page").getBoundingClientRect();
      const t = title.getBoundingClientRect(),
        n = num.getBoundingClientRect();
      return {
        title: title.innerText,
        page: num.innerText,
        layout: [t.left - box.left, t.top - box.top, n.right - box.left],
      };
    }),
  );
}
const stale = [
  ["旧题1", "91"],
  ["旧题2", "92"],
];
const fresh = [
  ["材料与方法", "1"],
  ["结果与讨论", "2"],
];
const contents = (arr) => arr.map((r) => [r.title, r.page]);
async function main() {
  console.log(out);
  const { files, meta } = await build(),
    own = await localFiles(files["index.html"]);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const data = { browser: browser.version(), rev: meta.rev };
  try {
    for (const key of ["edit", "reopen", "locked"]) {
      const bytes =
        key === "reopen"
          ? fs.readFileSync(out + "/edit.docx")
          : await fixture(key === "locked");
      if (key === "edit") fs.writeFileSync(out + "/input.docx", bytes);
      const results = (data[key] = { input: sha(bytes) });
      if (key === "reopen") {
        const z = await JSZip.loadAsync(bytes);
        const xml = await z.file("word/document.xml").async("string");
        assert.equal((xml.match(/<w:instrText[^>]*>\s*TOC /g) || []).length, 1);
        assert(!xml.includes("旧题"));
        const original = await JSZip.loadAsync(
          fs.readFileSync(out + "/input.docx"),
        );
        const before = await original.file("word/document.xml").async("string");
        const link = '<w:p><w:hyperlink w:anchor="_Toc2">';
        assert(before.includes(link) && xml.includes(link));
        assert.equal(
          xml.slice(xml.indexOf(link)),
          before.slice(before.indexOf(link)),
        );
      }
      for (const local of [false, true]) {
        const side = local ? "local" : "up",
          rec = (results[side] = {});
        const shot = (p, name) =>
          p.screenshot({
            path: out + "/" + side + "-" + key + "-" + name + ".png",
          });
        await render(browser, local ? own : files, local, bytes, key, {
          ready: ".doc-page .doc-toc-line",
          height: 940,
          inspect: async (p, report) => {
            rec.openMs = report.visibleMs;
            rec.before = await rows(p);
            console.log(side, key, rec.before);
            assert.deepEqual(
              contents(rec.before),
              key === "reopen" ? fresh : stale,
            );
            assert.equal(
              await p
                .locator(".doc-page a")
                .filter({ hasText: "普通内部链接" })
                .count(),
              1,
            );
            if (key === "reopen") return;
            const menu = p.locator(".ctx-menu").first();
            const update = menu.getByText("更新目录", { exact: true });
            const ordinary = p
              .locator(".doc-page a")
              .filter({ hasText: "普通内部链接" });
            await ordinary.click({ button: "right" });
            await menu.waitFor();
            await shot(p, "ordinary");
            rec.ordinary = await update.count();
            assert.equal(rec.ordinary, 0);
            await p.keyboard.press("Escape");
            await menu.waitFor({ state: "hidden" });
            const target = p.locator(".doc-page .doc-toc-line").nth(1);
            await target
              .locator(key === "edit" ? ".doc-toc-page" : ".doc-toc-title")
              .click({ button: "right" });
            await menu.waitFor();
            await shot(p, "toc");
            rec.menu = await menu.innerText();
            console.log(side, rec.menu.split("\n").join(" "));
            assert.equal(await update.count(), 1);
            const start = performance.now();
            await update.click();
            await p.evaluate(
              () =>
                new Promise((done) =>
                  requestAnimationFrame(() =>
                    requestAnimationFrame(() => done(true)),
                  ),
                ),
            );
            rec.twoFramesMs = performance.now() - start;
            await p.waitForTimeout(480);
            await shot(p, "after");
            rec.after = await rows(p);
            console.log("after", rec.after);
            assert.deepEqual(
              contents(rec.after),
              key === "locked" ? stale : fresh,
            );
            assert.equal(await menu.count(), 0);
          },
          edit: local && key === "edit" ? async () => {} : undefined,
        });
      }
      results.delta = 0;
      for (const phase of key === "reopen" ? ["before"] : ["before", "after"]) {
        results.up[phase].forEach((r, i) =>
          r.layout.forEach((v, j) => {
            const delta = Math.abs(results.local[phase][i].layout[j] - v);
            assert(delta < 1, key + " " + phase + " exceeds 1 CSS px");
            results.delta = Math.max(results.delta, delta);
          }),
        );
      }
    }
  } finally {
    fs.writeFileSync(out + "/ctx.json", JSON.stringify(data, null, 2));
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
