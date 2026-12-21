// Synthetic, isolated DOCX. Liberation Mono is shipped with its SIL OFL in word/fonts.
const fs = require("node:fs"),
  assert = require("node:assert/strict"),
  JSZip = require("jszip");
const { chromium } = require("playwright");
const { localFiles, render, out } = require("../vtable/run.cjs");
const { build, sha } = require("../updesk/build.cjs");
const family = "DW Fixture Mono";
const w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
  r = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const cuts = ["Regular", "Bold", "Italic", "BoldItalic"];
const fontDir = "src/renderer/src/components/word/fonts/";
const key = "12345678-1234-4321-ABCD-4567890A2134";
async function fixture(mode) {
  const zip = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/format.docx"),
  );
  const rel = "word/_rels/document.xml.rels",
    types = "[Content_Types].xml";
  zip.file(
    rel,
    (await zip.file(rel).async("string")).replace(
      "</Relationships>",
      '<Relationship Id="rTable" Type="' +
        r +
        '/fontTable" Target="fontTable.xml"/></Relationships>',
    ),
  );
  zip.file(
    types,
    (await zip.file(types).async("string")).replace(
      "</Types>",
      '<Override PartName="/word/fontTable.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.fontTable+xml"/><Default Extension="odttf" ContentType="application/vnd.openxmlformats-officedocument.obfuscatedFont"/></Types>',
    ),
  );
  const tags = mode === "fallback-roman" ? ['<w:family w:val="roman"/>'] : [],
    rels = [];
  for (const cut of mode.startsWith("fallback") ? [] : cuts) {
    const data = fs.readFileSync(fontDir + "LiberationMono-" + cut + ".ttf");
    const fontKey = Buffer.from(key.replaceAll("-", ""), "hex").reverse();
    for (let i = 0; i < 32; i++) data[i] ^= fontKey[i % 16];
    const name = "fonts/" + cut + ".odttf";
    const target = mode === "relative" ? "./fonts/../" + name : name;
    zip.file("word/" + name, data);
    rels.push(
      '<Relationship Id="r' +
        cut +
        '" Type="' +
        r +
        '/font" Target="' +
        target +
        '"/>',
    );
    tags.push(
      "<w:embed" + cut + ' r:id="r' + cut + '" w:fontKey="{' + key + '}"/>',
    );
  }
  zip.file(
    "word/fontTable.xml",
    '<w:fonts xmlns:w="' +
      w +
      '" xmlns:r="' +
      r +
      '"><w:font w:name="' +
      family +
      '">' +
      tags.join("") +
      "</w:font></w:fonts>",
  );
  if (rels.length)
    zip.file(
      "word/_rels/fontTable.xml.rels",
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        rels.join("") +
        "</Relationships>",
    );
  const props =
    '<w:rFonts w:ascii="' +
    family +
    '" w:hAnsi="' +
    family +
    '"/><w:sz w:val="28"/>';
  const spacing =
    '<w:spacing w:before="0" w:after="0" w:lineRule="auto" w:line="240"/>';
  zip.file(
    "word/styles.xml",
    '<w:styles xmlns:w="' +
      w +
      '"><w:docDefaults><w:rPrDefault><w:rPr>' +
      props +
      "</w:rPr></w:rPrDefault><w:pPrDefault><w:pPr>" +
      spacing +
      "</w:pPr></w:pPrDefault></w:docDefaults></w:styles>",
  );
  const body = cuts
    .map(
      (c) =>
        "<w:p><w:pPr>" +
        spacing +
        "</w:pPr><w:r><w:rPr>" +
        props +
        (c.includes("Bold") ? "<w:b/>" : "") +
        (c.includes("Italic") ? "<w:i/>" : "") +
        "</w:rPr><w:t>" +
        c +
        " " +
        "iiiiMMMM wxyz 012345 ".repeat(6).trim() +
        "</w:t></w:r></w:p>",
    )
    .join("");
  zip.file(
    "word/document.xml",
    '<w:document xmlns:w="' +
      w +
      '" xmlns:r="' +
      r +
      '"><w:body>' +
      body +
      '<w:p><w:r><w:t>Tail</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:left="1440" w:bottom="1440" w:right="1440"/></w:sectPr></w:body></w:document>',
  );
  for (const f of Object.values(zip.files)) f.date = new Date(2026, 0, 1);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}
async function inspect(page, report) {
  assert.equal(await page.locator(".doc-page").count(), 1);
  report.font = await page.evaluate(async (family) => {
    await document.fonts.ready;
    const host = document.querySelector(".doc-page"),
      origin = host.getBoundingClientRect();
    const rows = [...host.querySelectorAll(":scope > p")].map((p) => {
      const rect = p.getBoundingClientRect();
      const walk = document.createTreeWalker(p, NodeFilter.SHOW_TEXT),
        range = document.createRange(),
        lines = new Map();
      let css;
      while (walk.nextNode()) {
        const t = walk.currentNode;
        css = getComputedStyle(t.parentElement);
        for (let i = 0; i < t.length; i++) {
          range.setStart(t, i);
          range.setEnd(t, i + 1);
          const b = range.getBoundingClientRect();
          if (!b.width) continue;
          if (!lines.has(b.top))
            lines.set(b.top, {
              text: "",
              x: b.left - origin.left,
              y: b.top - origin.top,
            });
          const l = lines.get(b.top);
          l.text += t.data[i];
          l.width = b.right - origin.left - l.x;
        }
      }
      return {
        text: p.innerText,
        font: css.fontFamily,
        height: rect.height,
        y: rect.top - origin.top,
        lines: [...lines.values()],
      };
    });
    return {
      rows,
      faces: [...document.fonts]
        .filter((f) => f.family.replaceAll('"', "") === family)
        .map((f) => [f.style, f.weight, f.status])
        .sort(),
    };
  }, family);
}
async function edit(page) {
  await page.locator(".doc-page > p").last().click();
  await page.keyboard.press("End");
  await page.keyboard.type("!");
}
// Compare the complete printable area without the page shadow.
function pixelDiff(name) {
  const { PNG } = require("playwright-core/lib/utilsBundle");
  const [a, b] = ["up", "local"].map((v) =>
    PNG.sync.read(fs.readFileSync(out + "/" + v + "-" + name + "-paper.png")),
  );
  assert.equal(a.width, b.width);
  assert.equal(a.height, b.height);
  let changed = 0;
  for (let y = 10; y < a.height - 10; y++)
    for (let x = 10; x < a.width - 10; x++) {
      const offset = (y * a.width + x) * 4;
      if (a.data.readUInt32LE(offset) !== b.data.readUInt32LE(offset))
        changed++;
    }
  return changed;
}
// Exercise package boundaries separately from the renderer pairs below.
async function packageChecks() {
  const file = out + "/font-table.cjs";
  require("esbuild").buildSync({
    entryPoints: ["src/packages/docx-engine/font-table.ts"],
    bundle: true,
    platform: "node",
    packages: "external",
    outfile: file,
  });
  const { readEmbeddedFonts, sfntLineMetrics } = require(file);
  const bytes = fs.readFileSync(fontDir + "LiberationMono-Regular.ttf");
  const box = sfntLineMetrics(bytes);
  assert(box && box.ascent > 0 && box.descent > 0);
  assert.deepEqual(
    sfntLineMetrics(Buffer.concat([Buffer.alloc(7), bytes]).subarray(7)),
    box,
  );
  for (const end of [0, 11, 12, 32, 128])
    assert.equal(sfntLineMetrics(bytes.subarray(0, end)), null);
  const zip = new JSZip();
  zip.file("fonts/test.ttf", bytes);
  const paths = [
    "../fonts/test.ttf",
    "/fonts/test.ttf",
    "../../fonts/test.ttf",
    "../fonts/test.ttf",
    "file:///fonts/test.ttf",
    "/fonts/absent.ttf",
  ];
  const rels = paths.map(
    (path, i) =>
      '<Relationship Id="r' +
      i +
      '" Type="' +
      r +
      '/font" Target="' +
      path +
      '"' +
      (i === 3 ? ' TargetMode="External"' : "") +
      "/>",
  );
  zip.file(
    "word/_rels/fontTable.xml.rels",
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      rels.join("") +
      "</Relationships>",
  );
  const entries = paths.map((_, i) => ({
    name: "face" + i,
    embedded: { regular: { rId: "r" + i } },
  }));
  const fonts = await readEmbeddedFonts(zip, entries);
  assert.deepEqual(
    fonts.map((f) => f.family),
    ["face0", "face1"],
  );
  assert.deepEqual(fonts[0].lineMetrics, box);
}
async function main() {
  await packageChecks();
  console.log(out);
  const { files, meta } = await build(),
    own = await localFiles(files["index.html"]);
  assert.equal(meta.rev, "0688a85052a5e9143e2f25c38c61b73fb4a9a026");
  const browser = await chromium.launch({ channel: "chrome", headless: true }),
    cases = {};
  async function pair(name, bytes, save = false) {
    const opts = { inspect, ready: ".doc-page p" };
    const up = await render(browser, files, false, bytes, name, opts);
    const local = await render(
      browser,
      own,
      true,
      bytes,
      name,
      save ? { ...opts, edit } : opts,
    );
    const data = (cases[name] = {
      pixelDiff: pixelDiff(name),
      hash: sha(bytes),
      up: up.font,
      local: local.font,
      ms: [up.visibleMs, local.visibleMs],
    });
    console.log(
      name,
      ...[data.up, data.local].map((d) => [
        d.faces.length,
        d.rows.map((x) => [x.lines.length, x.height, x.y]),
      ]),
    );
  }
  try {
    for (const mode of ["regular", "relative", "fallback", "fallback-roman"]) {
      const input = await fixture(mode);
      fs.writeFileSync(out + "/source-" + mode + ".docx", input);
      await pair(mode, input, !mode.startsWith("fallback"));
      if (mode.startsWith("fallback")) continue;
      const saved = fs.readFileSync(out + "/" + mode + ".docx");
      const orig = await JSZip.loadAsync(input),
        next = await JSZip.loadAsync(saved);
      for (const part of [
        "word/fontTable.xml",
        "word/_rels/fontTable.xml.rels",
        ...cuts.map((c) => "word/fonts/" + c + ".odttf"),
      ]) {
        assert.equal(
          sha(await orig.file(part).async("nodebuffer")),
          sha(await next.file(part).async("nodebuffer")),
          part,
        );
      }
      await pair(mode + "-reopen", saved);
    }
  } finally {
    fs.writeFileSync(
      out + "/embedded.json",
      JSON.stringify(
        { rev: meta.rev, browser: browser.version(), cases },
        null,
        2,
      ),
    );
    await browser.close();
  }
  for (const [name, { up, local, pixelDiff }] of Object.entries(cases)) {
    // A blinking insertion mark occasionally changes 1-2 pixels in Chrome.
    assert(pixelDiff <= 3, name + " changed pixels: " + pixelDiff);
    assert.equal(up.faces.length, name.startsWith("fallback") ? 0 : 4);
    assert.deepEqual(local.faces, up.faces);
    assert.equal(local.rows.length, 5);
    assert.equal(
      local.rows[4].text,
      name.endsWith("reopen") ? "Tail!" : "Tail",
    );
    for (const [i, row] of local.rows.entries()) {
      const ref = up.rows[i];
      assert.equal(row.text, ref.text);
      assert.equal(row.lines.length, ref.lines.length);
      assert(
        Math.abs(row.y - ref.y) < 0.01,
        name + " paragraph " + i + " offset " + (row.y - ref.y),
      );
      assert(
        Math.abs(row.height - ref.height) < 0.01,
        name + " paragraph " + i + " height " + (row.height - ref.height),
      );
      for (const [k, line] of row.lines.entries()) {
        const other = ref.lines[k];
        assert.equal(line.text, other.text);
        assert(Math.abs(line.width - other.width) < 0.01);
        assert(Math.abs(line.x - other.x) < 0.01);
        assert(Math.abs(line.y - other.y) < 0.01);
      }
    }
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
