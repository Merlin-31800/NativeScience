// Paired real document UIs with an offline upstream native menu event.
// No application or upstream source is patched.
const fs = require("node:fs"),
  path = require("node:path");
const assert = require("node:assert/strict");
const JSZip = require("jszip");
const { chromium } = require("playwright");
const { build, sha } = require("../updesk/build.cjs");
const bridge = require.resolve("../vtable/run.cjs");
const adapter = fs
  .readFileSync(bridge, "utf8")
  .replace(
    "onMenuCommand: idle,",
    "onMenuCommand: fn => { window.toaMenu = fn; return idle(); },",
  );
const api = { exports: {} };
require("node:vm").compileFunction(adapter, [
  "require",
  "module",
  "__dirname",
  "__filename",
])(
  require("node:module").createRequire(bridge),
  api,
  path.dirname(bridge),
  bridge,
);
const { render, localFiles, out } = api.exports;
const file = "word/document.xml";
const data = {};
const write = () =>
  fs.writeFileSync(out + "/authorities.json", JSON.stringify(data, null, 2));
async function xml(bytes) {
  return (await JSZip.loadAsync(bytes)).file(file).async("string");
}
async function make(bytes, fn) {
  const zip = await JSZip.loadAsync(bytes);
  zip.file(file, fn(await xml(bytes)), {
    date: new Date("2020-04-01Z"),
    createFolders: false,
  });
  return zip.generateAsync({ type: "nodebuffer" });
}
async function fixture() {
  const base = fs.readFileSync("tests/dw001-qa/layout/inputs/format.docx");
  function ta(code) {
    return (
      '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> TA ' +
      code +
      ' </w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>'
    );
  }
  const body = [
    "<w:p><w:r><w:t>Authority list</w:t></w:r></w:p>",
    "<w:p/>",
    "<w:p><w:r><w:t>First reference</w:t></w:r>" +
      ta('\\l "Smith decision" \\c 1') +
      "</w:p>",
    "<w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:r><w:t>Second reference</w:t></w:r>" +
      ta('\\l "Act 42" \\s "Act" \\c 2') +
      "</w:p>",
    "<w:p><w:r><w:t>Repeated</w:t></w:r>" + ta('\\s "Act"') + "</w:p>",
    "<w:p><w:r><w:t>End of references</w:t></w:r></w:p>",
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:left="1440" w:right="1440" w:top="1440" w:bottom="1440"/></w:sectPr>',
  ];
  return make(
    base,
    () =>
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      body.join("") +
      "</w:body></w:document>",
  );
}
async function rows(p) {
  return p.evaluate(() => {
    const root = document.querySelector(".doc-page").getBoundingClientRect();
    return [...document.querySelectorAll(".doc-page .doc-toc-line")].map(
      (el) => {
        const b = el.getBoundingClientRect(),
          title = el.querySelector(".doc-toc-title"),
          page = el.querySelector(".doc-toc-page");
        return {
          title: title?.textContent,
          page: page?.textContent || "",
          box: [b.x - root.x, b.y - root.y, b.width, b.height],
        };
      },
    );
  });
}
async function main() {
  console.log(out);
  const { files, meta } = await build(),
    own = await localFiles(files["index.html"]);
  data.rev = meta.rev;
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const first = await fixture();
    fs.writeFileSync(out + "/input.docx", first);
    async function pair(key, b, action) {
      data[key] = { hash: sha(b) };
      for (const local of [false, true]) {
        const side = local ? "local" : "up",
          name = side + "-" + key;
        const r = (data[key][side] = {});
        await render(browser, local ? own : files, local, b, key, {
          ready: ".doc-page p",
          height: 980,
          [local && ["insert", "update"].includes(action) ? "edit" : "inspect"]:
            async (p, report) => {
              r.visibleMs = report.visibleMs;
              r.before = await rows(p);
              r.alerts = [];
              p.on("dialog", async (d) => {
                r.alerts.push(d.message());
                await d.accept();
              });
              if (action) {
                await p.locator(".doc-page > p").first().click();
                await p.keyboard.press("Home");
                await p.keyboard.press("ArrowDown");
                await p.getByText("引用", { exact: true }).first().click();
                const group = p
                  .locator(".ribbon-group")
                  .filter({ hasText: "插入引文目录" })
                  .first();
                if (action === "insert") {
                  if (local)
                    await group
                      .getByText("插入引文目录", { exact: true })
                      .click();
                  else {
                    await p.evaluate(() =>
                      window.toaMenu("insert-index-tables"),
                    );
                    await p.getByRole("tab", { name: "引文目录" }).click();
                  }
                  await p.locator("[data-it=category]").selectOption("2");
                  r.started = performance.now();
                  await p
                    .locator(".index-tables-dialog button.primary")
                    .click();
                } else {
                  r.started = performance.now();
                  await group.getByText("更新目录", { exact: true }).click();
                }
                await p.evaluate(
                  () =>
                    new Promise((r) =>
                      requestAnimationFrame(() =>
                        requestAnimationFrame(() => r()),
                      ),
                    ),
                );
                r.twoFrames = performance.now() - r.started;
                delete r.started;
                await p.waitForTimeout(420);
              }
              r.rows = await rows(p);
              console.log(name, r.rows, r.alerts);
              await p.screenshot({ path: out + "/" + name + "-result.png" });
              write();
            },
        });
      }
      const { up, local } = data[key];
      for (const s of [up, local]) {
        assert.equal(s.rows.length, 2);
        assert.equal(s.rows[0].title, "法规");
        assert.equal(s.rows[1].title, "Act 42");
        assert.equal(s.rows[1].page, key.startsWith("update") ? "1" : "2");
      }
      const diffs = up.rows.flatMap((row, i) =>
        row.box.map((v, j) => Math.abs(v - local.rows[i].box[j])),
      );
      data[key].maxDelta = Math.max(...diffs);
      assert(data[key].maxDelta <= 1, key + " TOA row geometry");
      if (action === "locked") {
        for (const s of [up, local]) assert.deepEqual(s.before, s.rows);
        assert(local.alerts.some((t) => t.includes("锁定")));
      }
      write();
    }
    await pair("insert", first, "insert");
    const inserted = fs.readFileSync(out + "/insert.docx");
    await pair("reopen", inserted);
    const moved = await make(inserted, (x) =>
      x.replace("<w:pageBreakBefore/>", ""),
    );
    await pair("update", moved, "update");
    const updated = fs.readFileSync(out + "/update.docx");
    await pair("updated", updated);
    const locked = await make(moved, (x) =>
      x.replace(
        /<w:fldChar w:fldCharType="begin"\/>(?=<\/w:r><w:r><w:instrText[^>]*> TOA )/,
        '<w:fldChar w:fldCharType="begin" w:fldLock="true"/>',
      ),
    );
    assert((await xml(locked)).includes('fldLock="true"'));
    await pair("locked", locked, "locked");
    assert.deepEqual(fs.readFileSync(out + "/locked.docx"), locked);
    for (const f of [inserted, updated]) {
      const raw = await xml(f);
      assert.equal(raw.match(/> TOA /g)?.length, 1);
      assert.equal(raw.match(/> TA /g)?.length, 3);
      assert(raw.includes("Smith decision"));
    }
    console.log("verified", out);
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
