// Offline DOCX opened in both application renderers, edited through the local
// keyboard and saved with real DocxStorage. No Office installation required.
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const JSZip = require("jszip");
const { localFiles, render, out } = require("../vtable/run.cjs");
const { build, sha } = require("../updesk/build.cjs");

const missing = "DW001 Missing Symbol";
const sym = (font, code) =>
  '<w:sym w:font="' + font + '" w:char="' + code + '"/>';
const text = (s) => '<w:t xml:space="preserve">' + s + "</w:t>";
const run = (xml, font = "", extra = "") =>
  "<w:r><w:rPr>" +
  (font ? '<w:rFonts w:ascii="' + font + '" w:hAnsi="' + font + '"/>' : "") +
  extra +
  '<w:sz w:val="28"/></w:rPr>' +
  xml +
  "</w:r>";
const samples = [
  [
    "Known",
    run(
      sym("Symbol", "F061") +
        text(" + ") +
        sym("Wingdings", "F0FC") +
        sym("Symbol", "F062"),
    ),
  ],
  ["Bytes", run(sym("Symbol", "0061") + sym("Wingdings", "00FC"))],
  [
    "Dings",
    run(
      sym("Wingdings 2", "F052") +
        sym("Wingdings 3", "F022") +
        sym("Webdings", "F021"),
    ),
  ],
  ["Private", run(text("\uf061\uf062\uf070"), "Symbol")],
  ["Raw", run(text("abp"), "Symbol")],
  ["Missing", run(text("\uf061 \uf062\uf070"), missing)],
  ["Single", run(text("\uf057"), missing)],
  ["Latin", run(text("\uf061ABC"), missing)],
  ["Normal", run(text("\uf061\uf062"), "DW001 Normal")],
  ["Styled", run(text("\uf061\uf062"), "", '<w:rStyle w:val="MissingSym"/>')],
  ["Explicit", run(sym(missing, "F061"))],
  ["Check", run(text("\uf0fc\uf0fc"), "Wingdings")],
  ["Pair", run(text("\uf061\uf062"), missing) + run(text("ABC"), missing)],
  ["Spaced", run(text("a bp"), "Symbol")],
  ["Unedited", run(text("\uf061 \uf062"), missing)],
];
const edited = [0, 3, 4, 5, 6, 9, 11, 12, 13];
const rawText = (xml) =>
  [...xml.matchAll(/<w:t(?: [^>]*)?>(.*?)<\/w:t>/gs)].map((m) => m[1]).join("");
function verifySaved(xml) {
  const paras = [...xml.matchAll(/<w:p(?: [^>]*)?>(.*?)<\/w:p>/gs)].map(
    (m) => m[1],
  );
  assert.equal(paras.length, samples.length);
  for (const [i, [name, src]] of samples.entries()) {
    const p = paras[i];
    if (!edited.includes(i))
      assert.ok(p.includes(src), name + " unchanged source XML");
    const prefix = (edited.includes(i) ? "Edit " : "") + name + ": ";
    assert.equal(
      rawText(p),
      prefix + rawText(src) + " end",
      name + " original bytes / private-use codes",
    );
    const symbols = (x) => x.match(/<w:sym [^>]*\/>/g) ?? [];
    assert.deepEqual(symbols(p), symbols(src), name + " explicit symbols");
    const runs = [...p.matchAll(/<w:r>(.*?)<\/w:r>/gs)].map((m) => m[1]);
    const changed = runs.filter((r) => !r.includes('w:ascii="Arial"'));
    const font =
      src.match(/w:ascii="[^"]+"/)?.[0] ??
      src.match(/w:rStyle w:val="[^"]+"/)?.[0];
    if (font)
      for (const run of changed)
        if (rawText(run).trim())
          assert.ok(run.includes(font), name + " original font");
    if (edited.includes(i))
      assert.match(changed[0], /<w:b[ /]/, name + " bold glyph");
  }
}
async function fixture() {
  const zip = new JSZip();
  const w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const rel =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/";
  const add = (name, body) =>
    zip.file(name, body, { date: new Date(2001, 0, 1), createFolders: false });
  const rels = (items) =>
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    items
      .map(
        ([kind, target], i) =>
          '<Relationship Id="rId' +
          (i + 1) +
          '" Type="' +
          rel +
          kind +
          '" Target="' +
          target +
          '"/>',
      )
      .join("") +
    "</Relationships>";
  add("_rels/.rels", rels([["officeDocument", "word/document.xml"]]));
  add(
    "word/_rels/document.xml.rels",
    rels([
      ["styles", "styles.xml"],
      ["fontTable", "fontTable.xml"],
    ]),
  );
  add(
    "[Content_Types].xml",
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      ["document", "fontTable", "styles"]
        .map(
          (part) =>
            '<Override PartName="/word/' +
            part +
            '.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.' +
            (part === "document" ? "document.main" : part) +
            '+xml"/>',
        )
        .join("") +
      "</Types>",
  );
  add(
    "word/styles.xml",
    '<w:styles xmlns:w="' +
      w +
      '"><w:style w:type="character" w:styleId="MissingSym"><w:name w:val="MissingSym"/><w:rPr><w:rFonts w:ascii="' +
      missing +
      '" w:hAnsi="' +
      missing +
      '"/></w:rPr></w:style></w:styles>',
  );
  add(
    "word/fontTable.xml",
    '<w:fonts xmlns:w="' +
      w +
      '">' +
      ["Symbol", "Wingdings", missing, "DW001 Normal"]
        .map(
          (name) =>
            '<w:font w:name="' +
            name +
            '"><w:charset w:val="' +
            (name === "DW001 Normal" ? "00" : "02") +
            '"/></w:font>',
        )
        .join("") +
      "</w:fonts>",
  );
  const body = samples
    .map(
      ([name, x]) =>
        "<w:p>" +
        run(text(name + ": "), "Arial") +
        x +
        run(text(" end"), "Arial") +
        "</w:p>",
    )
    .join("");
  add(
    "word/document.xml",
    '<w:document xmlns:w="' +
      w +
      '"><w:body>' +
      body +
      '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="960" w:left="1080" w:bottom="960" w:right="1080"/></w:sectPr></w:body></w:document>',
  );
  return zip.generateAsync({ type: "nodebuffer" });
}
function measure() {
  const root = document.querySelector(".doc-page");
  const box = root.getBoundingClientRect();
  return [...root.querySelectorAll("p")].map((p) => {
    const r = document.createRange();
    r.selectNodeContents(p);
    const { x, y, width, height } = r.getBoundingClientRect();
    return {
      text: p.textContent,
      box: [x - box.x, y - box.y, width, height],
      syms: [...p.querySelectorAll("[data-sym-char]")].map((e) => [
        e.dataset.symFont,
        e.dataset.symChar,
        e.textContent,
      ]),
    };
  });
}
async function main() {
  console.log(out);
  const { files, meta } = await build();
  const local = await localFiles(files["index.html"]);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const report = {
    rev: meta.rev,
    chrome: browser.version(),
    local: sha(local["main.js"]),
    up: sha(files["main.js"]),
  };
  const original = await fixture();
  fs.writeFileSync(path.join(out, "source.docx"), original);
  try {
    for (const key of ["first", "reopen"]) {
      const bytes =
        key === "first"
          ? original
          : fs.readFileSync(path.join(out, "first.docx"));
      const rec = (report[key] = { input: sha(bytes) });
      for (const [side, assets] of [
        ["up", files],
        ["local", local],
      ]) {
        await render(browser, assets, side === "local", bytes, key, {
          ready: ".doc-page [data-sym-char]",
          inspect: async (page, s) => {
            rec[side] = { rows: await page.evaluate(measure), ms: s.visibleMs };
          },
          edit:
            key === "first" && side === "local"
              ? async (page) => {
                  for (const i of edited) {
                    const para = page.locator(".doc-page p").nth(i);
                    await para.click();
                    await para.evaluate((p, pos) => {
                      const nodes = document.createTreeWalker(
                        p,
                        NodeFilter.SHOW_TEXT,
                      );
                      while (nodes.nextNode()) {
                        const node = nodes.currentNode;
                        if (pos < node.length) {
                          window
                            .getSelection()
                            .setBaseAndExtent(node, pos, node, pos + 1);
                          return;
                        }
                        pos -= node.length;
                      }
                      throw Error("symbol not found");
                    }, samples[i][0].length + 2);
                    await page.waitForTimeout(100);
                    const selected = await page.evaluate(() =>
                      window.getSelection().toString(),
                    );
                    assert.equal(
                      selected,
                      rec.local.rows[i].text[samples[i][0].length + 2],
                    );
                    await page.keyboard.press("Control+b");
                    await page.waitForTimeout(150);
                    await para.evaluate((p) =>
                      window.getSelection().collapse(p, 0),
                    );
                    await page.waitForTimeout(80);
                    await page.keyboard.insertText("Edit ");
                    await page.waitForTimeout(120);
                  }
                }
              : undefined,
        });
      }
      rec.diff = rec.up.rows.map((a, i) => {
        const b = rec.local.rows[i];
        return {
          name: samples[i][0],
          up: a.text,
          local: b.text,
          marks: JSON.stringify(a.syms) === JSON.stringify(b.syms),
          dw: b.box[2] - a.box[2],
          dy: b.box[1] - a.box[1],
        };
      });
      console.table(rec.diff);
    }
    const saved = await JSZip.loadAsync(
      fs.readFileSync(path.join(out, "first.docx")),
    );
    const xml = await saved.file("word/document.xml").async("string");
    fs.writeFileSync(path.join(out, "saved.xml"), xml);
    report.geometryDifferences = Object.fromEntries(
      ["first", "reopen"].map((key) => [
        key,
        report[key].diff.filter(
          (row) => Math.abs(row.dw) >= 1.5 || Math.abs(row.dy) >= 2,
        ),
      ]),
    );
    console.log(
      "Rows outside geometry tolerance",
      report.geometryDifferences.first.map((r) => r.name),
    );
    fs.writeFileSync(
      path.join(out, "report.json"),
      JSON.stringify(report, null, 2),
    );
    verifySaved(xml);
    assert.deepEqual(
      await saved.file("word/fontTable.xml").async("string"),
      await (await JSZip.loadAsync(original))
        .file("word/fontTable.xml")
        .async("string"),
    );
    for (const key of ["first", "reopen"]) {
      const rec = report[key];
      assert.equal(rec.up.rows.length, samples.length);
      assert.equal(rec.local.rows.length, samples.length);
      for (const [i, row] of rec.diff.entries()) {
        const expected =
          (key === "reopen" && edited.includes(i) ? "Edit " : "") +
          report.first.up.rows[i].text;
        assert.equal(row.up, expected);
        assert.equal(row.local, expected);
        assert(row.marks, row.name);
        if (process.env.DW001_STRICT_LAYOUT)
          assert(Math.abs(row.dw) < 1.5 && Math.abs(row.dy) < 2, row.name);
      }
    }
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
