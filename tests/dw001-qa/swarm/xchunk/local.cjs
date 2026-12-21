const assert = require("node:assert/strict");
const JSZip = require("jszip");
const esbuild = require("esbuild");
const out = require("node:path").join(
  require("node:fs").mkdtempSync(".tmp/xchunk-"),
  "local.cjs",
);
esbuild.buildSync({
  entryPoints: ["src/packages/docx-engine/alt-chunk.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: out,
});
const { altChunkToDocx, altChunkPartPath, setAltChunkHtmlConverter } = require(
  require("node:path").resolve(out),
);
const rel = (target, targetMode) =>
  new Map([["r", { target, type: "test/aFChunk", targetMode }]]);
async function check() {
  for (const path of [
    "../../unsafe",
    "https://example.invalid/source",
    "//other",
    "file:other",
    "#this",
  ])
    assert.equal(altChunkPartPath(rel(path), "r"), null);
  assert.equal(
    altChunkPartPath(rel("../source.html"), "r", "custom/data/doc.xml"),
    "custom/source.html",
  );
  assert.equal(altChunkPartPath(rel("source.html", "External"), "r"), null);
  assert.equal(altChunkPartPath(rel("source.html", "external"), "r"), null);
  const z = new JSZip();
  z.file(
    "word/source.html",
    "<title>Ignore</title><p>One &amp; Two <b>Bold</b> <i>Italic</i><br>Next</p><p hidden>Ignore</p><p>&lt;w:tbl&gt;</p>",
  );
  setAltChunkHtmlConverter(async () => null);
  const bytes = await altChunkToDocx(
    z,
    rel("./source.html"),
    "r",
    async () => "text/html",
  );
  const xml = await (await JSZip.loadAsync(bytes))
    .file("word/document.xml")
    .async("string");
  assert.equal(require("fast-xml-parser").XMLValidator.validate(xml), true);
  for (const item of [
    "One &amp; Two ",
    "<w:b/>",
    "<w:i/>",
    "<w:br/>",
    "&lt;w:tbl&gt;",
  ])
    assert.ok(xml.includes(item));
  assert.ok(!xml.includes("Ignore"));
  console.log("PASS local static path/format/escaping and null bridge");
}
check().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
