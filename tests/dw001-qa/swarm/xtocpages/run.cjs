// CMD-211/212. Same fixture, offline full renderers and real DocxStorage.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const JSZip = require("jszip");
const { chromium } = require("playwright");
const { build, sha } = require("../updesk/build.cjs");
const { render, out } = require("../vtable/run.cjs");
// Keep vtable's aliases and esbuild settings; only the entry adds the app's ToastHost.
const source = fs.readFileSync(require.resolve("../vtable/run.cjs"), "utf8");
const bundle = source.slice(
  source.indexOf("const alias ="),
  source.indexOf("function broker()"),
);
const path = require("node:path");
const localFiles = require("node:vm").compileFunction(
  bundle.replace(
    "src/renderer/src/components/word/main.tsx",
    "tests/dw001-qa/swarm/xtocpages/entry.tsx",
  ) + "\nreturn localFiles",
  ["require", "dir", "es", "path", "fs"],
)(require, path.dirname(out), require("esbuild"), path, fs);
const report = {};
async function fixture() {
  const z = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/format.docx"),
  );
  const cap = (label, n, desc, br) =>
    '<w:p><w:pPr><w:pStyle w:val="Caption"/>' +
    (br ? "<w:pageBreakBefore/>" : "") +
    '</w:pPr><w:r><w:t xml:space="preserve">' +
    label +
    ' </w:t></w:r><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> SEQ ' +
    label +
    ' \\* ARABIC </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>' +
    n +
    '</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r><w:r><w:t xml:space="preserve"> ' +
    desc +
    "</w:t></w:r></w:p>";
  z.file(
    "word/document.xml",
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Figures</w:t></w:r></w:p><w:p/>' +
      cap("图", 1, "Alpha") +
      cap("表", 1, "Table A") +
      cap("图", 2, "Beta", true) +
      '<w:p><w:r><w:t>End</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="11906" w:h="9990"/><w:pgMar w:top="900" w:bottom="900" w:left="1440" w:right="1440"/></w:sectPr></w:body></w:document>',
    { date: new Date("2020-01-01Z") },
  );
  return z.generateAsync({ type: "nodebuffer" });
}
function rows() {
  const root = document.querySelector(".doc-page").getBoundingClientRect();
  return [...document.querySelectorAll(".doc-page .doc-toc-line")].map((el) => {
    const read = (k) => el.querySelector(".doc-toc-" + k);
    const rect = read("page").getBoundingClientRect();
    return [
      read("title").innerText,
      read("page").innerText,
      rect.x - root.x,
      rect.y - root.y,
    ];
  });
}
async function main() {
  console.log(out);
  const { files, meta } = await build(),
    own = await localFiles(files["index.html"]);
  report.rev = meta.rev;
  const input = await fixture();
  fs.writeFileSync(out + "/input.docx", input);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    for (const key of ["insert", "change", "reopen", "locked"]) {
      let bytes =
        key === "insert"
          ? input
          : fs.readFileSync(
              out + (key === "reopen" ? "/change.docx" : "/insert.docx"),
            );
      if (key === "change" || key === "locked") {
        const zip = await JSZip.loadAsync(bytes);
        let xml = await zip.file("word/document.xml").async("string");
        const before = xml.lastIndexOf("Beta");
        assert(before > xml.indexOf("Beta"));
        xml = xml.slice(0, before) + "BetaX" + xml.slice(before + 4);
        if (key === "locked")
          xml = xml.replace(
            'w:fldCharType="begin"',
            'w:fldCharType="begin" w:fldLock="1"',
          );
        zip.file("word/document.xml", xml);
        bytes = await zip.generateAsync({ type: "nodebuffer" });
        fs.writeFileSync(out + "/" + key + "-input.docx", bytes);
      }
      for (const local of [false, true]) {
        const id = (local ? "local-" : "up-") + key;
        const rec = (report[id] = { input: sha(bytes) });
        await render(browser, local ? own : files, local, bytes, key, {
          ready: ".doc-page > p",
          height: 1120,
          edit:
            local && (key === "insert" || key === "change")
              ? async () => {}
              : undefined,
          inspect: async (p, r) => {
            p.setDefaultTimeout(2400);
            rec.visibleMs = r.visibleMs;
            const shot = (stage) =>
              p.screenshot({ path: out + "/" + id + "-" + stage + ".png" });
            const inspect = async (stage) => {
              await p.waitForTimeout(400);
              rec[stage] = await p.evaluate(rows);
              console.log(id, stage, rec[stage]);
              await shot(stage);
            };
            if (key === "reopen") return inspect("saved");
            p.on("dialog", async (d) => {
              rec.dialog = d.message();
              await d.dismiss();
            });
            if (key === "insert")
              await p.locator(".doc-page > p").nth(1).click();
            await p.getByText("引用", { exact: true }).first().click();
            const t0 = performance.now();
            const elapsed = async () => {
              await p.evaluate(
                () =>
                  new Promise((r) =>
                    requestAnimationFrame(() =>
                      requestAnimationFrame(() => r()),
                    ),
                  ),
              );
              return performance.now() - t0;
            };
            if (key === "insert") {
              await p
                .locator('button[data-tip*="插入图表目录"]')
                .first()
                .click();
              await p
                .locator('.doc-page .doc-toc-line, select[data-it="label"]')
                .first()
                .waitFor();

              if (await p.locator('select[data-it="label"]').count()) {
                await p.locator('select[data-it="label"]').selectOption("图");
                await p.locator("button[type=submit].primary").click();
              }
              rec.uiMs = await elapsed();
              await inspect("inserted");
              return;
            }
            await p
              .locator('button[data-tip="插入图表目录"]')
              .locator(
                'xpath=ancestor::div[contains(@class,"ribbon-group-items")][1]',
              )
              .locator('button[data-tip="更新目录"]')
              .first()
              .click();
            rec.uiMs = await elapsed();
            await inspect("updated");
            rec.locked = (await p.locator("body").innerText()).includes(
              "已锁定",
            );
            console.log(id, rec.locked);
          },
        });
        fs.writeFileSync(
          out + "/figures.json",
          JSON.stringify(report, null, 2),
        );
      }
      const left = report["up-" + key],
        right = report["local-" + key];
      assert.equal(left.input, right.input);
      const stage =
        key === "insert" ? "inserted" : key === "reopen" ? "saved" : "updated";
      for (const side of [left, right]) {
        assert.deepEqual(
          side[stage].map((r) => r.slice(0, 2)),
          [
            ["图 1 Alpha", "1"],
            [
              key === "change" || key === "reopen" ? "图 2 BetaX" : "图 2 Beta",
              "2",
            ],
          ],
        );
        if (key === "locked") assert.equal(side.locked, true);
      }
      report[key + "MaxPageDelta"] = Math.max(
        ...left[stage].flatMap((row, i) =>
          row.slice(2).map((n, j) => Math.abs(n - right[stage][i][j + 2])),
        ),
      );
      assert(report[key + "MaxPageDelta"] <= 1);
      if (key === "insert" || key === "change") {
        const z = await JSZip.loadAsync(
          fs.readFileSync(out + "/" + key + ".docx"),
        );
        const xml = await z.file("word/document.xml").async("string");
        assert.equal(xml.match(/<w:instrText\b[^>]*>\s*TOC\b/g)?.length, 1);
        assert.equal(xml.match(/<w:instrText\b[^>]*>\s*SEQ\b/g)?.length, 3);
        assert(xml.includes('\\c "图"'));
        assert.equal(xml.match(/<w:pStyle w:val="TableofFigures"/g)?.length, 2);
        if (key === "change") assert.equal(xml.match(/BetaX/g)?.length, 2);
      }
      fs.writeFileSync(out + "/figures.json", JSON.stringify(report, null, 2));
    }
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
