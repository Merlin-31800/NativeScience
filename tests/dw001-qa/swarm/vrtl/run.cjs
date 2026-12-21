const fs = require("node:fs"),
  path = require("node:path"),
  assert = require("node:assert/strict");
const { chromium } = require("playwright");
const JSZip = require("jszip");
const { createRequire } = require("node:module");
const { compileFunction } = require("node:vm");
// Reuse the two existing renderer drivers with isolated evidence directories.
function scoped(entry) {
  const filename = require.resolve(entry);
  const source = fs
    .readFileSync(filename, "utf8")
    .replaceAll(".tmp/updesk", ".tmp/vrtl/updesk")
    .replaceAll(".tmp/vtable", ".tmp/vrtl");
  const mod = { exports: {} };
  compileFunction(source, ["module", "require", "__dirname"], { filename })(
    mod,
    createRequire(filename),
    path.dirname(filename),
  );
  return mod.exports;
}
const { localFiles, render, out } = scoped("../vtable/run.cjs");
const { build, sha } = scoped("../updesk/build.cjs");
const bidi = "<w:bidi/>",
  rtl = "<w:rtl/>",
  styled = '<w:pStyle w:val="RTL"/>';
const cases = [
  ["leading", "", [["Review #12"]]],
  ["arabic", bidi, [["التقرير 12/1/2026 رقم 123.45", rtl]]],
  ["hebrew", bidi, [["הסכום: 10-25 + 11:45 (USD)", rtl]]],
  ["split", bidi, [["وقت 12", rtl], ["/"], ["24", rtl], ["-"], ["36", rtl]]],
  ["arabic-digits", bidi, [["نتيجة ١٢/٠٣/٢٠٢٥، ٤٥٫٦", rtl]]],
  ["persian-digits", bidi, [["روز ۱۲+۳۴-۵۶", rtl]]],
  ["punctuation", bidi, [["السرعة 1,234.56 الساعة 12:34", rtl]]],
  ["rtl-off", bidi, [["שעה 12/24/36", '<w:rtl w:val="0"/>']]],
  ["ltr", "", [["Report 10/3/2024 at 12:34"]]],
  ["auto", "", [["עברית 42 ABC 123"]]],
  ["mixed", bidi, [["المشروع: ", rtl], ["ID 31-4"], [" باللغة", rtl]]],
  ["align-left", bidi + '<w:jc w:val="left"/>', [["سعر 9.99", rtl]]],
  ["align-right", bidi + '<w:jc w:val="right"/>', [["סך הכל 29", rtl]]],
  ["style", styled, [["Invoice 42"]]],
  [
    "style-rtl",
    styled + '<w:jc w:val="left"/>',
    [
      ["Part 42 ", rtl],
      ["סעיף 1", rtl],
    ],
  ],
  ["style-off", styled + '<w:bidi w:val="0"/>', [["Invoice LTR 7"]]],
  ["style-number", styled, [["98/76", rtl]]],
  [
    "style-indent",
    styled + '<w:ind w:left="720" w:right="1440"/>',
    [["Unit 123"]],
  ],
];
async function input() {
  const z = new JSZip(),
    date = new Date(2001, 0, 1),
    put = (name, body) => z.file(name, body, { date });
  const w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const rel =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/";
  const relations = (type, target) =>
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="' +
    rel +
    type +
    '" Target="' +
    target +
    '"/></Relationships>';
  put(
    "[Content_Types].xml",
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>',
  );
  put("_rels/.rels", relations("officeDocument", "word/document.xml"));
  put("word/_rels/document.xml.rels", relations("styles", "styles.xml"));
  put(
    "word/styles.xml",
    '<w:styles xmlns:w="' +
      w +
      '"><w:style w:type="paragraph" w:styleId="RTL"><w:name w:val="RTL"/><w:pPr><w:bidi/></w:pPr></w:style></w:styles>',
  );
  const body = cases
    .map(
      ([, p, runs]) =>
        "<w:p><w:pPr>" +
        p +
        '<w:spacing w:before="0" w:after="60" w:line="520" w:lineRule="exact"/></w:pPr>' +
        runs
          .map(
            ([text, r = ""]) =>
              '<w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/><w:sz w:val="24"/><w:szCs w:val="24"/>' +
              r +
              '</w:rPr><w:t xml:space="preserve">' +
              text +
              "</w:t></w:r>",
          )
          .join("") +
        "</w:p>",
    )
    .join("");
  put(
    "word/document.xml",
    '<w:document xmlns:w="' +
      w +
      '"><w:body>' +
      body +
      '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:left="1440" w:right="1440" w:top="1440" w:bottom="1440"/></w:sectPr></w:body></w:document>',
  );
  return z.generateAsync({ type: "nodebuffer" });
}
function measure() {
  const root = document.querySelector(".doc-page"),
    box = root.getBoundingClientRect();
  return [...root.querySelectorAll("p")]
    .filter((p) => p.textContent.trim())
    .map((p) => {
      const range = document.createRange(),
        walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      const runs = [];
      while (walker.nextNode()) {
        const n = walker.currentNode;
        for (let i = 0; i < n.length; i++) {
          range.setStart(n, i);
          range.setEnd(n, i + 1);
          const r = range.getBoundingClientRect();
          runs.push({
            ch: n.data[i],
            x: r.x - box.x,
            y: r.y - box.y,
            w: r.width,
          });
        }
      }
      return {
        dir: getComputedStyle(p).direction,
        align: getComputedStyle(p).textAlign,
        content: p.textContent,
        runs,
        order: runs.map((_, i) => i).sort((a, b) => runs[a].x - runs[b].x),
        seps: [...p.querySelectorAll(".doc-rtl-sep")].map((e) => e.textContent),
      };
    });
}
async function main() {
  console.log(out);
  const { meta, files } = await build(),
    local = await localFiles(files["index.html"]);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const report = {
    version: browser.version(),
    rev: meta.rev,
    up: sha(files["main.js"]),
    local: sha(local["main.js"]),
    tests: {},
  };
  try {
    const before = await input();
    fs.writeFileSync(path.join(out, "original.docx"), before);
    for (const key of ["first", "again"]) {
      const bytes =
        key === "first"
          ? before
          : fs.readFileSync(path.join(out, "first.docx"));
      if (key === "again") assert.notEqual(sha(bytes), sha(before));
      const rec = (report.tests[key] = { input: sha(bytes) });
      for (const [name, assets] of [
        ["up", files],
        ["local", local],
      ]) {
        await render(browser, assets, name === "local", bytes, key, {
          ready: ".doc-page p",
          inspect: async (page, s) => {
            rec[name] = { ms: s.visibleMs, rows: await page.evaluate(measure) };
          },
          edit:
            name === "local" && key === "first"
              ? async (page) => {
                  await page.locator(".doc-page p").first().click();
                  await page.keyboard.press("Control+Home");
                  await page.keyboard.insertText("New: ");
                  for (const [i, word, change] of [
                    [1, "2026", "2027"],
                    [14, "Part", "Line"],
                  ]) {
                    const para = page.locator(".doc-page p").nth(i);
                    await para.click();
                    const selected = await para.evaluate((p, s) => {
                      const w = document.createTreeWalker(
                        p,
                        NodeFilter.SHOW_TEXT,
                      );
                      while (w.nextNode()) {
                        const n = w.currentNode,
                          at = n.data.indexOf(s);
                        if (at < 0) continue;
                        window
                          .getSelection()
                          .setBaseAndExtent(n, at, n, at + s.length);
                        return window.getSelection().toString();
                      }
                    }, word);
                    assert.equal(selected, word);
                    await page.waitForTimeout(120);
                    await page.keyboard.insertText(change);
                    await page.waitForTimeout(100);
                    assert((await para.textContent()).includes(change));
                  }
                }
              : undefined,
        });
      }
      rec.result = cases.map(([name, , r], i) => {
        const [a, b] = [rec.up.rows[i], rec.local.rows[i]];
        let expected = r.map((q) => q[0]).join("");
        if (key === "again") {
          if (i === 0) expected = "New: " + expected;
          if (i === 1) expected = expected.replace("2026", "2027");
          if (i === 14) expected = expected.replace("Part", "Line");
        }
        assert.equal(a.content, expected);
        assert.equal(b.content, expected);
        const delta = (k) =>
          Math.max(...a.runs.map((p, j) => Math.abs(p[k] - b.runs[j][k])));
        return {
          name,
          dir: a.dir + "/" + b.dir,
          order: JSON.stringify(a.order) === JSON.stringify(b.order),
          separators: a.seps.join("") + "|" + b.seps.join(""),
          dx: delta("x"),
          dy: delta("y"),
        };
      });
      console.table(rec.result);
      for (const [i, result] of rec.result.entries()) {
        assert.deepEqual(
          rec.up.rows[i].order,
          rec.local.rows[i].order,
          result.name,
        );
        assert.deepEqual(
          rec.up.rows[i].seps,
          rec.local.rows[i].seps,
          result.name,
        );
        assert.equal(rec.up.rows[i].dir, rec.local.rows[i].dir, result.name);
        assert(result.dx < 2 && result.dy < 6, result.name);
      }
      if (key === "again") {
        const z = await JSZip.loadAsync(bytes);
        const xml = await z.file("word/document.xml").async("string");
        const paras = xml.match(/<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g);
        assert.equal(paras.length, cases.length);
        assert.match(paras[14], /<w:pStyle w:val="RTL"\s*\/>/);
        assert.match(paras[14], /<w:jc w:val="left"\s*\/>/);
        assert.doesNotMatch(paras[14], /<w:bidi\b/);
        assert.match(paras[15], /<w:bidi w:val="0"\s*\/>/);
        assert.match(paras[1], /<w:rtl\s*\/>/);
      }
    }
  } finally {
    fs.writeFileSync(
      path.join(out, "results.json"),
      JSON.stringify(report, null, 2),
    );
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
