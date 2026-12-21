// GenOffice 0688a850 vs Native Science, candidate 8, CMD-034 and KEY-181.
// Playwright on Windows. MacIntel only emulates the renderer's keyboard map.
const fs = require("node:fs");
const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const file = require.resolve("../vviews/run.cjs");
const src = fs
  .readFileSync(file, "utf8")
  .split("async function main()")[0]
  .replaceAll(".tmp/vviews", ".tmp/xdense");
const { fixture, render, localFiles, out, build, sha } =
  require("node:vm").compileFunction(
    src + "\nreturn {fixture,render,localFiles,out,build,sha}",
    ["require"],
    { filename: file },
  )(require("node:module").createRequire(file));

function measure() {
  const el = (s) => document.querySelector(s);
  const rect = (e) => {
    if (!e) return null;
    const { x, y, width, height } = e.getBoundingClientRect();
    return [x, y, width, height];
  };
  const ribbon = el(".ribbon"),
    paper = el(".doc-page");
  return {
    density: ribbon.classList.contains("ribbon-compact")
      ? "compact"
      : ribbon.classList.contains("ribbon-collapsed")
        ? "collapsed"
        : "full",
    pref: localStorage.getItem("aidocs.ribbonCollapsed"),
    active: el(".ribbon-tab.active")?.textContent ?? null,
    tip: el(".ribbon-tab.active")?.dataset.tip,
    focus: !!el(".app.focus-mode"),
    ribbon: rect(ribbon),
    body: rect(el(".ribbon-body")),
    title: rect(el(".rb-big > span:not(.rb-big-icon)")),
    nav: rect(el(".nav-pane")),
    dock: rect(el(".ai-dock")),
    paper: rect(paper),
    editable: paper.isContentEditable,
    text: [...paper.querySelectorAll("p,h1,h2")]
      .map((e) => {
        const copy = e.cloneNode(true);
        copy
          .querySelectorAll(".doc-heading-fold-toggle")
          .forEach((n) => n.remove());
        return copy.textContent;
      })
      .join("|"),
    edits: [...paper.querySelectorAll("p")].filter((e) =>
      e.textContent.includes("FocusEdit"),
    ).length,
    rawText: paper.innerText,
    clipped: [
      ...ribbon.querySelectorAll(".ribbon-body button,.ribbon-body input"),
    ]
      .filter((e) => {
        const b = e.getBoundingClientRect(),
          r = el(".ribbon-body").getBoundingClientRect();
        return b.height > 1 && (b.top < r.top - 1 || b.bottom > r.bottom + 1);
      })
      .map((e) => [e.className, e.getAttribute("data-tip"), rect(e)]),
    ms: window.actionMs,
  };
}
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
  };
  const save = () =>
    fs.writeFileSync(out + "/report.json", JSON.stringify(report, null, 2));
  function getState(page, rec, os, side) {
    return async (key, action, evt = "keydown") => {
      if (action) {
        await page.evaluate((evt) => {
          window.actionMs = null;
          const listen = (e) => {
            if (["Control", "Shift", "Alt", "Meta"].includes(e.key)) return;
            document.removeEventListener(evt, listen, true);
            const start = performance.now();
            requestAnimationFrame(() =>
              requestAnimationFrame(
                () => (window.actionMs = performance.now() - start),
              ),
            );
          };
          document.addEventListener(evt, listen, true);
        }, evt);
        await action();
      }
      await page.waitForTimeout(140);
      const x = (rec[key] = await page.evaluate(measure));
      if (!action) delete x.ms;
      x.text = sha(Buffer.from(x.text));
      x.rawText = sha(Buffer.from(x.rawText));
      console.log(os, side, key, x.density, x.focus, x.body[3], x.active, x.ms);
      save();
      if (os === "win" || key === "macFocus")
        await page.screenshot({ path: out + "/" + side + "-" + key + ".png" });
    };
  }
  try {
    for (const os of ["win", "macMap"]) {
      report[os] = {};
      const instance = {
        newPage: async (opts) => {
          const p = await browser.newPage({
            ...opts,
            storageState: instance.state,
          });
          if (os === "macMap")
            await p.addInitScript(() => {
              Object.defineProperty(navigator, "platform", {
                get: () => "MacIntel",
              });
            });
          return p;
        },
      };
      for (const side of ["up", "local"]) {
        const rec = (report[os][side] = {});
        instance.state = undefined;
        await render(
          instance,
          side === "local" ? local : files,
          side === "local",
          bytes,
          os,
          {
            ready: ".doc-page p",
            height: 900,
            inspect: async (page, s) => {
              rec.openMs = s.visibleMs;
              const state = getState(page, rec, os, side);
              const compact = page.keyboard.press.bind(
                page.keyboard,
                os === "win" ? "Control+Alt+k" : "Meta+Alt+k",
              );
              await state("initial");
              await page.locator(".doc-page p").first().click();
              await state("compact", compact);
              instance.state = await page.context().storageState();
            },
          },
        );
        await render(
          instance,
          side === "local" ? local : files,
          side === "local",
          bytes,
          os + "Reopen",
          {
            ready: ".doc-page p",
            height: 900,
            inspect: async (page, s) => {
              const state = getState(page, rec, os, side);
              const press = (key) => () => page.keyboard.press(key);
              const hit = (label) => () =>
                page.getByText(label, { exact: true }).first().click();
              const compact = press(
                os === "win" ? "Control+Alt+k" : "Meta+Alt+k",
              );
              const collapse = press(
                os === "win" ? "Control+F1" : "Meta+Alt+r",
              );

              await state("reloaded");
              if (os === "win") {
                for (const [id, name] of Object.entries({
                  insert: "插入",
                  draw: "绘图",
                  design: "设计",
                  layout: "布局",
                  references: "引用",
                  review: "审阅",
                  view: "视图",
                  home: "开始",
                })) {
                  await state("compact-" + id, hit(name), "click");
                }
              }
              await state("collapsed", collapse);
              await state("expanded", collapse);
              await state("compactAgain", compact);
              await state("full", compact);
              await state("view", hit("视图"), "click");
              await state("collapseTab", hit("视图"), "click");
              await state("expandTab", hit("视图"), "click");
              if (os === "win") {
                await hit("导航窗格")();
                await state("navigation");
                if (await page.getByText("专注", { exact: true }).count()) {
                  await state("focus", hit("专注"), "click");
                  await page.locator(".doc-page p").first().click();
                  await page.keyboard.press("Home");
                  await page.keyboard.insertText("FocusEdit");
                  await state("edited");
                  await state("exit", press("Escape"));
                } else console.log(side, "missing focus");
              } else {
                await page.locator(".doc-page p").first().click();
                await state("macFocus", press("Control+Meta+Shift+f"));
                await state("macExit", press("Escape"));
              }
            },
          },
        );
      }
    }
  } finally {
    save();
    await browser.close();
  }
  for (const os of ["win", "macMap"]) {
    const { up, local } = report[os];
    for (const key of Object.keys(up)) {
      if (key === "openMs") continue;
      const a = up[key],
        b = local[key];
      assert(b, key);
      for (const field of [
        "density",
        "focus",
        "pref",
        "active",
        "tip",
        "editable",
        "text",
      ])
        assert.deepEqual(b[field], a[field], key + " " + field);
      assert.deepEqual(b.body, a.body, key + " band");
      assert.deepEqual(b.ribbon, a.ribbon, key + " ribbon");
      if (a.density === "compact") {
        assert.equal(a.clipped.length, 0, key + " upstream clipping");
        assert.equal(b.clipped.length, 0, key + " local clipping");
      }
      assert.deepEqual(
        b.paper.slice(0, 3),
        a.paper.slice(0, 3),
        key + " paper origin and width",
      );
      assert.deepEqual(b.nav, a.nav, key + " navigation");
      assert.deepEqual(b.dock, a.dock, key + " AI dock");
    }
    for (const x of [up, local]) {
      assert.equal(x.compact.density, "compact");
      assert.equal(x.reloaded.density, "compact");
      assert.equal(x.compact.title[2], 1);
      assert(x.compact.body[3] > 0 && x.compact.body[3] < x.initial.body[3]);
      assert.equal(x.collapsed.body[3], 0);
      assert.equal(x.expanded.density, "full");
      assert.equal(x.collapseTab.body[3], 0);
      assert.equal(x.expandTab.density, "full");
      const focus = x.focus ?? x.macFocus,
        exit = x.exit ?? x.macExit;
      assert(focus.focus && focus.editable && focus.ribbon[3] === 0);
      assert(!exit.focus && exit.ribbon[3] > 0);
      if (os === "win") {
        assert(
          x.navigation.nav[2] > 0 && x.focus.nav[2] === 0 && x.exit.nav[2] > 0,
        );
        assert.notEqual(x.focus.text, x.edited.text);
        assert.equal(x.edited.edits, 1);
        assert.equal(x.exit.text, x.edited.text);
      }
    }
  }
  console.log("Passed");
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
