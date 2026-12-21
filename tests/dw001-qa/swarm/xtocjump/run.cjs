// Exercise real Ctrl+click on cached Word TOC entries, duplicate headings and an internal return link.
const fs = require("node:fs"),
  assert = require("node:assert/strict");
const { chromium } = require("playwright");
const JSZip = require("jszip");
const file = require.resolve("../vviews/run.cjs");
const src = fs
  .readFileSync(file, "utf8")
  .split("async function main()")[0]
  .replaceAll(".tmp/vviews", ".tmp/xtocjump");
const { render, localFiles, out, build, sha } =
  require("node:vm").compileFunction(
    src + "\nreturn {render,localFiles,out,build,sha}",
    ["require"],
    { filename: file },
  )(require("node:module").createRequire(file));

const titles = ["绪论", "实验条件", "实验条件", "结论"];
const anchor = (i) => "_Toc" + (400 + i);
const run = (s) => "<w:r><w:t>" + s + "</w:t></w:r>";
const bookmark = (id, name, text) =>
  '<w:bookmarkStart w:id="' +
  id +
  '" w:name="' +
  name +
  '"/>' +
  run(text) +
  '<w:bookmarkEnd w:id="' +
  id +
  '"/>';
async function fixture(stale = false) {
  const zip = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/format.docx"),
  );
  const xml = await zip.file("word/document.xml").async("string");
  const style = await zip.file("word/styles.xml").async("string");
  const toc = titles
    .map(
      (title, i) =>
        '<w:p><w:pPr><w:pStyle w:val="TOC' +
        (i === 1 || i === 2 ? 2 : 1) +
        '"/><w:tabs><w:tab w:val="right" w:pos="8400" w:leader="dot"/></w:tabs></w:pPr>' +
        '<w:hyperlink w:anchor="' +
        anchor(i) +
        '">' +
        run(title) +
        "<w:r><w:tab/></w:r>" +
        '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> PAGEREF ' +
        anchor(i) +
        " \\h </w:instrText></w:r>" +
        '<w:r><w:fldChar w:fldCharType="separate"/></w:r>' +
        run(stale ? "99" : String(i + 2)) +
        '<w:r><w:fldChar w:fldCharType="end"/></w:r></w:hyperlink></w:p>',
    )
    .join("");
  const headings = titles
    .map(
      (title, i) =>
        '<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:pageBreakBefore/><w:outlineLvl w:val="0"/></w:pPr>' +
        bookmark(i + 1, anchor(i), title) +
        '</w:p><w:p><w:hyperlink w:anchor="Contents">' +
        run("返回目录 " + (i + 2)) +
        "</w:hyperlink></w:p>" +
        Array.from(
          { length: 6 },
          (_, k) =>
            "<w:p>" +
            run("正文 " + (i + 2) + "." + (k + 1) + " 试验结果") +
            "</w:p>",
        ).join(""),
    )
    .join("");
  const opts = { date: new Date("2001-01-01T00:00:00Z"), createFolders: false };
  zip.file(
    "word/document.xml",
    xml.replace(
      /<w:body>.*?<w:sectPr/s,
      "<w:body><w:p>" +
        bookmark(0, "Contents", "研究目录") +
        "</w:p>" +
        toc +
        headings +
        "<w:sectPr",
    ),
    opts,
  );
  zip.file(
    "word/styles.xml",
    style.replace(
      "</w:styles>",
      [1, 2]
        .map((i) =>
          style.includes('w:styleId="TOC' + i + '"')
            ? ""
            : '<w:style w:type="paragraph" w:styleId="TOC' +
              i +
              '"><w:name w:val="TOC ' +
              i +
              '"/><w:basedOn w:val="Normal"/><w:pPr><w:ind w:left="' +
              (i - 1) * 360 +
              '"/></w:pPr></w:style>',
        )
        .join("") + "</w:styles>",
    ),
    opts,
  );
  return zip.generateAsync({ type: "nodebuffer" });
}

function state() {
  const q = (s) => document.querySelector(s),
    all = (s) => [...document.querySelectorAll(s)];
  const sc = q(".editor-scroll"),
    box = sc.getBoundingClientRect();
  const y = (e) => e.getBoundingClientRect().top - box.top;
  const links = all('.doc-page a[href="#Contents"]');
  return {
    zoom: q(".zoom-value").textContent,
    status: q(".status-left").innerText,
    scroll: sc.scrollTop,
    height: box.height,
    toc: all(".doc-toc-line").map((e) => [
      e.dataset.tocAnchor,
      e.querySelector(".doc-toc-title").innerText,
      e.querySelector(".doc-toc-page").innerText,
      y(e),
    ]),
    links: links.map(y),
    headers: all(".doc-page h1").map(y),
    gaps: all(".doc-page > .page-gap").map(y),
  };
}
async function main() {
  const { meta, files } = await build(),
    local = await localFiles(files["index.html"]),
    bytes = await fixture();
  console.log(out);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const stale = await fixture(true);
  const report = {
    staleSha256: sha(stale),
    rev: meta.rev,
    sha256: sha(bytes),
    browser: browser.version(),
  };
  try {
    for (const side of ["up", "local"]) {
      const result = (report[side] = {});
      await render(
        browser,
        side === "local" ? local : files,
        side === "local",
        bytes,
        "cached",
        {
          ready: ".doc-page .doc-toc-line",
          height: 900,
          inspect: async (page, rec) => {
            result.ready = rec.visibleMs;
            const snap = async (key, idx = -1) => {
              const s = (result[key] = await page.evaluate(state));
              console.log(
                side,
                key,
                s.zoom,
                s.scroll,
                s.toc.map((t) => t[2]),
                s.headers[idx],
                s.status.split("\n")[0],
              );
              await page.screenshot({
                path: out + "/" + side + "-" + key + ".png",
              });
              assert.deepEqual(
                s.toc.map((t) => t.slice(0, 3)),
                titles.map((t, i) => [anchor(i), t, String(i + 2)]),
              );
              assert.equal(s.gaps.length, 4);
              assert.equal(s.headers.length, 4);
              const pitch = s.headers[1] - s.headers[0];
              for (const [i, y] of s.headers.entries()) {
                assert.equal(1 + s.gaps.filter((g) => g < y).length, i + 2);
                // The template has A4 sheets, 16838 twips tall, plus a fixed 28-pixel gap.
                assert(Math.abs(y - s.headers[0] - i * pitch) < 2);
                assert(
                  Math.abs(pitch / (parseInt(s.zoom) / 100) - 1150.5333) < 2,
                  "pitch " + pitch,
                );
              }
              if (idx >= 0) {
                assert.equal(
                  s.headers.filter((y) => y >= -1 && y < s.height).length,
                  1,
                );
                assert(s.headers[idx] >= -1 && s.headers[idx] < s.height);
                s.statusMatchesPaper = +s.status.match(/\d+/)[0] === idx + 2;
                if (side === "local") assert(s.statusMatchesPaper);
              } else assert(s.toc.every((t) => t[3] >= 0 && t[3] < s.height));
              return s;
            };
            const activate = async (key, locator, idx) => {
              const before = await page
                .locator(".editor-scroll")
                .evaluate((el) => el.scrollTop);
              await page.evaluate(() => {
                document.addEventListener(
                  "click",
                  () => {
                    const sc = document.querySelector(".editor-scroll");
                    const now = performance.now();
                    window.jumpDone = null;
                    sc.addEventListener(
                      "scrollend",
                      () => (window.jumpDone = performance.now() - now),
                      { once: true },
                    );
                  },
                  { capture: true, once: true },
                );
              });
              await locator.click({ modifiers: ["Control"] });
              await page.waitForFunction(() => window.jumpDone > 0);
              await page.waitForTimeout(170);
              const s = await snap(key, idx);
              s.jumpMs = await page.evaluate(() => window.jumpDone);
              assert(Math.abs(s.scroll - before) > 800);
            };
            const initial = await snap("initial");
            await page.locator(".doc-toc-title").nth(2).click();
            await page.waitForTimeout(250);
            assert.equal((await snap("plain")).scroll, initial.scroll);
            for (const [idx, part] of [
              [2, "title"],
              [1, "page"],
              [3, "dots"],
              [0, "title"],
            ]) {
              if (idx === 3) {
                const plus = page.locator(".zoom-btn").last();
                await plus.click();
                await plus.click();
                await page.waitForTimeout(400);
                await page.mouse.move(720, 450);
                await page.mouse.wheel(0, -1000);
                await page.waitForTimeout(200);
                assert.equal((await snap("zoom")).zoom, "120%");
              }
              await activate(
                "jump" + idx,
                page
                  .locator(".doc-toc-line")
                  .nth(idx)
                  .locator(".doc-toc-" + part),
                idx,
              );
              await activate(
                "back" + idx,
                page.locator('.doc-page a[href="#Contents"]').nth(idx),
                -1,
              );
            }
          },
        },
      );
      await render(
        browser,
        side === "local" ? local : files,
        side === "local",
        stale,
        "stale",
        {
          ready: ".doc-page .doc-toc-line",
          height: 900,
          inspect: async (page) => {
            const s = (result.stale = await page.evaluate(state));
            await page.screenshot({ path: out + "/" + side + "-stale.png" });
            const shown = s.toc.map((t) => t[2]);
            // Loading is not an update command. Keep the cached values until
            // explicit refresh, even though the live targets are on pages 2–5.
            assert.deepEqual(shown, titles.map(() => "99"));
            console.log(side, "stale", shown);
          },
        },
      );
      if (side === "local") {
        assert.equal(sha(fs.readFileSync(out + "/cached.docx")), report.sha256);
        assert.equal(
          sha(fs.readFileSync(out + "/stale.docx")),
          report.staleSha256,
        );
      }
    }
    report.landingDeltas = titles.map((_, i) =>
      Math.abs(
        report.up["jump" + i].headers[i] - report.local["jump" + i].headers[i],
      ),
    );
    assert(report.landingDeltas.every((n) => n <= 1));
    console.log("jump Y deltas", report.landingDeltas);
  } finally {
    fs.writeFileSync(out + "/report.json", JSON.stringify(report, null, 2));
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
