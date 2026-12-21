const { localFiles, render, out } = require("../vtable/run.cjs");
const { build, sha } = require("../updesk/build.cjs");
const { chromium } = require("playwright");
const fs = require("node:fs"),
  assert = require("node:assert/strict"),
  JSZip = require("jszip");
const t = (s) => '<w:r><w:t xml:space="preserve">' + s + "</w:t></w:r>";
const p = (s, i) =>
  "<w:p>" +
  (i === undefined
    ? ""
    : '<w:pPr><w:numPr><w:ilvl w:val="' +
      i +
      '"/><w:numId w:val="1"/></w:numPr></w:pPr>') +
  s +
  "</w:p>";
function field(instr, text, locked = false, simple = false) {
  const lock = locked ? ' w:fldLock="true"' : "";
  if (simple)
    return (
      '<w:fldSimple w:instr="' +
      instr +
      '"' +
      lock +
      ">" +
      t(text) +
      "</w:fldSimple>"
    );
  return (
    '<w:r><w:fldChar w:fldCharType="begin"' +
    lock +
    '/></w:r><w:r><w:instrText xml:space="preserve"> ' +
    instr +
    ' </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>' +
    t(text) +
    '<w:r><w:fldChar w:fldCharType="end"/></w:r>'
  );
}
async function input() {
  const z = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/format.docx"),
  );
  const section =
    "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const target =
    '<w:bookmarkStart w:id="7" w:name="_RefTarget"/>' +
    t("Target") +
    '<w:bookmarkEnd w:id="7"/>';
  const body = [
    p(
      '<w:bookmarkStart w:id="8" w:name="_RefFirst"/>' +
        t("Short: ") +
        '<w:bookmarkEnd w:id="8"/>' +
        field("REF _RefTarget \\n \\h", "b"),
    ),
    p(t("Full: ") + field("REF _RefTarget \\w \\h", "1.b")),
    p(t("Custom: ") + field('REF _RefTarget \\w \\d "-"', "stale")),
    p(t("Page: ") + field("PAGEREF _RefTarget \\h", "8")),
    p(t("Simple: ") + field("PAGEREF _RefTarget \\h", "9", false, true)),
    p(
      t("Locked: ") +
        field("REF _RefTarget \\w", "fixed", true) +
        t(" / ") +
        field("PAGEREF _RefTarget", "77", true, true),
    ),
    p(
      t("Neighbours: ") +
        field("PAGEREF _RefFirst", "8", false, true) +
        t(" / ") +
        field("PAGEREF _RefTarget", "8"),
    ),
    p(t("Missing: ") + field("PAGEREF _RefAbsent", "99")),
    p("<w:pPr><w:pageBreakBefore/></w:pPr>" + t("Second page")),
    p(t("Parent"), 0),
    p(t("Previous"), 1),
    p(target, 1),
    p(t("Relative: ") + field("REF _RefTarget \\r", "b"), 1),
    p(t("End")),
  ].join("");
  const f = "word/document.xml";
  z.file(
    f,
    (await z.file(f).async("string")).replace(
      /<w:body>[\s\S]*?<w:sectPr>/,
      "<w:body>" + body + "<w:sectPr>",
    ),
  );
  z.file(
    "word/numbering.xml",
    '<w:numbering xmlns:w="' +
      section +
      '"><w:abstractNum w:abstractNumId="0">' +
      ["decimal", "lowerLetter"]
        .map(
          (v, i) =>
            '<w:lvl w:ilvl="' +
            i +
            '"><w:start w:val="1"/><w:numFmt w:val="' +
            v +
            '"/><w:lvlText w:val="%' +
            (i + 1) +
            '."/><w:pPr><w:ind w:left="' +
            (360 + i * 360) +
            '" w:hanging="360"/></w:pPr></w:lvl>',
        )
        .join("") +
      '</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>',
  );
  const rel = "word/_rels/document.xml.rels",
    ct = "[Content_Types].xml";
  if (!(await z.file(rel).async("string")).includes("numbering.xml"))
    z.file(
      rel,
      (await z.file(rel).async("string")).replace(
        "</Relationships>",
        '<Relationship Id="rNum" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/></Relationships>',
      ),
    );
  if (!(await z.file(ct).async("string")).includes("numbering.xml"))
    z.file(
      ct,
      (await z.file(ct).async("string")).replace(
        "</Types>",
        '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/></Types>',
      ),
    );
  return z.generateAsync({ type: "nodebuffer" });
}
async function inspect(page, report, side, again) {
  const state = async (label) => {
    await page.waitForTimeout(420);
    const data = await page.evaluate(() => {
      const paper = document.querySelector(".doc-page");
      const all = [
          ...paper.querySelectorAll(
            ".doc-ref-field, .doc-field-text > span:nth-child(2), .doc-field-text > span:nth-child(4)",
          ),
        ],
        root = document.querySelector(".doc-page").getBoundingClientRect();
      return {
        text: paper.innerText.replace(/\s+/g, " "),
        dirty: window.__aidocs.hasUnsavedChanges?.(),
        fields: all.map((el) => {
          const b = el.getBoundingClientRect();
          return [el.textContent, b.x - root.x, b.y - root.y, b.width];
        }),
      };
    });
    console.log(side, label, data.text);
    await page
      .locator(".doc-page")
      .first()
      .screenshot({ path: out + "/" + side + "-" + label + ".png" });
    report[label] = data;
  };
  await state("open");
  if (again) return;
  await page
    .locator(".doc-page")
    .getByText("Previous", { exact: true })
    .first()
    .click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.insertText("Inserted");
  await state("changed");
  const start = performance.now();
  await page.keyboard.press("F9");
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  report.f9ToTwoFramesMs = performance.now() - start;
  await state("updated");
}
function verifyGuards() {
  const target = out + "/guards.cjs";
  require("esbuild").buildSync({
    entryPoints: ["src/packages/docx-engine/anchored-text.ts"],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: target,
  });
  const { patchAlignedText } = require(target);
  for (const simple of [true, false]) {
    for (const instr of ["REF _RefTarget \\w", "PAGEREF _RefTarget"]) {
      const mark = instr.startsWith("REF")
        ? { refField: "_RefTarget", refInstr: instr }
        : { instrField: instr };
      const before = [{ ...mark, text: "old" }],
        after = [{ ...mark, text: "new" }];
      const xml = p(field(instr, "old", false, simple));
      assert.equal(
        patchAlignedText(xml, before, after),
        xml.replace("old", "new"),
      );
      for (const invalid of [
        p(field(instr, "old", true, simple)),
        xml.replace("_RefTarget", "_RefOther"),
        xml.replace(t("old"), t("o") + t("ld")),
        xml.replace(t("old"), "<w:ins>" + t("old") + "</w:ins>"),
        xml.replace(t("old"), field(instr, "old", false, !simple)),
        p(t("old")),
      ])
        assert.equal(patchAlignedText(invalid, before, after), null);
    }
  }
}
async function main() {
  verifyGuards();
  console.log(out);
  const { files, meta } = await build(),
    own = await localFiles(files["index.html"]),
    bytes = await input();
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const summary = { rev: meta.rev, input: sha(bytes) };
  fs.writeFileSync(out + "/input.docx", bytes);
  try {
    for (const side of ["up", "local", "upReopen", "localReopen"]) {
      const local = side.startsWith("local"),
        again = side.includes("Reopen");
      const b = again ? fs.readFileSync(out + "/reference.docx") : bytes;
      summary[side] = await render(
        browser,
        local ? own : files,
        local,
        b,
        again ? "reopen" : "reference",
        {
          ready: ".doc-page > p",
          inspect: (page, report) => inspect(page, report, side, again),
          edit: side === "local" ? async () => {} : undefined,
        },
      );
    }
    const saved = fs.readFileSync(out + "/reference.docx");
    const xml = async (b) =>
      (await JSZip.loadAsync(b)).file("word/document.xml").async("string");
    const paragraphs = async (b) =>
      (await xml(b)).match(/<w:p>[\s\S]*?<\/w:p>/g);
    const before = await paragraphs(bytes),
      after = await paragraphs(saved);
    const shape = (s) => s.replace(/(<w:t\b[^>]*>)[^<]*/g, "$1");
    assert.deepEqual(
      after.slice(0, 8).map(shape),
      before.slice(0, 8).map(shape),
    );
    assert.equal(after[5], before[5]);
    assert.equal(after[7], before[7]);
    assert.equal(after[12], before[11]);
    assert.equal(shape(after[13]), shape(before[12]));
    const initial = [
      "b",
      "1.b",
      "stale",
      "8",
      "9",
      "fixed",
      "77",
      "8",
      "8",
      "99",
      "b",
    ];
    const changed = [
      "c",
      "1.c",
      "stale",
      "8",
      "9",
      "fixed",
      "77",
      "8",
      "8",
      "99",
      "c",
    ];
    const updated = [
      "c",
      "1.c",
      "1-c",
      "2",
      "2",
      "fixed",
      "77",
      "1",
      "2",
      "99",
      "c",
    ];
    const compare = (up, local, expected) => {
      for (const r of [up, local])
        assert.deepEqual(
          r.fields.map((f) => f[0]),
          expected,
        );
      const max = Math.max(
        ...up.fields.flatMap((f, i) =>
          f.slice(1).map((v, j) => Math.abs(v - local.fields[i][j + 1])),
        ),
      );
      assert(max <= 1, "field geometry differs by " + max + " px");
      return max;
    };
    summary.maxPx = [
      compare(summary.up.open, summary.local.open, initial),
      compare(summary.up.changed, summary.local.changed, changed),
      compare(summary.up.updated, summary.local.updated, updated),
      compare(summary.upReopen.open, summary.localReopen.open, updated),
    ];
    assert.equal(summary.local.open.dirty, false);
    assert.equal(summary.local.updated.dirty, true);
    assert.equal(summary.localReopen.open.dirty, false);
    summary.saved = sha(saved);
    console.log("verified", summary.maxPx);
  } finally {
    await browser.close();
    fs.writeFileSync(out + "/summary.json", JSON.stringify(summary, null, 2));
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
