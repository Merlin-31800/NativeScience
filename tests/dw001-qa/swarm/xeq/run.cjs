const { localFiles, render, out } = require("../vtable/run.cjs");
const { build, sha } = require("../updesk/build.cjs");
const { chromium } = require("playwright");
const fs = require("node:fs");
const assert = require("node:assert/strict");
const JSZip = require("jszip");
const t = (s) => '<w:r><w:t xml:space="preserve">' + s + "</w:t></w:r>";
const codes = [
  ["Fraction", String.raw`EQ \f(3,7)`],
  ["Root", "EQ \\r(3,x)"],
  ["Scripts", "EQ x\\s\\up5(2)+y\\s\\do2(i)"],
  ["Spaced", "EQ x\\s\\up 5(2)+y\\s\\do 2(i)"],
  ["Nested", "EQ \\f(\\r(x),2)"],
  ["Array", "EQ \\a\\co2(1,2,3,4)"],
  ["Enclosed", "EQ \\o\\ac(○,A)"],
  ["Square", "EQ \\o\\ac(□,12)"],
  ["Diamond", "EQ \\o\\ac(◇,乙)"],
  ["Combine", "EQ \\o(\\s\\up 5(ab),\\s\\do 2(cd))"],
  ["Enlarged", "EQ \\o\\ac(", "△", ",中)"],
];
function field([label, ...parts]) {
  const xml = parts
    .map(
      (part, i) =>
        "<w:r>" +
        (parts.length > 1
          ? '<w:rPr><w:sz w:val="' + (i === 1 ? 36 : 24) + '"/></w:rPr>'
          : "") +
        '<w:instrText xml:space="preserve">' +
        part +
        "</w:instrText></w:r>",
    )
    .join("");
  return (
    "<w:p>" +
    t(label + " ") +
    '<w:r><w:fldChar w:fldCharType="begin"/></w:r>' +
    xml +
    '<w:r><w:fldChar w:fldCharType="end"/></w:r>' +
    t(" end") +
    "</w:p>"
  );
}
const xml = async (b) =>
  (await JSZip.loadAsync(b)).file("word/document.xml").async("string");
async function fixture() {
  const z = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/format.docx"),
  );
  const f = "word/document.xml";
  const body =
    "<w:p>" +
    t("EQ test") +
    "</w:p>" +
    codes.map(field).join("") +
    "<w:p>" +
    t("Last row") +
    "</w:p>";
  z.file(
    f,
    (await z.file(f).async("string")).replace(
      /<w:body>[\s\S]*?<w:sectPr>/,
      "<w:body>" + body + "<w:sectPr>",
    ),
  );
  return z.generateAsync({ type: "nodebuffer" });
}
async function inspect(page, report) {
  report.items = await page.evaluate(() => {
    const page = document.querySelector(".doc-page[contenteditable=true]");
    const origin = page.getBoundingClientRect();
    function item(el) {
      const r = el.getBoundingClientRect();
      return {
        text: el.textContent,
        kind: el.getAttribute("data-doc-eq-layout") || el.tagName,
        box: [r.x - origin.x, r.y - origin.y, r.width, r.height],
      };
    }
    return {
      structure: [...page.querySelectorAll("math")].map((el) =>
        [...el.querySelectorAll("*")].map((t) => t.localName),
      ),
      styles: [...page.querySelectorAll("[data-doc-eq-layout] > span")].map(
        (el) => {
          const css = getComputedStyle(el);
          return [
            el.className,
            css.fontSize,
            css.border,
            css.borderRadius,
            css.clipPath,
            css.transform,
          ];
        },
      ),
      text: page.innerText,
      formulas: [...page.querySelectorAll("math, [data-doc-eq-layout]")].map(
        item,
      ),
      parts: [
        ...page.querySelectorAll(
          ".doc-enclose-chars > span, .doc-combine-chars > span",
        ),
      ].map(item),
      rows: [...page.children].map(item),
    };
  });
  console.log(
    report.items.formulas.map((f) => f.text),
    report.items.rows.map((f) => f.kind),
  );
}
async function main() {
  console.log(out);
  const bytes = await fixture();
  fs.writeFileSync(out + "/input.docx", bytes);
  const { files, meta } = await build(),
    own = await localFiles(files["index.html"]);
  const report = {
    sha: sha(bytes),
    rev: meta.rev,
    localBundleSha: sha(own["main.js"]),
  };
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    for (const side of ["up", "local", "upReopen", "localReopen"]) {
      const reopen = side.includes("Reopen"),
        local = side.startsWith("local");
      const data = reopen ? fs.readFileSync(out + "/legacy.docx") : bytes;
      const r = await render(
        browser,
        local ? own : files,
        local,
        data,
        reopen ? "reopen" : "legacy",
        {
          ready: ".doc-page > p",
          height: 1080,
          inspect,
          edit:
            side === "local"
              ? async (page) => {
                  for (const label of ["Enclosed", "Combine", "Enlarged"]) {
                    await page
                      .locator(".doc-page > p")
                      .filter({ hasText: label })
                      .click();
                    await page.keyboard.press("Home");
                    await page.keyboard.type("Checked ");
                  }
                  await page.locator(".doc-page > p").last().click();
                  await page.keyboard.press("End");
                  await page.keyboard.type("!");
                }
              : undefined,
        },
      );
      report[side] = { items: r.items, ms: r.visibleMs };
      assert.equal(r.items.rows.length, codes.length + 2);
    }
    const instr = (s) => s.match(/<w:instrText\b.*?<\/w:instrText>/g);
    const saved = fs.readFileSync(out + "/legacy.docx");
    assert.deepEqual(instr(await xml(bytes)), instr(await xml(saved)));
    for (const key of ["", "Reopen"]) {
      const a = report["up" + key].items,
        b = report["local" + key].items;
      // Both readers leave the spaced switch blank. Only the compact syntax counts as a rendered script.
      assert.equal(a.formulas.length, 10);
      assert.equal(a.parts.length, 10);
      assert.deepEqual(a.structure, b.structure);
      assert.deepEqual(a.styles, b.styles);
      const expected = [
        ["mfrac"],
        ["mroot"],
        ["msup", "msub"],
        ["mfrac", "msqrt"],
        ["mtable"],
      ];
      expected.forEach((tags, index) =>
        tags.forEach((tag) => assert(a.structure[index].includes(tag), tag)),
      );
      assert.equal(a.text, b.text);
      for (const group of ["formulas", "parts", "rows"]) {
        assert.deepEqual(
          a[group].map((i) => [i.text, i.kind]),
          b[group].map((i) => [i.text, i.kind]),
        );
        const delta = [0, 1, 2, 3].map((j) =>
          Math.max(
            ...a[group].map((i, k) => Math.abs(i.box[j] - b[group][k].box[j])),
          ),
        );
        console.log(group, delta);
        assert(delta.every((d) => d <= 2));
      }
    }
    assert.match(report.upReopen.items.text, /Last row!/);
    assert.equal(
      report.upReopen.items.text,
      report.up.items.text.replace(
        /Enclosed|Combine|Enlarged/g,
        (label) => "Checked " + label,
      ) + "!",
    );
  } finally {
    fs.writeFileSync(out + "/eq.json", JSON.stringify(report, null, 2));
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
