// Offline paired rendering, real ribbon actions and a local DocxStorage round-trip.
const assert = require("node:assert/strict"),
  fs = require("node:fs"),
  JSZip = require("jszip");
const { chromium } = require("playwright");
const { build, sha } = require("../updesk/build.cjs");
// Supply only the upstream native-menu callback through the fixture bridge.
const file = require.resolve("../vtable/run.cjs");
const { createRequire } = require("module");
const path = require("path");
const original = fs.readFileSync(file, "utf8");
assert(original.includes("onMenuCommand: idle,"));
const bridge = original.replace(
  "onMenuCommand: idle,",
  "onMenuCommand: local ? idle : (handler) => { window.testMenu=handler; return () => { if(window.testMenu===handler) delete window.testMenu } },",
);
const testModule = { exports: {} };
require("vm").compileFunction(
  bridge,
  ["module", "require", "__dirname", "__filename"],
  { filename: file },
)(testModule, createRequire(file), path.dirname(file), file);
const { localFiles, render, out } = testModule.exports;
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
            const press = async (text) => {
              await p
                .getByText("引用", { exact: true })
                .first()
                .click({ timeout: 3500 })
                .catch(async () => {
                  console.log(
                    (await p.locator(".ribbon").innerText()).slice(0, 250),
                  );
                  throw Error("tab");
                });
              const btn = p
                .locator(".ribbon-body button")
                .filter({ hasText: new RegExp("^" + text + "$") })
                .first();
              await btn.waitFor({ state: "visible", timeout: 2500 });
              const start = performance.now();
              await btn.click();
              await p.evaluate(
                () =>
                  new Promise((r) =>
                    requestAnimationFrame(() =>
                      requestAnimationFrame(() => r(1)),
                    ),
                  ),
              );
              rec[text] = performance.now() - start;
            };
            if (action === "settings") {
              await p.locator('.doc-page [data-idx="1"]').first().click();
              if (local)
                await p
                  .getByText("插入", { exact: true })
                  .first()
                  .click({ timeout: 3500 });
              for (const ok of [false, true]) {
                if (local)
                  await p
                    .locator(".ribbon-body button")
                    .filter({ hasText: /索引和目录/ })
                    .first()
                    .click({ timeout: 3500 });
                else
                  await p.evaluate(() =>
                    window.testMenu("insert-index-tables"),
                  );
                const dialog = p.locator(".index-tables-dialog");
                await dialog.waitFor({ timeout: 3500 });
                if (!local)
                  await dialog
                    .getByRole("tab", { name: "目录", exact: true })
                    .click();
                const levels = dialog.locator("[data-it=levels]");
                await levels.fill("1");
                await p.screenshot({
                  path: out + "/" + side + "-settings-dialog.png",
                });
                const start = performance.now();
                await dialog
                  .getByRole("button", {
                    name: ok ? "确定" : "取消",
                    exact: true,
                  })
                  .click();
                await dialog.waitFor({ state: "hidden" });
                await p.evaluate(
                  () =>
                    new Promise((r) =>
                      requestAnimationFrame(() =>
                        requestAnimationFrame(() => r(1)),
                      ),
                    ),
                );
                rec[ok ? "applyMs" : "cancelMs"] = performance.now() - start;
                await capture(ok ? "created" : "cancel");
                if (!ok) assert.equal(rec.cancel.length, 0);
              }
              return;
            }
            if (action === "insert") {
              await p
                .locator('.doc-page [data-idx="1"]')
                .first()
                .click({ timeout: 2500 });
              await press("目录");
              await capture("inserted");
            } else await capture("open");
            if (action) {
              const heading = p.locator(".doc-page h1").last();
              await heading.evaluate((e) =>
                e.scrollIntoView({ block: "center", behavior: "instant" }),
              );
              await p.waitForTimeout(300);
              const target = await heading.evaluate((e) => {
                const w = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
                while (w.nextNode())
                  if (w.currentNode.nodeValue.includes("Gamma")) {
                    const r = document.createRange();
                    r.selectNodeContents(w.currentNode);
                    const b = r.getBoundingClientRect();
                    return [b.x + 6, b.y + b.height / 2];
                  }
              });
              await p.mouse.click(...target);
              await p.waitForTimeout(180);
              console.log(
                await p.evaluate(() => [
                  getSelection().focusNode?.textContent?.slice(0, 50),
                  document.activeElement.className,
                ]),
              );
              await p.keyboard.press("End");
              await p.keyboard.type("2");
              if (
                await p
                  .locator(".ribbon-body button")
                  .filter({ hasText: /^更新目录$/ })
                  .count()
              ) {
                const t = performance.now();
                await p
                  .locator(".ribbon-body button")
                  .filter({ hasText: /^更新目录$/ })
                  .first()
                  .click();
                await p.evaluate(
                  () =>
                    new Promise((r) =>
                      requestAnimationFrame(() =>
                        requestAnimationFrame(() => r(1)),
                      ),
                    ),
                );
                rec["更新目录"] = performance.now() - t;
              } else await press("更新目录");
              await capture("updated");
            }
          },
          edit: local && save ? async () => {} : undefined,
        });
      }
    }
    await pair("settings", input, "settings", true);
    await pair("settings-reopen", fs.readFileSync(out + "/settings.docx"));
    await pair("main", input, "insert", true);
    const saved = fs.readFileSync(out + "/main.docx");
    await pair("reopen", saved);
    for (const mode of ["level", "locked"]) {
      const z = await JSZip.loadAsync(saved),
        path = "word/document.xml";
      const orig = await z.file(path).async("string");
      const xml =
        mode === "level"
          ? orig.replace("1-2", "1-1")
          : orig
              .replace('w:dirty="true"', 'w:fldLock="true"')
              .replace("<w:t>2</w:t>", "<w:t>42</w:t>");
      z.file(path, xml);
      const before = await z.generateAsync({ type: "nodebuffer" });
      fs.writeFileSync(out + "/" + mode + "-input.docx", before);
      await pair(mode, before, "update", true);
      const after = fs.readFileSync(out + "/" + mode + ".docx");
      await pair(mode + "-reopen", after);
    }
    const text = async (key) =>
      (await JSZip.loadAsync(fs.readFileSync(out + "/" + key + ".docx")))
        .file("word/document.xml")
        .async("string");
    const normal = await text("main"),
      level = await text("level"),
      locked = await text("locked");
    for (const xml of [normal, level, locked]) {
      assert.equal((xml.match(/<w:instrText\b[^>]*>\s*TOC/g) || []).length, 1);
      assert.match(xml, /\\h\s/);
    }
    assert.match(level, /\\o "1-1"/);
    assert.match(locked, /w:fldLock="true"/);
    assert.match(locked, />Gamma22</);
    const table = (s) =>
      s.slice(
        s.indexOf('<w:p><w:pPr><w:pStyle w:val="TOC1"'),
        s.indexOf('<w:fldChar w:fldCharType="end"'),
      );
    assert.equal(table(locked), table(await text("locked-input")));
    const full = [
      ["Alpha", "2"],
      ["Beta", "2"],
      ["Gamma2", "3"],
      ["Delta", "3"],
    ];
    const keep = [["Alpha", "42"], ...full.slice(1)],
      one = [
        ["Alpha", "2"],
        ["Gamma22", "3"],
      ];
    const check = (key, state, expected) => {
      const row = report[key],
        a = row.up[state],
        b = row.local[state];
      for (const items of [a, b])
        assert.deepEqual(
          items.map((r) => [r.title, r.page]),
          expected,
        );
      for (let i = 0; i < a.length; i++) assert.equal(a[i].dots, b[i].dots);
      const delta = Math.max(
        ...a.flatMap((r, i) =>
          ["pg", "heading"].flatMap((k) =>
            r[k].map((v, j) => Math.abs(v - b[i][k][j])),
          ),
        ),
      );
      row[state + "MaxDelta"] = delta;
      assert(delta <= 1, key + " " + state + " delta " + delta);
    };
    check(
      "main",
      "inserted",
      titles.map((t, i) => [t, full[i][1]]),
    );
    assert.match(await text("settings"), /\\o "1-1"/);
    const firstLevel = [
      ["Alpha", "2"],
      ["Gamma", "3"],
    ];
    check("settings", "created", firstLevel);
    check("settings-reopen", "open", firstLevel);
    check("main", "updated", full);
    check("reopen", "open", full);
    check("level", "open", full);
    check("level", "updated", one);
    check("level-reopen", "open", one);
    check("locked", "open", keep);
    check("locked", "updated", keep);
    check("locked-reopen", "open", keep);
    console.log("PASS 12 TOC states", out);
  } finally {
    persist();
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
