// Check physical page position independently of either status-bar algorithm.
const fs = require("node:fs");
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const file = require.resolve("../vviews/run.cjs");
const src = fs
  .readFileSync(file, "utf8")
  .split("async function main()")[0]
  .replaceAll(".tmp/vviews", ".tmp/xpage");
const { fixture, render, localFiles, out, build, sha, measure } =
  require("node:vm").compileFunction(
    src + "\nreturn {fixture,render,localFiles,out,build,sha,measure}",
    ["require"],
    { filename: file },
  )(require("node:module").createRequire(file));

async function main() {
  console.log(out);
  const { meta, files } = await build(),
    local = await localFiles(files["index.html"]),
    bytes = await fixture();
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const report = {
    browser: browser.version(),
    rev: meta.rev,
    input: sha(bytes),
    mismatches: [],
  };
  try {
    for (const side of ["up", "local"]) {
      const rec = (report[side] = {});
      await render(
        browser,
        side === "local" ? local : files,
        side === "local",
        bytes,
        "page",
        {
          ready: ".doc-page p",
          height: 900,
          inspect: async (page, s) => {
            report[side + "ReadyMs"] = s.visibleMs;
            const snapshot = async (key, action, delay = 420) => {
              const target = {
                jump: 4,
                search: 2,
                thumb2: 3,
                thumb1: 2,
                thumb0: 1,
              }[key];
              // Time real navigation clicks to the first animation frame showing
              // the destination page number, excluding the screenshot delay.
              if (target)
                await page.evaluate((target) => {
                  const first = Number(
                    document
                      .querySelector(".status-left")
                      ?.innerText.match(/\d+/)?.[0],
                  );
                  if (first === target)
                    throw Error("Expected a page change from " + first);
                  window.pageClickMs = null;
                  document.addEventListener(
                    "click",
                    () => {
                      const start = performance.now();
                      const tick = () => {
                        const n = Number(
                          document
                            .querySelector(".status-left")
                            ?.innerText.match(/\d+/)?.[0],
                        );
                        if (n === target)
                          window.pageClickMs = performance.now() - start;
                        else if (performance.now() - start < 2000)
                          requestAnimationFrame(tick);
                      };
                      requestAnimationFrame(tick);
                    },
                    { capture: true, once: true },
                  );
                }, target);
              await action();
              await page.waitForTimeout(delay);
              const { rows, sc, paper, zoom, status, scroll } =
                await page.evaluate(measure);
              assert.equal(rows.length, 4);
              // All four chapters start with identical headings and margins. Infer
              // each paper's top from its heading offset on the first sheet.
              const tops = rows.map((r) => r[2] - rows[0][2] + paper[1]);
              const scale = parseInt(zoom) / 100;
              const center = sc[1] + sc[3] / 2;
              const expected =
                1 +
                tops.slice(1).filter((t) => t - 14 * scale <= center).length;
              const [current, total] = status
                .match(/\d+/g)
                .slice(0, 2)
                .map(Number);
              rec[key] = {
                tops,
                center,
                scroll,
                zoom,
                current,
                total,
                expected,
                clickToStatusMs: target
                  ? await page.evaluate(() => window.pageClickMs)
                  : undefined,
              };
              if (target) assert.equal(expected, target, key + " destination");
              if (current !== expected || total !== 4)
                report.mismatches.push({ side, key, current, total, expected });
              fs.writeFileSync(
                out + "/report.json",
                JSON.stringify(report, null, 2),
              );
              await page.screenshot({
                path: out + "/" + side + "-" + key + ".png",
              });
              console.log(side, key, zoom, current, total, expected);
            };
            const pick = (label) =>
              page.getByText(label, { exact: true }).first().click();
            const scrollTo = (f) =>
              page
                .locator(".editor-scroll")
                .evaluate((e, f) => (e.scrollTop = e.scrollHeight * f), f);
            await snapshot("open", () => scrollTo(0));
            await pick("视图");
            await pick("标尺");
            await snapshot("scroll", () => scrollTo(0.52));
            for (const i of [1, 2, 3]) {
              for (const delta of [-60, 60]) {
                const { rows, sc, zoom, paper } = await page.evaluate(measure);
                const offset =
                  rows[i][2] -
                  rows[0][2] +
                  paper[1] +
                  ((delta - 14) * parseInt(zoom)) / 100 -
                  sc[1] -
                  sc[3] / 2;
                await snapshot(
                  "turn" + i + "_" + delta,
                  () =>
                    page
                      .locator(".editor-scroll")
                      .evaluate((e, y) => e.scrollBy(0, y), offset),
                  175,
                );
              }
            }
            await scrollTo(0);
            await page.waitForTimeout(250);
            await pick("导航窗格");
            await snapshot("jump", () =>
              page.locator(".nav-row-text,.nav-item").last().click(),
            );
            await page.locator(".nav-search-input").fill("结果 2-3");
            await snapshot("search", () =>
              page.locator(".nav-result").first().click(),
            );
            await page.locator(".nav-search-input").fill("");
            await page.locator(".nav-tab").nth(1).click();
            await page.locator(".nav-thumb").nth(3).waitFor();
            for (const i of [2, 1, 0])
              await snapshot("thumb" + i, () =>
                page.locator(".nav-thumb").nth(i).click(),
              );
            await page.locator(".nav-pane-close").click();
            await snapshot("whole", () => pick("整页"));
            await snapshot("small", () =>
              page.setViewportSize({ width: 1250, height: 652 }),
            );
            await page.setViewportSize({ width: 1440, height: 900 });
            await page.waitForTimeout(350);
            await snapshot("width", () => pick("页宽"));
          },
        },
      );
    }
    console.table(report.mismatches);
    assert.deepEqual(Object.keys(report.up), Object.keys(report.local));
    for (const [key, check] of Object.entries(report.local)) {
      assert.equal(check.zoom, report.up[key].zoom, key);
      if (/^(jump|search|thumb)/.test(key)) {
        for (const state of [check, report.up[key]])
          assert(
            Number.isFinite(state.clickToStatusMs),
            key + " reached target",
          );
      }
      assert.equal(check.expected, report.up[key].expected, key + " position");
    }
    assert.deepEqual(
      report.mismatches.filter((x) => x.side === "local"),
      [],
    );
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
