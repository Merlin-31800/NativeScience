"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { test } = require("node:test");
const JSZip = require("jszip");
const { audit } = require("./run.cjs");
const { DOMParser, XMLSerializer } = require("@xmldom/xmldom");
const ns = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
function statusOf(a, item) {
  const check = a.checks.find((c) => c.item === item);
  assert.ok(check, item);
  return check.status;
}
test("invalid zip and missing main part fail closed", async () => {
  await assert.rejects(audit().examine(Buffer.from("invalid")));
  await assert.rejects(
    audit().examine(await new JSZip().generateAsync({ type: "nodebuffer" })),
    /缺少 Word 正文/,
  );
});
test("an empty document cannot satisfy the exercise", async () => {
  const z = new JSZip();
  z.file(
    "word/document.xml",
    '<a:document xmlns:a="' + ns + '"><a:body/></a:document>',
  );
  const a = audit();
  await a.examine(await z.generateAsync({ type: "nodebuffer" }));
  assert.deepEqual(
    a.checks.filter((c) => c.status === "通过"),
    [],
  );
});
const sample = process.argv[2];
test(
  "remove comments, change data, shift an anchor mode and corrupt field codes in memory",
  { skip: !sample },
  async () => {
    const original = fs.readFileSync(sample);
    const base = audit();
    await base.examine(original);
    const z = await JSZip.loadAsync(original);
    const key = "word/document.xml";
    const d = new DOMParser().parseFromString(
      await z.file(key).async("string"),
      "text/xml",
    );
    const row = d.getElementsByTagNameNS(ns, "tr")[2];
    row
      .getElementsByTagNameNS(ns, "tc")[1]
      .getElementsByTagNameNS(ns, "t")[0].textContent = "-42";
    const mode = d.getElementsByTagNameNS("*", "wrapThrough")[0];
    mode.parentNode.replaceChild(
      d.createElementNS(mode.namespaceURI, "wp:wrapSquare"),
      mode,
    );
    for (const e of Array.from(d.getElementsByTagNameNS(ns, "instrText")))
      e.textContent = e.textContent.replace(/\bTOC\b/, "UNKNOWN");
    z.file(key, new XMLSerializer().serializeToString(d));
    z.remove("word/comments.xml");
    const altered = audit();
    await altered.examine(await z.generateAsync({ type: "nodebuffer" }));
    for (const item of [
      "导师批注 1 原文、范围和引用",
      "七个时点、两组浓度",
      "穿越 使用原装置图",
      "插图目录 域、标题与页码缓存",
    ]) {
      assert.equal(statusOf(base, item), "通过", item);
      assert.equal(statusOf(altered, item), "未通过", item);
    }
    assert.ok(original.equals(fs.readFileSync(sample)));
  },
);
