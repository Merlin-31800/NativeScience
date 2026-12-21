// Whole-app offline comparison of body calls, page-bottom footnotes and endnotes.
const assert = require("node:assert/strict"),
  fs = require("node:fs"),
  JSZip = require("jszip");
const { chromium } = require("playwright");
const { build, sha } = require("../updesk/build.cjs");
const { localFiles, render, out } = require("../vtable/run.cjs");
const w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
async function input(mode) {
  const z = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/format.docx"),
  );
  const file = (n, s) =>
    z.file(n, s, {
      date: new Date("2020-01-02T03:04:06Z"),
      createFolders: false,
    });
  const read = (n) => z.file(n).async("string");
  let rel = await read("word/_rels/document.xml.rels"),
    types = await read("[Content_Types].xml");
  function add(n, xml) {
    file("word/" + n + ".xml", xml);
    rel = rel.replace(
      "</Relationships>",
      '<Relationship Id="r' +
        n +
        '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/' +
        n +
        '" Target="' +
        n +
        '.xml"/></Relationships>',
    );
    types = types.replace(
      "</Types>",
      '<Override PartName="/word/' +
        n +
        '.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.' +
        n +
        '+xml"/></Types>',
    );
  }
  const pages = mode === "single" ? 1 : 3;
  const kinds = ["footnote", "endnote"];
  const para = (s, i) =>
    "<w:p>" +
    (i > 1 ? "<w:pPr><w:pageBreakBefore/></w:pPr>" : "") +
    s +
    "</w:p>";
  const text = (t) => "<w:r><w:t>" + t + "</w:t></w:r>";
  let body = "";
  for (let i = 1; i <= pages; i++) {
    body += para(
      text("第" + i + "页脚注") +
        '<w:r><w:footnoteReference w:id="' +
        i +
        '"/></w:r>' +
        text("与尾注") +
        '<w:r><w:endnoteReference w:id="' +
        i +
        '"/></w:r>' +
        text("。"),
      i,
    );
    body += para(text("正文末尾" + i));
  }
  for (const k of kinds) {
    let notes =
      "<w:" +
      k +
      ' w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:' +
      k +
      "><w:" +
      k +
      ' w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:' +
      k +
      ">";
    if (mode === "spacing")
      notes = notes.replace(
        "<w:p>",
        '<w:p><w:pPr><w:spacing w:before="30" w:after="45" w:line="360" w:lineRule="exact"/></w:pPr>',
      );
    for (let i = 1; i <= pages; i++)
      notes +=
        "<w:" +
        k +
        ' w:id="' +
        i +
        '">' +
        para(
          (mode === "bracket" ? text("(") : "") +
            (mode === "missing" ? "" : "<w:r><w:" + k + "Ref/></w:r>") +
            text(
              (mode === "bracket" ? ")" : "") +
                (k === "footnote" ? "页脚注释" : "末尾注释") +
                i +
                "。",
            ),
        ) +
        "</w:" +
        k +
        ">";
    add(
      k + "s",
      "<w:" + k + 's xmlns:w="' + w + '">' + notes + "</w:" + k + "s>",
    );
  }
  const settings =
    mode === "custom"
      ? '<w:footnotePr><w:numFmt w:val="upperLetter"/><w:numStart w:val="2"/></w:footnotePr><w:endnotePr><w:numFmt w:val="upperRoman"/><w:numStart w:val="4"/></w:endnotePr>'
      : mode === "restart"
        ? '<w:footnotePr><w:numFmt w:val="decimal"/><w:numStart w:val="3"/><w:numRestart w:val="eachPage"/></w:footnotePr>'
        : "";
  add(
    "settings",
    '<w:settings xmlns:w="' + w + '">' + settings + "</w:settings>",
  );
  file(
    "word/document.xml",
    '<w:document xmlns:w="' +
      w +
      '"><w:body>' +
      body +
      '<w:sectPr><w:pgSz w:w="8640" w:h="9600"/><w:pgMar w:top="1080" w:right="1080" w:bottom="1080" w:left="1080" w:header="540" w:footer="540" w:gutter="0"/></w:sectPr></w:body></w:document>',
  );
  file("word/_rels/document.xml.rels", rel);
  file("[Content_Types].xml", types);
  return z.generateAsync({ type: "nodebuffer" });
}
function inspect() {
  const page = document.querySelector(".page-wrap"),
    pos = page.getBoundingClientRect();
  const box = (e) => {
    const r = e.getBoundingClientRect();
    return [r.x - pos.x, r.y - pos.y, r.width, r.height];
  };
  const select = (s) =>
    [...page.querySelectorAll(s)].map((e) => ({
      text: e.textContent.replace(/[✎×]/g, ""),
      cls: e.className,
      rect: box(e),
      font: getComputedStyle(e).fontSize,
      mark: e.querySelector("sup")?.textContent,
    }));
  const bars = [...page.querySelectorAll(".page-gap-notes,.page-notes")].map(
    (e) => {
      const s = getComputedStyle(e, "::before");
      return {
        box: box(e),
        w: s.width,
        h: s.height,
        line: s.borderBottomWidth,
      };
    },
  );
  return {
    ref: select(".doc-note-ref"),
    gap: select(".page-gap-note"),
    foot: select(".page-notes:not(.page-endnotes) .page-note"),
    end: select(".page-endnotes .page-note"),
    body: select(".doc-page > p"),
    bars,
  };
}
async function main() {
  console.log(out);
  const { files } = await build(),
    own = await localFiles(files["index.html"]);
  files["index.html"] = own["index.html"] = Buffer.from(
    Buffer.from(files["index.html"])
      .toString()
      .replace("</head>", '<script src="./menu.js"></script></head>'),
  );
  files["menu.js"] = own["menu.js"] = Buffer.from(
    "window.desktop.onMenuCommand=fn=>{window.menu=fn;return ()=>{if(window.menu===fn)delete window.menu}}",
  );
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const report = {};
  try {
    for (const key of [
      "spacing",
      "single",
      "continuous",
      "restart",
      "bracket",
      "custom",
      "missing",
      "restart-reopen",
      "bracket-reopen",
    ]) {
      const bytes = key.endsWith("-reopen")
          ? fs.readFileSync(out + "/" + key.split("-")[0] + ".docx")
          : await input(key),
        row = (report[key] = { input: sha(bytes) });
      for (const local of [false, true]) {
        const side = local ? "local" : "up";
        await render(browser, local ? own : files, local, bytes, key, {
          height: 2350,
          edit:
            local && ["restart", "bracket"].includes(key)
              ? async (p) => {
                  await p.locator(".doc-page p").first().click();
                  await p.keyboard.press("Control+Home");
                  await p.keyboard.insertText("复核");
                  await p.waitForTimeout(550);
                  row.edited = await p.evaluate(inspect);
                }
              : undefined,
          ready: ".doc-note-ref",
          inspect: async (p, r) => {
            row[side] = await p.evaluate(inspect);
            row[side].ms = r.visibleMs;
            await p
              .locator(".page-wrap")
              .first()
              .screenshot({
                path: out + "/" + side + "-" + key + "-notes.png",
              });
            if (key === "spacing" || key === "bracket-reopen") {
              await p.evaluate(() => {
                window.desktop.listPrinters = async () => [];
                window.print = window.desktop.print = () => {
                  throw Error("no printing");
                };
              });
              await p.locator(".doc-page").first().focus();
              await p.evaluate(() => window.menu("print"));
              await p
                .locator(".pagination-preview .pv-footnotes")
                .first()
                .waitFor({ state: "attached", timeout: 3500 });
              row[side].preview = await p.evaluate(() =>
                [
                  ...document.querySelectorAll(".pagination-preview .pv-page"),
                ].map((el) => ({
                  foot: [
                    ...el.querySelectorAll(".pv-footnotes .pv-footnote"),
                  ].map((n) => n.textContent),
                  end: [
                    ...el.querySelectorAll(".pv-endnotes .pv-footnote"),
                  ].map((n) => n.textContent),
                  rule: getComputedStyle(
                    el.querySelector(".pv-footnotes"),
                    "::before",
                  ).height,
                })),
              );
              await p
                .locator(".print-preview-zoom .pv-page")
                .first()
                .screenshot({
                  path: out + "/" + side + "-" + key + "-preview.png",
                });
              console.log("preview", row[side].preview);
            }
            console.log(
              key,
              side,
              ["ref", "gap", "foot", "end"].map((k) =>
                row[side][k]
                  .map((i) => i.text + "@" + Math.round(i.rect[1]))
                  .join(" "),
              ),
            );
          },
        });
      }
      for (const [i, b] of row.local.bars.entries()) {
        assert.equal(b.h, row.up.bars[i].h);
        assert(Math.abs(b.box[1] - row.up.bars[i].box[1]) < 2);
      }
      assert.deepEqual(row.local.preview, row.up.preview);
      const measured = ["ref", "gap", "foot", "end"];
      const count = key === "single" ? 1 : 3;
      assert.equal(row.up.ref.length, count * 2);
      assert.equal(row.up.gap.length, count - 1);
      assert.equal(row.up.foot.length, 1);
      assert.equal(row.up.end.length, count);
      for (const group of measured) {
        const signs = (side) => side[group].map((r) => [r.text, r.mark]);
        assert.deepEqual(signs(row.local), signs(row.up), key + " " + group);
        if (row.edited) assert.deepEqual(signs(row.edited), signs(row.up));
        for (const [i, r] of row.local[group].entries()) {
          const a = row.up[group][i];
          assert(
            Math.abs(a.rect[0] - r.rect[0]) < 1 &&
              Math.abs(a.rect[1] - r.rect[1]) < 2,
            key + " " + group + " " + i,
          );
        }
      }
      for (const side of [row.up, row.local]) {
        assert.equal(side.bars.length, count + 1);
        assert(side.bars.every((b) => b.w === "192px" && b.line === "1px"));
        assert(side.end[0].rect[1] > side.body.at(-1).rect[1]);
        assert(side.end.at(-1).rect[1] < side.foot[0].rect[1]);
        if (key.endsWith("-reopen"))
          assert(side.body[0].text.startsWith("复核"));
      }
      if (row.edited) {
        const actual = await JSZip.loadAsync(
            fs.readFileSync(out + "/" + key + ".docx"),
          ),
          original = await JSZip.loadAsync(bytes);
        for (const n of ["word/footnotes.xml", "word/endnotes.xml"]) {
          assert.equal(
            await actual.file(n).async("string"),
            await original.file(n).async("string"),
          );
        }
      }
      fs.writeFileSync(out + "/vnotes.json", JSON.stringify(report, null, 2));
    }
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
