// node tests/dw001-qa/swarm/vmath/wrap.cjs <input.docx from run.cjs>
const fs = require("node:fs");
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const JSZip = require("jszip");
const { build, sha } = require("../updesk/build.cjs");
const { localFiles, render, out } = require("../vtable/run.cjs");
const ready = ".doc-page .doc-protected-formula-display math";
const run = (value) => "<m:r><m:t>" + value + "</m:t></m:r>";
const expr =
  "a=" +
  Array.from({ length: 28 }, (_, i) =>
    i % 4 === 0 ? "(x+y)" : "x" + (i + 1),
  ).join("−");
const display = (m, align = "") =>
  "<w:p><m:oMathPara>" +
  (align
    ? '<m:oMathParaPr><m:jc m:val="' + align + '"/></m:oMathParaPr>'
    : "") +
  "<m:oMath>" +
  m +
  "</m:oMath></m:oMathPara></w:p>";
const paragraph = "<w:p><w:r><w:t>After equation</w:t></w:r></w:p>";
const body =
  display(run(expr)) +
  display(run(expr), "center") +
  display(run("x+y")) +
  paragraph;
async function fixture(base, settings) {
  const z = await JSZip.loadAsync(base);
  const part = async (p) => z.file(p).async("string");
  const doc = await part("word/document.xml");
  const next = doc.replace(
    /<w:body>[\s\S]*?<w:sectPr/,
    "<w:body>" + body + "<w:sectPr",
  );
  assert.notEqual(next, doc);
  z.file("word/document.xml", next);
  if (settings) {
    z.file(
      "word/settings.xml",
      '<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><m:mathPr>' +
        settings +
        "</m:mathPr></w:settings>",
    );
    const rel = "word/_rels/document.xml.rels",
      ct = "[Content_Types].xml";
    z.file(
      rel,
      (await part(rel)).replace(
        "</Relationships>",
        '<Relationship Id="rIdWrapSettings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/></Relationships>',
      ),
    );
    z.file(
      ct,
      (await part(ct)).replace(
        "</Types>",
        '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/></Types>',
      ),
    );
  }
  return z.generateAsync({ type: "nodebuffer" });
}
async function inspect(page, report) {
  const measure = () =>
    page.evaluate(() => {
      const row = document.querySelector(".doc-page");
      const first = row.querySelector(".doc-protected-formula-display");
      const origin = first.getBoundingClientRect();
      const box = (e) => {
        const r = e.getBoundingClientRect();
        return {
          x: r.x - origin.x,
          y: r.y - origin.y,
          w: r.width,
          h: r.height,
        };
      };
      return [...row.children]
        .filter((e) => e.matches(".doc-protected-formula-display,p"))
        .map((e) => ({
          ...box(e),
          lines: [...e.querySelectorAll("math")].map((m) => ({
            ...box(m),
            text: m.textContent,
            wrapped: m.matches(".doc-math-wrap-line"),
          })),
        }));
    });
  await page.evaluate(() => {
    window.wrapEvents = 0;
    document.addEventListener(
      "doc-math-wrap-changed",
      () => window.wrapEvents++,
    );
  });
  report.open = await measure();
  console.log(report.open.map((r) => r.lines.length));
  const first = page.locator(".doc-protected-formula-display").first();
  // Simulate a column width change without changing the document.
  for (const [key, width] of [
    ["narrow", "340px"],
    ["wide", "2400px"],
    ["restored", ""],
  ]) {
    await first.evaluate((e, w) => {
      e.style.width = w;
    }, width);
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
        ),
    );
    report[key] = await measure();
  }
  report.events = await page.evaluate(() => window.wrapEvents);
  await page.waitForTimeout(800);
  assert.equal(await page.evaluate(() => window.wrapEvents), report.events);
  assert.deepEqual(await measure(), report.restored);
}
async function edit(page) {
  await page.locator(".doc-page > p").last().click();
  await page.keyboard.press("End");
  await page.keyboard.type("!");
}
async function main() {
  const base = fs.readFileSync(process.argv[2]);
  const { files, meta } = await build(),
    own = await localFiles(files["index.html"]);
  const report = { source: meta.rev, cases: [] };
  console.log(out);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    for (const [key, settings] of [
      ["before", ""],
      ["after", '<m:brkBin m:val="after"/><m:wrapRight/>'],
      [
        "repeat",
        '<m:brkBin m:val="repeat"/><m:brkBinSub m:val="-+"/><m:wrapIndent m:val="360"/>',
      ],
    ]) {
      const input = await fixture(base, settings);
      const [up, local] = await Promise.all([
        render(browser, files, false, input, key, { ready, inspect }),
        render(browser, own, true, input, key, {
          ready,
          inspect,
          edit: key === "repeat" ? edit : undefined,
        }),
      ]);
      report.cases.push({ key, sha: sha(input), up, local });
      if (key === "repeat") {
        fs.writeFileSync(out + "/repeat-input.docx", input);
        const saved = fs.readFileSync(out + "/repeat.docx");
        const z = await JSZip.loadAsync(saved, { checkCRC32: true });
        const xml = await z.file("word/document.xml").async("string");
        assert(xml.includes("!"));
        assert.deepEqual(
          xml.match(/<m:oMathPara>[\s\S]*?<\/m:oMathPara>/g),
          body.match(/<m:oMathPara>[\s\S]*?<\/m:oMathPara>/g),
        );
        assert.equal(
          await z.file("word/settings.xml").async("string"),
          await (await JSZip.loadAsync(input))
            .file("word/settings.xml")
            .async("string"),
        );
        const reopened = await render(browser, own, true, saved, "reopened", {
          ready,
          inspect,
        });
        assert.deepEqual(reopened.open, local.open);
        report.reopen = { sha: sha(saved), reopened };
      }
    }
  } finally {
    fs.writeFileSync(out + "/wrap.json", JSON.stringify(report, null, 2));
    await browser.close();
  }
  for (const { key, up, local } of report.cases) {
    for (const side of [up, local]) {
      assert.equal(side.open.length, 4);
      assert(side.open[0].lines.length > 1, key);
      assert(side.narrow[0].lines.length > side.open[0].lines.length);
      assert.equal(side.wide[0].lines.length, 1);
      assert.equal(side.open[2].lines.length, 1);
      assert.deepEqual(side.open, side.restored);
      for (const rows of [side.open, side.narrow, side.wide]) {
        for (const [i, row] of rows.slice(0, 3).entries()) {
          for (const line of row.lines) {
            assert(line.x >= row.x - 1 && line.x + line.w <= row.x + row.w + 1);
            assert(line.y + line.h <= rows[i + 1].y + 1);
          }
        }
      }
    }
    for (const stage of ["open", "narrow", "wide", "restored"]) {
      for (const [i, row] of local[stage].entries()) {
        const ref = up[stage][i];
        assert.deepEqual(
          row.lines.map((l) => l.text),
          ref.lines.map((l) => l.text),
          key + "/" + stage,
        );
        assert(Math.abs(row.y - ref.y) <= 1);
        for (const [j, line] of row.lines.entries())
          for (const dim of ["x", "y", "w", "h"])
            assert(
              Math.abs(line[dim] - ref.lines[j][dim]) <= 1,
              key + "/" + stage + "/" + i + "/" + j + "/" + dim,
            );
      }
    }
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
