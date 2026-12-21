// Offline, same 4-page input and renderer drivers as vviews. No editor internals.
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { createRequire } = require("node:module");
const { compileFunction } = require("node:vm");

function views() {
  const filename = require.resolve("../vviews/run.cjs");
  const source = fs.readFileSync(filename, "utf8").replaceAll(".tmp/vviews", ".tmp/xcount");
  const end = source.indexOf("async function main()");
  assert(end > 0);
  return compileFunction(source.slice(0, end) +
    "return { localFiles, render, out, build, sha, fixture };",
    ["require", "__dirname"], { filename })(createRequire(filename), path.dirname(filename));
}
const { localFiles, render, out, build, sha, fixture } = views();

async function main() {
  console.log(out);
  const { meta, files } = await build();
  const local = await localFiles(files["index.html"]);
  const bytes = await fixture();
  fs.writeFileSync(out + "/input.docx", bytes);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const result = { browser: browser.version(), rev: meta.rev, input: sha(bytes) };
  try {
    for (const side of ["up", "local"]) {
      const rec = result[side] = {};
      await render(browser, side === "local" ? local : files, side === "local", bytes,
        "count", { ready: ".doc-page p", height: 900, inspect: async (page, info) => {
          result[side + "ReadyMs"] = info.visibleMs;
          const sample = async (name, action) => {
            await page.evaluate(() => {
              const status = document.querySelector(".status-wordcount");
              const t = window.wordTimer = {};
              const start = e => {
                if (e instanceof KeyboardEvent && ["Control", "Shift"].includes(e.key)) return;
                t.start ??= performance.now();
              };
              document.addEventListener("keydown", start, true);
              document.addEventListener("click", start, true);
              const observer = new MutationObserver(() => {
                if (t.start) requestAnimationFrame(() => t.durationMs = performance.now() - t.start);
              });
              observer.observe(status, { subtree: true, childList: true, characterData: true });
              t.finish = () => {
                document.removeEventListener("keydown", start, true);
                document.removeEventListener("click", start, true);
                observer.disconnect();
              };
            });
            await action();
            await page.waitForTimeout(550);
            rec[name] = await page.evaluate(() => {
              window.wordTimer.finish();
              const el = document.querySelector(".status-wordcount");
              return {
                caption: el.innerText,
                text: getSelection().toString(),
                activeHit: [...document.querySelectorAll(".doc-page .search-hit-active")]
                  .map(e => e.innerText).join(""),
                focus: document.activeElement.className,
                truncated: el.scrollWidth > el.clientWidth + 1,
                durationMs: window.wordTimer.durationMs ?? null,
              };
            });
            console.log(side, name, rec[name].caption, rec[name].text.slice(0, 10), rec[name].durationMs);
            fs.writeFileSync(out + "/report.json", JSON.stringify(result, null, 2));
            await page.screenshot({ path: out + "/" + side + "-" + name + ".png" });
          };
          const pick = label => page.getByText(label, { exact: true }).first().click();
          const press = key => () => page.keyboard.press(key);
          await sample("initial", async () => {});
          await pick("视图");
          await pick("导航窗格");
          await page.locator(".nav-search-input").fill("结果 2-3");
          await sample("search", () => page.locator(".nav-result").first().click());
          await page.locator(".nav-pane-close").click();
          await page.locator(".doc-page p").filter({ hasText: "结果 2-3" }).first().click();
          await sample("collapse", press("Home"));
          await sample("one", press("Shift+ArrowRight"));
          await sample("two", press("Shift+ArrowRight"));
          await sample("line", press("Shift+End"));
          await sample("replace", () => page.keyboard.insertText("sample test"));
          await sample("undo", press("Control+z"));
          await sample("all", press("Control+a"));
          await sample("caret", press("ArrowLeft"));
        } });
    }
    for (const [name, ref] of Object.entries(result.up)) {
      const local = result.local[name];
      assert.equal(local.caption, ref.caption, name);
      // The reference keeps focus in the navigation pane and marks the active
      // hit with a decoration. The local editor selects it natively instead.
      if (name === "search") {
        for (const state of [ref, local]) assert.equal(state.text || state.activeHit, "结果 2-3");
      } else assert.equal(local.text, ref.text, name);
      assert.equal(local.truncated, false, name);
    }
    assert.equal(result.up.search.caption, "已选 3 / 716 个字");
    assert.equal(result.up.line.caption, "已选 19 / 716 个字");
    assert.equal(result.up.replace.caption, "699 个字");
    assert.equal(result.up.undo.caption, "已选 19 / 716 个字");
    assert.equal(result.up.one.caption, "已选 1 / 716 个字");
    assert.equal(result.up.two.caption, "已选 2 / 716 个字");
    assert.equal(result.up.all.caption, "已选 716 / 716 个字");
    assert.equal(result.up.caret.caption, "716 个字");
    console.log("verified", Object.keys(result.up).length);
  } finally {
    await browser.close();
  }
}
main().catch(e => {
  console.error(e);
  process.exitCode = 1;
});
