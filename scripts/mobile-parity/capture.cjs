const fs = require("node:fs"),
  path = require("node:path"),
  { chromium } = require("playwright-core"),
  { PNG } = require("../../node_modules/playwright-core/lib/utilsBundle.js");
const out = path.resolve(__dirname, "../../.tmp/parity"),
  photos = path.join(out, "pairs");
fs.mkdirSync(photos, { recursive: true });
function difference(a, b) {
  const left = PNG.sync.read(a),
    right = PNG.sync.read(b);
  if (left.width !== right.width || left.height !== right.height)
    throw Error("size mismatch");
  let count = 0;
  for (let i = 0; i < left.data.length; i += 4)
    if (left.data.readUInt32LE(i) !== right.data.readUInt32LE(i)) count++;
  return {
    width: left.width,
    height: left.height,
    pixels: count,
    total: left.width * left.height,
  };
}
async function main() {
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  try {
    const page = await browser.newPage({
      viewport: { width: 780, height: 2800 },
      deviceScaleFactor: 1,
    });
    await page.route("**/*", (route) => route.abort());
    page.on("pageerror", (e) => console.log(e.stack?.slice(0, 600)));
    page.on("console", (e) => {
      if (e.type() === "error") console.log(e.text().slice(0, 180));
    });
    await page.setContent(
      '<!doctype html><html lang="zh"><body style="margin:0"><div id="root"></div></body></html>',
    );
    await page.addScriptTag({ path: path.join(out, "test.js") });
    const trace = await page.evaluate(() => window.trace());
    console.log(
      "trace unequal",
      trace.map((t) => t.filter((f) => f[1] !== f[2]).length),
    );
    const entries = [];
    for (const w of [390, 320, 430])
      for (const dark of [false, true]) {
        await page.setViewportSize({ width: w, height: 2800 });
        await page.addStyleTag({
          content:
            "[data-pair]{display:grid!important;grid-template-columns:100%}section[data-side]{grid-area:1/1;width:100%!important} section[data-side]:not(.show){visibility:hidden}",
        });
        await page.evaluate((d) => {
          window.clicks = [0, 0];
          window.renderPairs(d);
        }, dark);
        await page
          .waitForFunction(
            () =>
              document.querySelectorAll('[aria-busy="false"]').length === 6 &&
              document.querySelectorAll("table").length === 4,
            null,
            { timeout: 4000 },
          )
          .catch(async (e) => {
            console.log((await page.locator("body").innerText()).slice(0, 260));
            throw e;
          });
        await page.evaluate(() => document.fonts.ready.then(() => true));
        const ids = await page
          .locator("[data-pair]")
          .evaluateAll((nodes) => nodes.map((e) => e.dataset.pair));
        for (const id of [...ids, "pressed", "release"]) {
          const name = w + (dark ? "d" : "l") + "-" + id,
            entry = { id, name, w, dark, metrics: [] },
            buffers = [];
          for (let side = 0; side <= 1; side++) {
            const node = page.locator(
              '[data-pair="' +
                (["pressed", "release"].includes(id) ? "send" : id) +
                '"] [data-side="' +
                side +
                '"]',
            );
            await node.evaluate((el) => {
              el.parentElement.querySelector(".show")?.classList.remove("show");
              el.classList.add("show");
            });
            const clickCount = () => page.evaluate((i) => window.clicks[i], side);
            const beforeClick = (id === "pressed" || id === "disabled") ? await clickCount() : null;
            if (id === "pressed") {
              const b = await node.boundingBox();
              await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
              await page.mouse.down();
              await page.waitForTimeout(100);
            }
            const read = await node.evaluate((el) => {
              const root = el.getBoundingClientRect(),
                list = el.querySelectorAll(
                  el.parentElement.dataset.pair === "prompt"
                    ? "div:has(>div[dir]),div[dir]"
                    : "p,h1,h2,h3,h4,h5,h6,ul,ol,li,pre,code,table,td,th,blockquote,[role=button],[role=button]>div,svg",
                );
              return {
                overflow: el.scrollWidth > el.clientWidth,
                boxes: [...list].map((e) => {
                  const c = getComputedStyle(e),
                    b = e.getBoundingClientRect();
                  return [
                    e.tagName,
                    b.x - root.x,
                    b.y - root.y,
                    b.width,
                    b.height,
                    c.fontSize,
                    c.lineHeight,
                    c.fontWeight,
                    c.color,
                    c.backgroundColor,
                    c.padding,
                    c.textAlign,
                    c.opacity,
                    c.transform,
                    c.borderRadius,
                    e.scrollWidth,
                    e.clientWidth,
                    c.fontFamily,
                  ];
                }),
              };
            });
            entry.metrics.push(read);
            buffers.push(
              await node.screenshot({
                path: path.join(photos, name + "-" + side + ".png"),
              }),
            );
            if (id === "pressed") {
              await page.mouse.up();
              read.centerClicks = (await clickCount()) - beforeClick;
              if (read.centerClicks !== 1) throw Error(name + ": center click missed or duplicated");
            }
            if (id === "wide" || id === "code") {
              const scroller =
                id === "code"
                  ? node.locator("pre")
                  : node.locator("table").locator("..");
              const max = await scroller.evaluate(
                (e) => e.scrollWidth - e.clientWidth,
              );
              if (max > 0) {
                const b = await scroller.boundingBox();
                await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
                await page.mouse.wheel(800, 0);
                await page.waitForFunction(
                  (e) => e.scrollLeft >= e.scrollWidth - e.clientWidth - 1,
                  await scroller.elementHandle(),
                  { timeout: 1500 },
                );
              }
              read.scroll = await scroller.evaluate((e) => [
                e.scrollLeft,
                e.scrollWidth - e.clientWidth,
                getComputedStyle(e).overflowX,
              ]);
              if (max > 0)
                await node.screenshot({
                  path: path.join(photos, name + "-end-" + side + ".png"),
                });
            }
            if (id === "release") {
              const b = await node.boundingBox();
              const before = await page.evaluate((i) => window.clicks[i], side);
              await page.mouse.click(
                b.x + b.width / 2 + 20,
                b.y + b.height / 2,
              );
              read.edgeClicks =
                (await page.evaluate((i) => window.clicks[i], side)) - before;
              const afterOuter = await clickCount();
              await page.mouse.click(b.x + b.width / 2 + 17, b.y + b.height / 2);
              read.innerClicks = (await clickCount()) - afterOuter;
              if (read.edgeClicks !== 0 || read.innerClicks !== 1)
                throw Error(name + ": hit area boundary mismatch");
            }
            if (id === "disabled") {
              const b = await node.boundingBox();
              await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
              read.centerClicks = (await clickCount()) - beforeClick;
              if (read.centerClicks !== 0) throw Error(name + ": disabled button fired");
            }
          }
          Object.assign(entry, difference(...buffers));
          if (entry.metrics.some((m) => m.overflow))
            throw Error("overflow " + name);
          entries.push(entry);
        }
        const clicks = await page.evaluate(() => window.clicks);
        if (clicks[0] !== 2 || clicks[1] !== 2)
          throw Error("click count " + clicks);
        console.log(
          w,
          dark,
          entries
            .slice(-11)
            .map((x) => x.id + "=" + x.pixels)
            .join(" "),
        );
        fs.writeFileSync(
          path.join(out, "results.json"),
          JSON.stringify({
            browser: browser.version(),
            entries,
            trace,
            clicks,
          }),
        );
      }
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
