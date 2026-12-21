// Compare the same offline document in complete GenOffice and local Docs renderers.
// Test Ctrl+click only on internal links. No external URI is ever opened.
const fs = require("node:fs"),
  path = require("node:path"),
  assert = require("node:assert/strict");
const { chromium } = require("playwright"),
  JSZip = require("jszip");
const { build, sha } = require("../updesk/build.cjs");
const { render, localFiles, out } = require("../vtable/run.cjs");
const ds =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const rs = "http://schemas.openxmlformats.org/package/2006/relationships";
async function fixture() {
  const zip = new JSZip();
  const put = (f, s) =>
    zip.file(f, s, {
      date: new Date(Date.UTC(2002, 1, 1)),
      createFolders: false,
    });
  put(
    "[Content_Types].xml",
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  );
  put(
    "_rels/.rels",
    '<Relationships xmlns="' +
      rs +
      '"><Relationship Id="rId1" Type="' +
      ds +
      '/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  put(
    "word/_rels/document.xml.rels",
    '<Relationships xmlns="' +
      rs +
      '"><Relationship Id="web" Type="' +
      ds +
      '/hyperlink" Target="https://example.invalid/doc" TargetMode="External"/><Relationship Id="mail" Type="' +
      ds +
      '/hyperlink" Target="mailto:user@example.invalid" TargetMode="External"/></Relationships>',
  );
  const run = (text, styled) =>
    "<w:r><w:rPr>" +
    (styled ? '<w:rStyle w:val="Hyperlink"/>' : "") +
    '<w:rFonts w:ascii="Arial" w:eastAsia="宋体"/><w:sz w:val="24"/></w:rPr><w:t>' +
    text +
    "</w:t></w:r>";
  const para = (s) =>
    '<w:p><w:pPr><w:spacing w:line="420" w:lineRule="exact" w:after="0"/></w:pPr>' +
    s +
    "</w:p>";
  const link = (text, attrs, styled) =>
    "<w:hyperlink " + attrs + ">" + run(text, styled) + "</w:hyperlink>";
  const mark = (id, name) =>
    para(
      '<w:bookmarkStart w:id="' +
        id +
        '" w:name="' +
        name +
        '"/>' +
        run("Destination " + name) +
        '<w:bookmarkEnd w:id="' +
        id +
        '"/>',
    );
  const gap = (n) =>
    Array.from({ length: n }, (_, i) => para(run("Entry " + i))).join("");
  const body = [
    para(run("Reference block")),
    para(link("Named", 'w:anchor="SectionA" w:tooltip="定位正文"')),
    para(link("Hidden", 'w:anchor="_Ref111" ', true)),
    para(link("Missing", 'w:anchor="NotFound"')),
    para(
      link(
        "Remote",
        'r:id="web" w:anchor="part" w:tooltip="正文" w:history="1" w:tgtFrame="_blank" w:docLocation="outside"',
      ),
    ),
    para(link("Email", 'r:id="mail"')),
    para(link("Online", 'r:id="web"')),
    gap(33),
    mark(0, "SectionA"),
    gap(36),
    mark(1, "_Ref111"),
    para(link("Back", 'w:anchor="_top"')),
    gap(28),
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:left="1440" w:right="1440" w:top="1440" w:bottom="1440"/></w:sectPr>',
  ].join("");
  put(
    "word/document.xml",
    '<w:document xmlns:r="' +
      ds +
      '" xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      body +
      "</w:body></w:document>",
  );
  return zip.generateAsync({ type: "nodebuffer" });
}
async function measure(page, label, visibleMs) {
  const data = await page.evaluate(() => {
    const root = document.querySelector(".doc-page");
    const base = root.getBoundingClientRect();
    const a = [...root.querySelectorAll("a[href]")].map((el) => {
      const b = el.getBoundingClientRect(),
        s = getComputedStyle(el);
      return {
        text: el.textContent,
        href: el.getAttribute("href"),
        tip: el.title,
        color: s.color,
        decoration: s.textDecorationLine,
        x: b.x - base.x,
        y: b.y - base.y,
        width: b.width,
      };
    });
    return {
      a,
      bookmarks: [...root.querySelectorAll("[data-bookmarks]")].map(
        (el) => el.dataset.bookmarks,
      ),
    };
  });
  data.visibleMs = visibleMs;
  const top = () =>
    page
      .locator(".editor-scroll")
      .first()
      .evaluate((el) => el.scrollTop);
  const act = async (text, mod = true) => {
    const start = performance.now();
    await page
      .locator(".doc-page a")
      .filter({ hasText: text })
      .first()
      .click({ modifiers: mod ? ["Control"] : [] });
    if (mod && text !== "Missing") {
      const target =
        text === "Named"
          ? "Destination SectionA"
          : text === "Hidden"
            ? "Destination _Ref111"
            : "Reference block";
      await page.waitForFunction((expected) => {
        const el = [...document.querySelectorAll(".doc-page p")].find((p) =>
          p.textContent.includes(expected),
        );
        return (
          el &&
          Math.abs(
            el.getBoundingClientRect().top -
              el.closest(".editor-scroll").getBoundingClientRect().top,
          ) < 15
        );
      }, target);
    }
    await page.waitForTimeout(100);
    return { scroll: await top(), msIncludingWait: performance.now() - start };
  };
  for (const [key, text, mod] of [
    ["plain", "Named", false],
    ["missing", "Missing", true],
    ["named", "Named", true],
    ["hidden", "Hidden", true],
    ["top", "Back", true],
  ]) {
    const row = (data[key] = await act(text, mod));
    const target =
      key === "named"
        ? "Destination SectionA"
        : key === "hidden"
          ? "Destination _Ref111"
          : "Reference block";
    row.target = await page
      .locator(".doc-page p")
      .filter({ hasText: target })
      .first()
      .evaluate(
        (el) =>
          el.getBoundingClientRect().top -
          el.closest(".editor-scroll").getBoundingClientRect().top,
      );
    if (key === "named" || key === "hidden")
      await page.screenshot({
        path: path.join(out, label + "-" + key + ".png"),
      });
  }
  return data;
}
async function main() {
  console.log(out);
  const { meta, files } = await build();
  const local = await localFiles(files["index.html"]);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const initial = await fixture(),
    result = {
      rev: meta.rev,
      version: browser.version(),
      local: sha(local["main.js"]),
      up: sha(files["main.js"]),
      cases: {},
    };
  fs.writeFileSync(path.join(out, "initial.docx"), initial);
  try {
    for (const mode of ["links", "reopen"]) {
      const bytes =
        mode === "links"
          ? initial
          : fs.readFileSync(path.join(out, "links.docx"));
      const rec = (result.cases[mode] = { hash: sha(bytes) });
      for (const [key, bundle] of [
        ["up", files],
        ["local", local],
      ]) {
        await render(browser, bundle, key === "local", bytes, mode, {
          ready: ".doc-page a.doc-link",
          height: 900,
          inspect: async (page, report) => {
            rec[key] = await measure(page, key + "-" + mode, report.visibleMs);
            fs.writeFileSync(
              path.join(out, "links.json"),
              JSON.stringify(result, null, 2),
            );
            console.log(
              key,
              rec[key].a.map((a) => a.href),
              ["plain", "missing", "named", "hidden", "top"].map((k) => [
                rec[key][k].scroll,
                rec[key][k].target,
              ]),
            );
          },
          edit:
            key === "local" && mode === "links"
              ? async (page) => {
                  for (const name of ["Named", "Remote"]) {
                    await page
                      .locator(".doc-page a")
                      .filter({ hasText: name })
                      .first()
                      .click();
                    await page.keyboard.press("Home");
                    await page.keyboard.insertText("edited ");
                  }
                }
              : undefined,
        });
      }
    }
    const saved = await JSZip.loadAsync(
      fs.readFileSync(path.join(out, "links.docx")),
    );
    const xml = await saved.file("word/document.xml").async("string");
    assert.equal(xml.match(/edited /g)?.length, 2);
    assert.equal(xml.match(/<w:hyperlink\b/g)?.length, 7);
    const remote = xml.match(/<w:hyperlink [^>]*r:id="web"[^>]*>/g);
    assert.equal(remote.length, 2);
    assert(
      remote[0].includes('w:anchor="part"') &&
        remote[0].includes('w:tgtFrame="_blank"') &&
        remote[0].includes('w:docLocation="outside"') &&
        remote[0].includes('w:history="1"'),
    );
    for (const rec of Object.values(result.cases)) {
      const attrs = (a) =>
        a.map(({ text, href, tip, color, decoration }) => ({
          text,
          href,
          tip,
          color,
          decoration,
        }));
      assert.deepEqual(attrs(rec.up.a), attrs(rec.local.a));
      assert.deepEqual(attrs(rec.up.a), attrs(result.cases.links.up.a));
      assert.equal(rec.up.a.length, 7);
      for (let i = 0; i < rec.up.a.length; i++) {
        const a = rec.up.a[i],
          b = rec.local.a[i];
        assert(Math.abs(a.x - b.x) < 1 && Math.abs(a.width - b.width) < 1);
        assert(Math.abs(a.y - rec.up.a[0].y - (b.y - rec.local.a[0].y)) < 1);
      }
      assert.equal(rec.up.a[3].href, "https://example.invalid/doc#part");
      for (const side of [rec.up, rec.local]) {
        assert.deepEqual(side.bookmarks, ["SectionA"]);
        assert.equal(side.plain.scroll, side.missing.scroll);
        assert(side.plain.scroll < 120);
        for (const k of ["named", "hidden", "top"])
          assert(Math.abs(side[k].target) < 16);
      }
    }
    console.log("PASS");
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
