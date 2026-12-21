const { localFiles, render, out } = require("../vtable/run.cjs");
const { build, sha } = require("../updesk/build.cjs");
const { chromium } = require("playwright");
const fs = require("node:fs");
const assert = require("node:assert/strict");
const JSZip = require("jszip");
const p = (s) => "<w:p>" + s + "</w:p>";
const t = (s) => '<w:r><w:t xml:space="preserve">' + s + "</w:t></w:r>";
const field = (code, value, simple = false) =>
  simple
    ? '<w:fldSimple w:instr="' +
      code.replaceAll('"', "&quot;") +
      '">' +
      t(value) +
      "</w:fldSimple>"
    : '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ' +
      code +
      ' </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>' +
      t(value) +
      '<w:r><w:fldChar w:fldCharType="end"/></w:r>';
async function input() {
  const z = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/format.docx"),
  );
  const body = [
    p(t("正文域显示检查")),
    p(
      '<w:bookmarkStart w:id="5" w:name="FigTest"/>' +
        t("图 ") +
        field("SEQ Figure \\* ARABIC", "1") +
        '<w:bookmarkEnd w:id="5"/>' +
        t(" 甲"),
    ),
    p(t("图 ") + field("SEQ Figure \\* ARABIC", "2") + t(" 乙")),
    p(
      t("参见 ") +
        field("REF FigTest \\h", "图 1") +
        t("，第 ") +
        field("PAGEREF FigTest \\h", "1") +
        t(" 页。"),
    ),
    p(t("日期 ") + field('DATE \\@ "yyyy-MM-dd"', "2001-01-01")),
    p(t("简单日期 ") + field('DATE \\@ "yyyy/MM/dd"', "2001/01/01", true)),
    p(t("当前页 ") + field("PAGE", "1") + t(" / ") + field("NUMPAGES", "1")),
    p(t("缓存 ") + field("DOCPROPERTY Example", "私有值")),
    p(
      t("全角日期 ") +
        field('DATE \\@ "yyyy.MM.dd" \\* DBCHAR', "２００１．０１．０１"),
    ),
    p(t("结束")),
  ].join("");
  const file = "word/document.xml";
  z.file(
    file,
    (await z.file(file).async("string")).replace(
      /<w:body>[\s\S]*?<w:sectPr>/,
      "<w:body>" + body + "<w:sectPr>",
    ),
  );
  return z.generateAsync({ type: "nodebuffer" });
}
async function inspect(page, report) {
  const measure = async (key) => {
    await page.waitForTimeout(220);
    const data = await page.evaluate(() => {
      const el = document.querySelector(".doc-page[contenteditable=true]");
      const rect = el.getBoundingClientRect();
      const read = (s) =>
        [...el.querySelectorAll(s)].map((e) => {
          const b = e.getBoundingClientRect();
          return {
            txt: e.textContent,
            instr: e.dataset.instrField || e.dataset.refField,
            x: b.x - rect.x,
            y: b.y - rect.y,
            w: b.width,
            h: b.height,
          };
        });
      const editor = window.__aidocs.editor;
      return {
        undo: editor.can().undo(),
        redo: editor.can().redo(),
        dirty: window.__aidocs.hasUnsavedChanges?.(),
        text: el.innerText,
        fields: read(".doc-ref-field"),
        codes: read(".doc-field-code"),
        body: window.__aidocs?.editor?.state.doc.textContent,
      };
    });
    await page
      .locator(".doc-page")
      .first()
      .screenshot({ path: out + "/" + report.side + "-" + key + ".png" });
    report[key] = data;
  };
  await page.locator(".doc-page > p").first().click();
  await measure("normal");
  await page.keyboard.press("Alt+F9");
  await measure("codes");
  await page.keyboard.press("Alt+F9");
  await measure("restored");
  if (report.side === "local") {
    await page.evaluate(() => {
      const f = document.createElement("input");
      f.id = "other";
      document.body.append(f);
      f.focus();
    });
    await page.keyboard.press("Alt+F9");
    assert.equal(await page.locator(".doc-field-code").count(), 0);
    await page.locator("#other").evaluate((el) => el.remove());
    await page.locator(".doc-page > p").first().click();
  }
  if (report.side.includes("Reopen")) return;
  await page.keyboard.press("F9");
  await measure("updated");
}
function verifyGuards() {
  const source = "src/packages/docx-engine/anchored-text.ts";
  const target = out + "/guards.cjs";
  require("esbuild").buildSync({
    entryPoints: [source],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: target,
  });
  const { patchAlignedText } = require(target);
  const xml = p(field("DATE", "old", true));
  const before = [{ text: "old", instrField: "DATE" }],
    after = [{ text: "fresh", instrField: "DATE" }];
  assert.equal(
    patchAlignedText(xml, before, after),
    xml.replace("old", "fresh"),
  );
  for (const bad of [
    xml.replace("DATE", "TIME"),
    xml.replace("w:instr", 'w:fldLock="true" w:instr'),
    xml.replace("old", "wrong"),
    xml.replace("old", "o</w:t></w:r><w:r><w:t>ld"),
    xml.replace("old", "</w:t><w:br/><w:t>old"),
    xml.replace(
      "old",
      '</w:t></w:r><w:fldSimple w:instr="DATE"><w:r><w:t>old</w:t></w:r></w:fldSimple><w:r><w:t>',
    ),
    p(t("old")),
  ]) {
    assert.equal(patchAlignedText(bad, before, after), null);
  }
  assert.equal(
    patchAlignedText(xml, before, [{ ...after[0], instrField: "TIME" }]),
    null,
  );
  assert.equal(
    patchAlignedText(xml, before, [{ ...after[0], text: "a\tb" }]),
    null,
  );
}
function compare(a, b) {
  let max = { x: 0, y: 0, w: 0, h: 0 };
  for (const r of [a, b]) {
    assert.deepEqual(r.normal, r.restored);
    assert.equal(r.normal.body, r.codes.body);
    assert.equal(r.normal.undo, false);
    assert.equal(r.codes.undo, false);
    assert.equal(r.codes.redo, false);
    if (r.side.startsWith("local")) {
      assert.equal(r.codes.dirty, false);
      if (r.updated) assert.equal(r.updated.dirty, true);
    }
    assert.equal(r.codes.codes.length, 6);
    assert.equal(r.normal.codes.length, 0);
    assert.equal(r.codes.fields.filter((f) => f.w === 0).length, 6);
    assert.match(r.normal.text, /图 1 甲\s+图 2 乙/);
    assert.match(r.normal.text, /参见 图 1，第 1 页。/);
    if (r.updated) {
      assert.match(r.updated.text, /日期 \d{4}-\d\d-\d\d/);
      assert.match(r.updated.text, /简单日期 \d{4}\/\d\d\/\d\d/);
      assert.match(
        r.updated.text,
        /全角日期 [０-９]{4}．[０-９]{2}．[０-９]{2}/,
      );
      assert.notEqual(r.normal.text, r.updated.text);
    } else assert.match(r.normal.text, /已复核 参见 图 1/);
  }
  for (const k of [
    "normal",
    "codes",
    "restored",
    ...(a.updated ? ["updated"] : []),
  ]) {
    assert.equal(a[k].text, b[k].text);
    for (const part of ["fields", "codes"]) {
      const up = a[k][part],
        local = b[k][part];
      assert.deepEqual(
        up.map((f) => [f.txt, f.instr]),
        local.map((f) => [f.txt, f.instr]),
      );
      for (const key of Object.keys(max))
        for (const [i, f] of up.entries())
          max[key] = Math.max(max[key], Math.abs(f[key] - local[i][key]));
    }
  }
  assert(
    max.x <= 1 && max.y <= 2 && max.w <= 1 && max.h <= 2,
    JSON.stringify(max),
  );
  return max;
}
async function main() {
  verifyGuards();

  console.log(out);
  const bytes = await input();
  fs.writeFileSync(out + "/input.docx", bytes);
  const { files, meta } = await build();
  const own = await localFiles(files["index.html"]);
  const summary = {
    rev: meta.rev,
    input: sha(bytes),
    local: sha(own["main.js"]),
    up: sha(files["main.js"]),
  };
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    for (const side of ["up", "local", "upReopen", "localReopen"]) {
      const reopen = side.includes("Reopen"),
        isLocal = side.startsWith("local");
      const before = reopen ? fs.readFileSync(out + "/fields.docx") : bytes;
      summary[side + "Report"] = await render(
        browser,
        isLocal ? own : files,
        isLocal,
        before,
        reopen ? "reopen" : "fields",
        {
          ready: ".doc-page > p",
          inspect: async (page, report) => {
            report.side = side;
            await inspect(page, report);
          },
          edit:
            side === "local"
              ? async (page) => {
                  await page.locator('.doc-page > p[data-idx="3"]').click();
                  await page.keyboard.press("Home");
                  await page.keyboard.insertText("已复核 ");
                }
              : undefined,
        },
      );
    }
    const saved = fs.readFileSync(out + "/fields.docx");
    const xml = async (b) =>
      (await JSZip.loadAsync(b)).file("word/document.xml").async("string");
    const before = await xml(bytes),
      after = await xml(saved);
    const instr = (s) =>
      s.match(
        /<w:instrText.*?<\/w:instrText>|<w:fldSimple[^>]*>|<w:bookmark(?:Start|End)[^>]*>/g,
      );
    assert.deepEqual(instr(before), instr(after));
    assert.equal(instr(before).length, 12);
    assert.equal(
      summary.upReopenReport.normal.text,
      summary.upReport.updated.text.replace("参见", "已复核 参见"),
    );
    summary.max = compare(summary.upReport, summary.localReport);
    summary.reopenMax = compare(
      summary.upReopenReport,
      summary.localReopenReport,
    );
    summary.saved = sha(saved);
    console.log("verified", summary.max, summary.reopenMax);
  } finally {
    await browser.close();
    fs.writeFileSync(out + "/summary.json", JSON.stringify(summary, null, 2));
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
