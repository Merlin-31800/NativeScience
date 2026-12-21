// node tests/dw001-qa/swarm/vmath/spacing.cjs <input.docx from run.cjs>
// Use the full app renderer so the parsed document styles participate in layout.
const fs = require("node:fs");
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const JSZip = require("jszip");
const { build, sha } = require("../updesk/build.cjs");
const { localFiles, render, out } = require("../vtable/run.cjs");
const ready = ".doc-page .doc-protected-formula-display math";
async function inspect(page, report) {
  report.blocks = await page.evaluate(() => {
    const page = document.querySelector(".doc-page");
    const origin = page.getBoundingClientRect();
    const bounds = (e) => {
      const r = e.getBoundingClientRect();
      return { x: r.x - origin.x, y: r.y - origin.y, w: r.width, h: r.height };
    };
    return [...page.children]
      .filter((el) => el.matches("p,.doc-protected-formula-display"))
      .map((el) => {
        const css = getComputedStyle(el);
        return {
          ...bounds(el),
          font: css.fontFamily,
          lineHeight: css.lineHeight,
          marginAfter: css.marginBottom,
          display: el.matches(".doc-protected-formula-display"),
          math: [...el.querySelectorAll("math")].map((m) => ({
            ...bounds(m),
            text: m.textContent,
          })),
        };
      });
  });
}
async function main() {
  const bytes = fs.readFileSync(process.argv[2]);
  const { files, meta } = await build(),
    own = await localFiles(files["index.html"]);
  const report = { source: meta.rev, input: sha(bytes), cases: [] };
  console.log(out, report.input);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    for (const spacing of [120, 0, 240]) {
      const zip = await JSZip.loadAsync(bytes);
      const styles = await zip.file("word/styles.xml").async("string");
      assert.match(styles, /<w:spacing w:after="120"/);
      zip.file(
        "word/styles.xml",
        styles.replace('w:after="120"', 'w:after="' + spacing + '"'),
      );
      const input =
        spacing === 120
          ? bytes
          : await zip.generateAsync({ type: "nodebuffer" });
      const key = "math-" + spacing;
      const [up, local] = await Promise.all([
        render(browser, files, false, input, key, { ready, inspect }),
        render(browser, own, true, input, key, { ready, inspect }),
      ]);
      const delta = local.blocks.map((x, i) => x.y - up.blocks[i].y);
      console.log(key, delta);
      report.cases.push({ spacing, input: sha(input), up, local, delta });
    }
  } finally {
    fs.writeFileSync(out + "/math.json", JSON.stringify(report, null, 2));
    await browser.close();
  }
  for (const { spacing, up, local, delta } of report.cases) {
    for (const side of [up, local]) {
      assert.equal(side.blocks.length, 11);
      assert.equal(side.blocks.flatMap((x) => x.math).length, 9);
      const display = side.blocks.filter((x) => x.display);
      assert.equal(display.length, 3);
      for (const row of display)
        assert.equal(parseFloat(row.marginAfter), spacing / 15);
    }
    const start = local.blocks.findIndex((x) => x.display);
    for (let i = start; i < local.blocks.length; i++) {
      assert(
        Math.abs(delta[i] - delta[start]) < 1,
        "Equation spacing shifted the following text",
      );
    }
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
