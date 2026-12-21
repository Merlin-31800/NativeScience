// Offline paired rendering, real ribbon actions and a local DocxStorage round-trip.
const assert = require("node:assert/strict"),
  fs = require("node:fs"),
  JSZip = require("jszip");
const { chromium } = require("playwright");
const { build, sha } = require("../updesk/build.cjs");
const { localFiles, render, out } = require("../vtable/run.cjs");
const report = {};
const persist = () =>
  fs.writeFileSync(out + "/toc.json", JSON.stringify(report, null, 2));
const titles = ["Alpha", "Beta", "Gamma", "Delta"];
async function fixture() {
  const z = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/format.docx"),
  );
  const h = titles
    .map(
      (s, i) =>
        '<w:p><w:pPr><w:pStyle w:val="Heading' +
        ((i % 2) + 1) +
        '"/>' +
        (i % 2 ? "" : "<w:pageBreakBefore/>") +
        '<w:outlineLvl w:val="' +
        (i % 2) +
        '"/></w:pPr><w:r><w:t>' +
        s +
        "</w:t></w:r></w:p><w:p><w:r><w:t>Text " +
        i +
        "</w:t></w:r></w:p>",
    )
    .join("");
  const w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const put = (p, s) =>
    z.file("word/" + p + ".xml", s, { date: new Date("2022-01-01Z") });
  put(
    "document",
    '<w:document xmlns:w="' +
      w +
      '"><w:body><w:p><w:r><w:t>Outline</w:t></w:r></w:p><w:p/>' +
      h +
      '<w:sectPr><w:pgSz w:w="11520" w:h="11000"/><w:pgMar w:left="1440" w:right="1440" w:top="1200" w:bottom="1200"/></w:sectPr></w:body></w:document>',
  );
  put(
    "styles",
    '<w:styles xmlns:w="' +
      w +
      '"><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
      [1, 2]
        .map(
          (n) =>
            '<w:style w:type="paragraph" w:styleId="Heading' +
            n +
            '"><w:name w:val="heading ' +
            n +
            '"/><w:pPr><w:outlineLvl w:val="' +
            (n - 1) +
            '"/></w:pPr></w:style>',
        )
        .join("") +
      "</w:styles>",
  );
  return z.generateAsync({ type: "nodebuffer" });
}
async function main() {
  console.log(out);
  const { files, meta } = await build(),
    own = await localFiles(files["index.html"]);
  report.rev = meta.rev;
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const input = await fixture();
  fs.writeFileSync(out + "/input.docx", input);
  try {
    async function pair(key, bytes, action, save) {
      const row = (report[key] = { hash: sha(bytes) });
      for (const local of [false, true]) {
        const side = local ? "local" : "up",
          rec = (row[side] = {});
        await render(browser, local ? own : files, local, bytes, key, {
          ready: ".doc-page h1",
          height: 1250,
          inspect: async (p, r) => {
            rec.visibleMs = r.visibleMs;
            rec.alerts = [];
            p.on("dialog", async (d) => {
              rec.alerts.push(d.message());
              await d.accept();
            });
            const capture = async (label) => {
              await p.waitForTimeout(400);
              rec[label] = await p.evaluate(() => {
                const doc = document.querySelector(".doc-page"),
                  box = doc.getBoundingClientRect();
                return [...doc.querySelectorAll(".doc-toc-line")].map((el) => {
                  const rect = (x) => {
                    const r = x.getBoundingClientRect();
                    return [r.x - box.x, r.y - box.y, r.width, r.height];
                  };
                  return {
                    title: el.dataset.tocTitle,
                    page: el.querySelector(".doc-toc-page")?.innerText,
                    heading: rect(el.querySelector(".doc-toc-title")),
                    pg: rect(el.querySelector(".doc-toc-page")),
                    dots: el.querySelector(".doc-toc-dots").textContent[0],
                  };
                });
              });
              console.log(
                side,
                key,
                label,
                rec[label].map((x) => [x.title, x.page, ...x.pg.slice(0, 2)]),
                rec.alerts,
              );
              await p.screenshot({
                path: out + "/" + side + "-" + key + "-" + label + ".png",
              });
              persist();
            };

            const refs = async () => {
              const ribbon = p.locator(".ribbon-body");
              const add = ribbon.getByText("添加文字", { exact: true }).first();
              if (!(await add.isVisible()))
                await p
                  .getByText("引用", { exact: true })
                  .first()
                  .click({ timeout: 3000 });
              await add.waitFor({ state: "visible", timeout: 2500 });
              return ribbon;
            };
            if (key === "add") {
              await p
                .locator('.doc-page [data-idx="1"]')
                .first()
                .click({ timeout: 3000 });
              await (await refs())
                .getByText("目录", { exact: true })
                .first()
                .click();
              await capture("inserted");
            } else await capture("open");
            if (action != null) {
              const sel = key === "heading" ? "Beta" : "Text 0";
              const target = p
                .locator(".doc-page")
                .locator("p,h1,h2,h3")
                .filter({ hasText: sel })
                .first();
              await target.evaluate((e) =>
                e.scrollIntoView({ block: "center", behavior: "instant" }),
              );
              await p.waitForTimeout(100);
              await target.click({ timeout: 3000 });
              const rb = await refs();
              await rb
                .getByText("添加文字", { exact: true })
                .first()
                .click({ timeout: 3000 });
              const menu = rb.locator(".layout-menu:visible");
              rec.menu = await menu.locator("button").allInnerTexts();
              console.log(side, key, rec.menu);
              assert.equal(rec.menu.length, 4);
              await p.screenshot({
                path: out + "/" + side + "-" + key + "-menu.png",
              });
              const start = performance.now();
              await menu.locator("button").nth(action).click({ timeout: 3000 });
              await p.evaluate(
                () =>
                  new Promise((resolve) =>
                    requestAnimationFrame(() =>
                      requestAnimationFrame(() => resolve()),
                    ),
                  ),
              );
              rec.applyMs = performance.now() - start;
              assert.equal(await menu.count(), 0);
              rec.type = await p
                .locator(".doc-page")
                .locator("p,h1,h2,h3")
                .filter({ hasText: sel })
                .first()
                .evaluate((e) => [
                  e.tagName,
                  e.dataset.style,
                  e.innerText.trim(),
                ]);
              console.log("type", rec.type);
              await (await refs())
                .getByText("更新目录", { exact: true })
                .first()
                .click({ timeout: 3000 });
              await capture("updated");
            }
          },
          edit: local && save ? async () => {} : undefined,
        });
      }
    }
    const readSaved = (name) => fs.readFileSync(out + "/" + name + ".docx");
    await pair("add", input, 2, true);
    await pair("remove", readSaved("add"), 0, true);
    await pair("heading", readSaved("remove"), 0, true);
    await pair("reopen", readSaved("heading"));
    const through = [
      ["add", "inserted", titles],
      ["add", "updated", ["Alpha", "Text 0", "Beta", "Gamma", "Delta"]],
      ["remove", "open", ["Alpha", "Text 0", "Beta", "Gamma", "Delta"]],
      ["remove", "updated", titles],
      ["heading", "open", titles],
      ["heading", "updated", ["Alpha", "Gamma", "Delta"]],
      ["reopen", "open", ["Alpha", "Gamma", "Delta"]],
    ];
    let maxDelta = 0;
    for (const [key, stage, names] of through) {
      const { up, local } = report[key];
      for (const side of [up, local])
        assert.deepEqual(
          side[stage].map((x) => x.title),
          names,
          key + " " + stage,
        );
      assert.deepEqual(
        local[stage].map((r) => r.page),
        up[stage].map((r) => r.page),
      );
      local[stage].forEach((row, i) => {
        const other = up[stage][i];
        assert.equal(row.dots, other.dots);
        for (const k of ["heading", "pg"])
          row[k].forEach((v, j) => {
            const d = Math.abs(v - other[k][j]);
            maxDelta = Math.max(maxDelta, d);
            assert(
              d <= 1,
              key + " " + stage + " " + k + " " + i + " " + j + " " + d,
            );
          });
      });
    }
    for (const [key, tag] of [
      ["add", "h2"],
      ["remove", "p"],
      ["heading", "p"],
    ]) {
      const { up, local } = report[key];
      assert.equal(local.type[0].toLowerCase(), tag);
      assert.deepEqual(up.type, local.type);
      assert.deepEqual(up.menu, local.menu);
      const z = await JSZip.loadAsync(readSaved(key)),
        xml = await z.file("word/document.xml").async("string");
      const ps = xml
        .match(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g)
        .filter((x) => !x.includes("w:instrText") && !x.includes("TOC"));
      const text = ps.find((p) => p.includes(">Text 0<"));
      const beta = ps.find((p) => p.includes(">Beta<"));
      assert(
        text.includes(
          'w:pStyle w:val="' + (key === "add" ? "Heading2" : "Normal") + '"',
        ),
      );
      assert(
        beta.includes(
          'w:pStyle w:val="' +
            (key === "heading" ? "Normal" : "Heading2") +
            '"',
        ),
      );
      if (key === "heading") assert(!beta.includes("w:outlineLvl"));
      if (key !== "add") assert(!text.includes("w:outlineLvl"));
      for (const s of [...titles, "Text 0", "Text 1", "Text 2", "Text 3"])
        assert(
          ps.some((p) => p.includes(">" + s + "<")),
          key + " " + s,
        );
    }
    report.maxDelta = maxDelta;
    persist();
    console.log("PASS", maxDelta);
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
