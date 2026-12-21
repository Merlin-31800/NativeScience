"use strict";
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const JSZip = require("jszip");
const { DOMParser } = require("@xmldom/xmldom");
const prompt =
  "请在文末追加两段，第一段为 First result. 第二段为 Second result. 不要修改已有正文。";
const writerHtml = "<p>First result.</p><p>Second result.</p>";
const seed = async () => {
  const data = fs.readFileSync(
    path.resolve(
      __dirname,
      "../../../../../snapshot/.tmp/dw001-qa-size-input-12c507e0/size.docx",
    ),
  );
  assert.equal(
    createHash("sha256").update(data).digest("hex"),
    "f8cdad8a7fc8104d6427c4053fda5680f26cd647a45a0ca5819c6f1c33a45317",
  );
  return data;
};
async function read(bytes) {
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  const xml = await zip.file("word/document.xml").async("string");
  const body = new DOMParser()
    .parseFromString(xml, "application/xml")
    .getElementsByTagName("w:body")[0];
  const text = Array.from(body.getElementsByTagName("w:p"), (p) =>
    Array.from(p.getElementsByTagName("w:t"), (n) => n.textContent).join(""),
  );
  return { xml, text };
}
async function verifyFile({ before, after, keep = false }) {
  assert.equal(before.equals(await seed()), true);
  const input = await read(before);
  const saved = await read(after);
  assert.equal(input.text.length, 1);
  assert.deepEqual(saved.text, [
    ...input.text,
    "First result.",
    ...(keep ? [] : ["Second result."]),
  ]);
  assert.equal(saved.xml.includes("Broken tail"), false);
}
async function verify({ before, after, output, side }) {
  await verifyFile({ before, after });
  if (side === "up")
    assert.match(output, /Content written by the system \(2 block\(s\)/);
  else assert.equal(output, "applied");
}
module.exports = [
  {
    name: "write_document",
    prompt,
    args: { plan: prompt, afterBlockIndex: 0 },
    seed,
    writerHtml,
    verifyFile,
    verify,
  },
];
