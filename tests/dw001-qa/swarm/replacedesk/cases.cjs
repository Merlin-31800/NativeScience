"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const p = require("node:path");
const JSZip = require("jszip");
const { createHash } = require("node:crypto");
const { DOMParser } = require("@xmldom/xmldom");
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sha = "f8cdad8a7fc8104d6427c4053fda5680f26cd647a45a0ca5819c6f1c33a45317";
const prompt = "把选中句子中的反应改为响应，其他内容不变。";
const selection = { anchor: 31, head: 19, text: "反应时间为 24 ms。" };
const args = { html: "响应时间为 24 ms。" };
async function seed() {
  const file = p.resolve(
    __dirname,
    "../../../../../snapshot/.tmp/dw001-qa-size-input-12c507e0/size.docx",
  );
  const bytes = fs.readFileSync(file);
  assert.equal(digest(bytes), sha);
  return bytes;
}
async function verify({ before, after, output, side }) {
  assert.equal(digest(before), sha);
  assert(["local", "up"].includes(side));
  const [a, b] = await Promise.all(
    [before, after].map((buf) => JSZip.loadAsync(buf, { checkCRC32: true })),
  );
  const part = "word/document.xml";
  const original = await a.file(part).async("string");
  const changed = await b.file(part).async("string");
  const expected =
    original.slice(0, original.lastIndexOf("反应时间为")) +
    original
      .slice(original.lastIndexOf("反应时间为"))
      .replace("反应时间为", "响应时间为");
  const doc = new DOMParser().parseFromString(changed, "application/xml");
  assert.equal(doc.getElementsByTagName("w:p").length, 1);
  assert.equal(
    Array.from(doc.getElementsByTagName("w:t"), (e) => e.textContent).join(""),
    "甲组：反应时间为 24 ms。乙组：响应时间为 24 ms。（复测）",
  );
  const parts = (z) =>
    Object.keys(z.files)
      .filter((k) => !z.files[k].dir)
      .sort();
  if (side === "local") {
    assert.deepEqual(parts(a), parts(b));
    for (const k of parts(a))
      if (k !== part)
        assert.deepEqual(
          await a.file(k).async("nodebuffer"),
          await b.file(k).async("nodebuffer"),
          k,
        );
    assert.equal(changed, expected);
  } else {
    assert.match(output, /Replaced the selected text in block 0/);
    assert(output.includes(args.html) && output.includes(selection.text));
    const runs = Array.from(doc.getElementsByTagName("w:r"));
    assert.deepEqual(
      runs.slice(0, 5).map((n) => n.textContent),
      ["甲组：", "反应时间为", " 24 ", "ms。", "乙组："],
    );
    // The pinned upstream flattens a mixed selection into one italic run.
    // Keep this visible as a difference from the local format-preserving path.
    assert.equal(runs.length, 7);
    assert.equal(runs[5].textContent, args.html);
    assert.equal(runs[5].getElementsByTagName("w:i").length, 1);
    assert.equal(runs[5].getElementsByTagName("w:b").length, 0);
    assert.equal(runs[5].getElementsByTagName("w:color").length, 0);
    assert.equal(runs.at(-1).textContent, "（复测）");
    assert.equal(runs[2].getElementsByTagName("w:b").length, 1);
    assert.equal(
      runs[2].getElementsByTagName("w:color")[0].getAttribute("w:val"),
      "CC0022",
    );
    assert.equal(runs[1].getElementsByTagName("w:i").length, 1);
  }
  return { sameXmlExceptTarget: changed === expected, parts: parts(b) };
}
module.exports = [
  { name: "replace_selection", prompt, args, selection, seed, verify },
];
