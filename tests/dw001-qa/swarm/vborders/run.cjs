// Borders and shading in two actual offline renderers. Keep each fixture, saved document and image.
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
    .replaceAll(".tmp/updesk", ".tmp/vborders/updesk")
    .replaceAll(".tmp/vtable", ".tmp/vborders");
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
async function input(mode) {
  const z = new JSZip(),
    put = (name, body) => z.file(name, body, { date: new Date(2001, 0, 1) });
  put(
    "[Content_Types].xml",
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>',
  );
  put(
    "_rels/.rels",
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  put(
    "word/_rels/document.xml.rels",
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
  );
  put(
    "word/styles.xml",
    '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:styleId="Inset"><w:name w:val="Inset"/><w:pPr><w:ind w:left="600" w:right="900"/></w:pPr></w:style></w:styles>',
  );
  const edges = (val = "single", space = 5, extra = "") =>
    ["top", "right", "bottom", "left"]
      .map(
        (e) =>
          "<w:" +
          e +
          ' w:val="' +
          val +
          '" w:space="' +
          space +
          '" w:color="165876" w:sz="12" ' +
          extra +
          "/>",
      )
      .join("");
  const sec =
    '<w:sectPr><w:pgSz w:w="11000" w:h="14500"/><w:pgMar w:left="1440" w:right="1440" w:top="1440" w:bottom="1440"/><w:pgBorders w:offsetFrom="' +
    mode +
    '">' +
    edges("double", 18) +
    "</w:pgBorders></w:sectPr>";
  const p = (text, b = "", val = "clear", fill = "FBDFCA", extra = "") =>
    "<w:p><w:pPr>" +
    (b ? "<w:pBdr>" + b + "</w:pBdr>" : "") +
    '<w:shd w:val="' +
    val +
    '" w:fill="' +
    fill +
    '" w:color="2255AA"/><w:spacing w:before="0" w:after="0" w:line="360" w:lineRule="exact"/>' +
    extra +
    '</w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial"/><w:sz w:val="24"/></w:rPr><w:t>' +
    text +
    "</w:t></w:r></w:p>";
  const body = [
    p("First paragraph", edges()),
    p("Merged paragraph", edges()),
    p("End of group", edges()),
    p("Changed shading", edges(), "clear", "DEEFEF"),
    p("Double border", edges("double")),
    p("Dashed border", edges("dashed")),
    p("Dotted border", edges("dotted")),
    p("Shadow", edges("single", 4, 'w:shadow="1"')),
    p("Frame", edges("single", 4, 'w:frame="1"')),
    p(
      "Indent and space",
      edges("single", 10),
      "clear",
      "E7EDE1",
      '<w:ind w:left="600" w:right="900"/>',
    ),
    p("Blend", "", "pct25"),
    p("Hatch", "", "diagCross"),
    p("None with space", edges("none", 6)),
    p("Styled indent", edges("single", 10), "clear", "E7EDE1").replace(
      "<w:pPr>",
      '<w:pPr><w:pStyle w:val="Inset"/>',
    ),
    p("End", "", "clear", "FFFFFF"),
  ].join("");
  put(
    "word/document.xml",
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      body +
      sec +
      "</w:body></w:document>",
  );
  return z.generateAsync({ type: "nodebuffer" });
}
function inspect() {
  const root = document.querySelector(".doc-page"),
    b = root.getBoundingClientRect();
  const box = (el) => {
    const r = el.getBoundingClientRect();
    return [r.x - b.x, r.y - b.y, r.width, r.height];
  };
  const edge = (el) => {
    const s = getComputedStyle(el);
    return {
      rect: box(el),
      border: [s.borderTop, s.borderLeft, s.borderBottom, s.borderRight],
      fill: s.backgroundColor,
      image: s.backgroundImage,
      shadow: s.boxShadow,
    };
  };
  return {
    zoom: getComputedStyle(root.closest(".doc-zoom")).zoom,
    pages: [...document.querySelectorAll('[class*="page-border"]')].map(edge),
    paras: [...root.querySelectorAll(":scope > p")].map((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return { text: el.innerText, ...edge(el), run: box(range) };
    }),
  };
}
async function main() {
  console.log(out);
  const { meta, files } = await build(),
    local = await localFiles(files["index.html"]);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const report = {
    browser: browser.version(),
    rev: meta.rev,
    local: sha(local["main.js"]),
    up: sha(files["main.js"]),
    cases: {},
  };
  try {
    for (const mode of ["page", "text", "reopened"]) {
      const data =
        mode === "reopened"
          ? fs.readFileSync(path.join(out, "page.docx"))
          : await input(mode);
      if (mode === "page")
        fs.writeFileSync(path.join(out, "original.docx"), data);
      const record = (report.cases[mode] = { hash: sha(data) });
      for (const [name, assets] of [
        ["up", files],
        ["local", local],
      ]) {
        await render(browser, assets, name === "local", data, mode, {
          ready: ".doc-page p",
          height: 1350,
          edit:
            mode === "page" && name === "local"
              ? async (page) => {
                  await page.locator(".doc-page p").first().click();
                  await page.keyboard.press("Control+Home");
                  await page.keyboard.insertText("Edited ");
                }
              : undefined,
          inspect: async (page, s) => {
            record[name] = {
              ...(await page.evaluate(inspect)),
              ms: s.visibleMs,
            };
          },
        });
      }
      const { up, local: ours } = record;
      assert.equal(up.zoom, "1");
      assert.equal(ours.zoom, "1");
      assert.equal(up.pages.length, 2);
      assert.deepEqual(ours.pages, up.pages);
      const edge = mode === "text" ? 72 : 24;
      assert.deepEqual(ours.pages[1].rect.slice(0, 2), [edge, edge]);
      assert.match(ours.pages[1].border[0], /^4px double/);
      assert.equal(up.paras.length, 15);
      assert.equal(ours.paras.length, 15);
      const delta = up.paras[0].rect[1] - ours.paras[0].rect[1];
      record.firstParagraphOffset = delta;
      assert(Math.abs(delta) <= 2);
      for (const [i, para] of up.paras.entries()) {
        const q = ours.paras[i];
        for (const key of ["text", "fill", "image", "shadow", "border"])
          assert.deepEqual(q[key], para[key], mode + " " + i + " " + key);
        for (const part of ["rect", "run"])
          for (let j = 0; j < 4; j++) {
            const error = Math.abs(
              para[part][j] - q[part][j] - (j === 1 ? delta : 0),
            );
            assert(
              error <= 0.1,
              mode + " " + i + " " + part + " " + j + " " + error,
            );
          }
      }
      assert.equal(
        ours.paras[0].text,
        (mode === "reopened" ? "Edited " : "") + "First paragraph",
      );
      assert.match(ours.paras[1].border[0], /none/);
      assert.match(ours.paras[1].border[2], /none/);
      assert.match(ours.paras[3].border[0], /solid/);
      assert.match(ours.paras[4].border[0], /double/);
      assert.match(ours.paras[5].border[0], /dashed/);
      assert.match(ours.paras[6].border[0], /dotted/);
      assert.match(ours.paras[8].border[0], /ridge/);
      assert.match(ours.paras[11].image, /repeating-linear-gradient/);
      if (mode === "reopened") {
        const xml = async (bytes) =>
          (await JSZip.loadAsync(bytes))
            .file("word/document.xml")
            .async("string");
        const tags = (s) =>
          s.match(
            /<w:pBdr>.*?<\/w:pBdr>|<w:shd\b[^>]*\/>|<w:pgBorders[^>]*>.*?<\/w:pgBorders>/gs,
          );
        const original = tags(
          await xml(fs.readFileSync(path.join(out, "original.docx"))),
        );
        assert(original.length >= 25);
        assert.deepEqual(tags(await xml(data)), original);
        record.rawTagsVerified = original.length;
      }
      console.log(
        mode,
        "local and upstream ms",
        ours.ms,
        up.ms,
        "Y offset",
        delta,
      );
      console.table(
        up.paras.map((p, i) => {
          const q = ours.paras[i];
          return {
            text: p.text,
            box: p.rect.map((x, j) => x - q.rect[j]).join(","),
            run: p.run.map((x, j) => x - q.run[j]).join(","),
            border: String(p.border) === String(q.border),
            fill: p.fill === q.fill,
            image: p.image === q.image,
            shadow: p.shadow === q.shadow,
          };
        }),
      );
    }
  } finally {
    fs.writeFileSync(
      path.join(out, "report.json"),
      JSON.stringify(report, null, 2),
    );
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
