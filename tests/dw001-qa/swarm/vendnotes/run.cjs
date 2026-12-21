// Compare section-end note groups and the remaining document-end area after pagination.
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
  const pages = 3;
  const section = (i) =>
    '<w:sectPr><w:pgSz w:w="8640" w:h="9600"/><w:pgMar w:top="1080" w:right="1080" w:bottom="1080" w:left="1080" w:header="540" w:footer="540" w:gutter="0"/>' +
    ((mode === "skip" && i === 1) || (mode === "tail" && i !== 3)
      ? "<w:noEndnote/>"
      : mode === "explicit"
        ? '<w:noEndnote w:val="0"/>'
        : "") +
    "</w:sectPr>";
  const kinds = ["footnote", "endnote"];
  const para = (s, i) =>
    "<w:p>" +
    (i && i < pages ? "<w:pPr>" + section(i) + "</w:pPr>" : "") +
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
    );
    body += para(text("正文末尾" + i), i);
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
    for (let i = 1; i <= pages; i++)
      notes +=
        "<w:" +
        k +
        ' w:id="' +
        i +
        '">' +
        para(
          "<w:r><w:" + k + "Ref/></w:r>" +
            text((k === "footnote" ? "页脚注释" : "末尾注释") + i + "。"),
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
    '<w:endnotePr><w:pos w:val="' +
    (mode === "doc" ? "docEnd" : "sectEnd") +
    '"/></w:endnotePr>';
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
      section(pages) +
      "</w:body></w:document>",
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
    gap: select(".page-gap-note:not(.page-sect-note)"),
    sect: select(".page-sect-note"),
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
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const report = {};
  try {
    for (const key of [
      "sections",
      "skip",
      "tail",
      "doc",
      "explicit",
      "skip-reopen",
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
            local && key === "skip"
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
            console.log(
              key,
              side,
              ["ref", "sect", "gap", "foot", "end", "body"].map((k) =>
                row[side][k]
                  .map((i) => i.text + "@" + Math.round(i.rect[1]))
                  .join(" "),
              ),
            );
          },
        });
      }
      fs.writeFileSync(
        out + "/vendnotes.json",
        JSON.stringify(report, null, 2),
      );
      const count = ["tail", "doc"].includes(key) ? 0 : 2;
      for (const side of [
        row.local,
        row.up,
        ...(row.edited ? [row.edited] : []),
      ]) {
        assert.equal(side.sect.length, count);
        assert.equal(side.end.length, 3 - count);
        assert.equal(side.ref.length, 6);
        assert.deepEqual(
          [...side.sect, ...side.end].map((r) => r.mark),
          ["i", "ii", "iii"],
        );
        for (const [i, entry] of side.sect.entries()) {
          const section = key.startsWith("skip") ? 1 : i;
          assert(entry.rect[1] > side.body[2 * section + 1].rect[1]);
          assert(entry.rect[1] + entry.rect[3] < side.gap[section].rect[1]);
        }
        assert(side.end[0].rect[1] > side.body.at(-1).rect[1]);
        if (key.endsWith("-reopen"))
          assert(side.body[0].text.startsWith("复核"));
      }
      for (const name of ["sect", "end", "body", "ref", "foot", "gap"]) {
        assert.deepEqual(
          row.local[name].map((i) => i.text),
          row.up[name].map((i) => i.text),
        );
        for (const [i, entry] of row.local[name].entries()) {
          const delta = entry.rect.map((n, j) => n - row.up[name][i].rect[j]);
          assert(
            Math.abs(delta[0]) < 1 &&
              Math.abs(delta[1]) < 2 &&
              Math.abs(delta[3]) < 2,
            key + " " + name + " " + i + ": " + delta,
          );
        }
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
    }
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
