// Column flow in two actual offline renderers. Keep each fixture, saved document and image.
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
    .replaceAll(".tmp/updesk", ".tmp/vcolumns/updesk")
    .replaceAll(".tmp/vtable", ".tmp/vcolumns");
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
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  );
  put(
    "_rels/.rels",
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  const sec = (col) =>
    '<w:sectPr><w:type w:val="continuous"/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:left="1440" w:right="1440" w:top="1440" w:bottom="1440"/>' +
    col +
    "</w:sectPr>";
  const run = (s) =>
    '<w:r><w:rPr><w:rFonts w:ascii="Arial" w:eastAsia="宋体"/><w:sz w:val="24"/></w:rPr><w:t>' +
    s +
    "</w:t></w:r>";
  const para = (s, end = "") =>
    '<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="360" w:lineRule="exact"/>' +
    end +
    "</w:pPr>" +
    run(s) +
    "</w:p>";
  const col =
    mode === "unequal"
      ? '<w:cols w:num="2" w:equalWidth="0"><w:col w:w="3300" w:space="420"/><w:col w:w="5306"/></w:cols>'
      : '<w:cols w:num="' +
        (mode === "single" ? "1" : mode === "triple" ? "3" : "2") +
        '" w:space="420"' +
        (["rule", "triple", "single"].includes(mode) ? ' w:sep="1"' : "") +
        "/>";
  const count = mode === "long" ? 50 : 12;
  const body = Array.from({ length: count }, (_, i) =>
    para(
      "段" +
        String(i + 1).padStart(2, "0") +
        " 样品分析" +
        (mode === "triple" ? "" : "，观察结果并记录温度和电导率。"),
    ),
  ).join("");
  const content =
    mode === "mixed"
      ? para("试验报告：分栏观察记录", sec('<w:cols w:num="1"/>')) +
        body +
        sec(col)
      : body + sec(col);
  put(
    "word/document.xml",
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      content +
      "</w:body></w:document>",
  );
  return z.generateAsync({ type: "nodebuffer" });
}
async function measure() {
  const root = document.querySelector(".doc-page");
  const b = root.getBoundingClientRect(),
    cs = getComputedStyle(root);
  const texts = [];
  const rules = [...document.querySelectorAll(".page-column-rule")].map((e) => {
    const r = e.getBoundingClientRect();
    return [r.x - b.x, r.y - b.y, r.width, r.height];
  });
  for (const p of root.querySelectorAll("p")) {
    const lines = [];
    const w = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
    while (w.nextNode()) {
      const n = w.currentNode;
      const r = document.createRange();
      for (let i = 0; i < n.length; i++) {
        r.setStart(n, i);
        r.setEnd(n, i + 1);
        const rec = r.getBoundingClientRect();
        const last = lines.at(-1);
        if (!last || Math.abs(last.y - (rec.y - b.y)) > 5)
          lines.push({ x: rec.x - b.x, y: rec.y - b.y, text: "" });
        lines.at(-1).text += n.data[i];
      }
    }
    if (lines.length) texts.push(lines);
  }
  return {
    width: b.width,
    height: b.height,
    zoom: getComputedStyle(root.closest(".doc-zoom")).zoom,
    cols: cs.columnCount,
    rules,
    rule: cs.columnRule,
    gap: cs.columnGap,
    texts,
  };
}
async function main() {
  console.log(out);
  const { meta, files } = await build();
  const local = await localFiles(files["index.html"]);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const report = {
    browser: browser.version(),
    rev: meta.rev,
    local: sha(local["main.js"]),
    up: sha(files["main.js"]),
    cases: {},
  };
  try {
    for (const mode of [
      "single",
      "double",
      "triple",
      "rule",
      "reopened",
      "mixed",
      "unequal",
      "long",
    ]) {
      const data =
        mode === "reopened"
          ? fs.readFileSync(path.join(out, "rule.docx"))
          : await input(mode);
      if (mode === "rule")
        fs.writeFileSync(path.join(out, "rule-original.docx"), data);
      const record = (report.cases[mode] = { hash: sha(data) });
      for (const [name, assets] of [
        ["up", files],
        ["local", local],
      ]) {
        await render(browser, assets, name === "local", data, mode, {
          ready: ".doc-page p",
          edit:
            mode === "rule" && name === "local"
              ? async (page) => {
                  await page.locator(".doc-page p").first().click();
                  await page.keyboard.press("Control+Home");
                  await page.keyboard.insertText("补录");
                }
              : undefined,
          inspect: async (page, s) => {
            record[name] = {
              ...(await page.evaluate(measure)),
              ms: s.visibleMs,
            };
          },
        });
      }
      const { up, local: ours } = record;
      if (["rule", "double", "reopened"].includes(mode)) {
        const { loadImage, createCanvas } = require("@napi-rs/canvas");
        for (const name of ["local", "up"]) {
          const image = await loadImage(
            path.join(out, name + "-" + mode + "-paper.png"),
          );
          const ctx = createCanvas(image.width, image.height).getContext("2d");
          ctx.drawImage(image, 0, 0);
          const ink = [];
          for (let y = 0; y < image.height; y++)
            if (
              Math.min(
                ...ctx.getImageData(Math.floor(image.width / 2) - 7, y, 15, 1)
                  .data,
              ) < 225
            )
              ink.push(y);
          record[name].ruleRows = ink.length;
        }
        assert(Math.abs(up.ruleRows - ours.ruleRows) < 6);
        assert(
          mode === "double"
            ? ours.ruleRows === 0
            : ours.ruleRows > 200 && ours.ruleRows < 500,
        );
      }
      const shape = (x) => x.texts.map((t) => t.map((l) => l.text));
      const lines = (x) => x.texts.flatMap((t) => t.map((l) => [l.x, l.y]));
      const a = lines(up),
        b = lines(ours);
      record.same = JSON.stringify(shape(up)) === JSON.stringify(shape(ours));
      record.maxDelta = record.same
        ? [0, 1].map((i) =>
            Math.max(...a.map((r, j) => Math.abs(r[i] - b[j][i]))),
          )
        : null;
      console.log(
        mode,
        up.cols,
        ours.cols,
        up.rule,
        ours.rule,
        up.zoom,
        ours.zoom,
        a.length,
        b.length,
        record.maxDelta,
        up.rules,
        ours.rules,
      );
      fs.writeFileSync(out + "/report.json", JSON.stringify(report, null, 2));
      if (mode === "reopened") assert(ours.texts[0][0].text.startsWith("补录"));
      assert(record.same && a.length > 0);
      if (["double", "triple", "rule", "single"].includes(mode))
        assert.equal(
          new Set(ours.texts.map((p) => p[0].x)).size,
          mode === "single" ? 1 : mode === "triple" ? 3 : 2,
        );
      assert(record.maxDelta[0] < 1 && record.maxDelta[1] < 1);
      assert.equal(ours.rules.length, up.rules.length);
      assert.equal(
        ours.rules.length,
        mode === "triple" ? 2 : ["rule", "reopened"].includes(mode) ? 1 : 0,
      );
      for (let i = 0; i < up.rules.length; i++) {
        const [x, y, w, h] = up.rules[i],
          [ox, oy, ow, oh] = ours.rules[i];
        assert(
          Math.abs(x - ox) < 1 &&
            Math.abs(y - oy) < 2 &&
            ow === w &&
            Math.abs(h - oh) < 6,
        );
        assert(oh < ours.height / 2);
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
