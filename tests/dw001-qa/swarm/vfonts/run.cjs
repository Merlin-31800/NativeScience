// Run after vmath/run.cjs and vreview/run.cjs:
// node tests/dw001-qa/swarm/vfonts/run.cjs <vmath/input.docx> <vreview/fixture.docx> [vthemes/source.docx]
// Evidence and input copies are in the new vtable/run-* directory logged below.
const fs = require("node:fs");
const assert = require("node:assert/strict");
const JSZip = require("jszip");
const { chromium } = require("playwright");
const { build, sha } = require("../updesk/build.cjs");
const { localFiles, render, out } = require("../vtable/run.cjs");

async function inspect(page, report) {
  report.rows = await page.evaluate(() => {
    const root = document.querySelector(".doc-page");
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const rows = [];
    const origin = root.getBoundingClientRect();
    while (walk.nextNode()) {
      const n = walk.currentNode,
        el = n.parentElement;
      if (!n.data.trim() || el.closest("math,del")) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      const rect = range.getBoundingClientRect(),
        para = el.closest("p");
      if (!rect.width || !para) continue;
      const css = getComputedStyle(el);
      rows.push({
        idx: para.dataset.idx,
        text: n.data,
        family: css.fontFamily,
        size: css.fontSize,
        weight: css.fontWeight,
        x: rect.x - origin.x,
        y: rect.y - origin.y,
        w: rect.width,
        h: rect.height,
        lineHeight: css.lineHeight,
        boxH: para.getBoundingClientRect().height,
        boxY: para.getBoundingClientRect().y - origin.y,
      });
    }
    return rows;
  });
}

async function main() {
  const { files, meta } = await build();
  const own = await localFiles(files["index.html"]);
  console.log(out, meta.rev);
  const math = fs.readFileSync(process.argv[2]);
  const review = fs.readFileSync(process.argv[3]);
  const samples = { math, review };
  for (const [key, ea] of [
    ["simsun", "SimSun"],
    ["yahei", "Microsoft YaHei"],
    ["song", "宋体"],
  ]) {
    const zip = await JSZip.loadAsync(math);
    const styles = await zip.file("word/styles.xml").async("string");
    zip.file(
      "word/styles.xml",
      styles.replace("<w:rFonts ", '<w:rFonts w:eastAsia="' + ea + '" '),
    );
    samples[key] = await zip.generateAsync({ type: "nodebuffer" });
  }
  if (process.argv[4]) {
    const source = fs.readFileSync(process.argv[4]);
    samples.exact29 = source;
    for (const pt of [18, 32]) {
      const zip = await JSZip.loadAsync(source);
      const xml = await zip.file("word/document.xml").async("string");
      const next = xml.replaceAll('w:line="580"', 'w:line="' + pt * 20 + '"');
      assert.notEqual(next, xml);
      zip.file("word/document.xml", next);
      samples["exact" + pt] = await zip.generateAsync({ type: "nodebuffer" });
    }
  }
  const result = {};
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    for (const [key, input] of Object.entries(samples)) {
      const opts = { ready: ".doc-page p", inspect };
      const [up, local] = await Promise.all([
        render(browser, files, false, input, key, opts),
        render(browser, own, true, input, key, opts),
      ]);
      // Different decorations can split a single string (e.g. the title).
      // Pair the unambiguous whole runs by paragraph and content, not index.
      const match = (row) =>
        up.rows.find((x) => x.idx === row.idx && x.text === row.text);
      const paired = local.rows.filter(match);
      const delta = paired.map((row) => {
        const expected = match(row);
        return [
          row.text,
          row.w - expected.w,
          row.boxH - expected.boxH,
          row.boxY - expected.boxY,
          row.y - expected.y,
        ];
      });
      result[key] = { hash: sha(input), up, local, delta };
      console.log(key, delta.slice(0, key === "review" ? 4 : 3), delta.at(-1));
    }
  } finally {
    fs.writeFileSync(out + "/fonts.json", JSON.stringify(result, null, 2));
    await browser.close();
  }
  for (const [k, c] of Object.entries(result)) {
    if (k.startsWith("exact")) {
      // The last paragraph ("End") has no exact rule and checks that
      // shifting the painted baseline does not move the following paragraph.
      const fixed = c.delta.slice(0, -1);
      assert.equal(fixed.length, 36);
      assert.equal(c.delta.at(-1)[0], "End");
      assert(Math.abs(c.delta.at(-1)[3]) < 0.5, k + " following paragraph");
      assert(
        fixed.every((row) => Math.abs(row[4]) < 0.1),
        k + " ink top",
      );
      assert(
        fixed.every((row) => Math.abs(row[3]) < 0.1),
        k + " paragraph top",
      );
      continue;
    }
    if (k === "review") {
      const prefix = c.delta.find((row) => row[0] === "中位响应时间：");
      assert(prefix);
      assert.equal(prefix[1], 0, "bold prefix before revision and note");
      continue;
    }
    assert(c.delta.length >= 12);
    const tail = c.delta.find((row) => row[0] === "下一行正文不应被公式遮住。");
    assert(tail);
    assert(
      c.delta.every((row) => Math.abs(row[1]) <= 0.02),
      k + " Chinese width",
    );
    // The SimSun aliases check font choice and width, not vertical layout.
    const family = c.local.rows.find((row) => row.text === tail[0]).family;
    assert(
      family.includes(
        {
          math: "SimSun",
          simsun: "SimSun",
          song: "宋体",
          yahei: "Microsoft YaHei",
        }[k],
      ),
      family,
    );
    if (k === "yahei") assert(Math.abs(tail[3]) < 0.5, "YaHei baseline drift");
    if (k === "math") {
      assert(
        c.delta.every((row) => Math.abs(row[2]) < 0.1),
        "implicit Chinese line boxes",
      );
      assert(Math.abs(tail[3]) < 0.5, "paragraph after display math");
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
