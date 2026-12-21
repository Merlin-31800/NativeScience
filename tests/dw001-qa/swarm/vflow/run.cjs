// Exercise the two real Docs renderers with one generated ZIP and an offline file bridge.
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");
const { createCanvas, loadImage } = require("@napi-rs/canvas");
const esbuild = require("esbuild");
const JSZip = require("jszip");
// Keep the verified upstream build's object cache in this suite's output tree.
const source = fs.readFileSync(require.resolve("../updesk/build.cjs"), "utf8");
const { build, sha } = require("node:vm").compileFunction(
  source.replaceAll(".tmp/updesk/", ".tmp/vflow/") + "\nreturn module.exports",
  ["module", "require"],
)({}, require);
fs.mkdirSync(".tmp/vflow", { recursive: true });
const root = fs.mkdtempSync(path.resolve(".tmp/vflow/run-"));
console.log(root);
const put = (name, data) => fs.writeFileSync(path.join(root, name), data);
const json = (name, data) => put(name, JSON.stringify(data, null, 2));
const alias = {
  "@shared": path.resolve("src/shared"),
  "@main": path.resolve("src/main"),
  "@renderer": path.resolve("src/renderer/src"),
};
for (const id of fs.readdirSync("src/packages"))
  alias["@genoffice/" + id] = path.resolve("src/packages", id);
async function localBuild() {
  const src = path.resolve("src/renderer/src/components/word");
  const out = await esbuild.build({
    alias,
    external: ["pinyin-pro", "path", "fs/promises"],
    entryPoints: { main: path.join(src, "main.tsx") },
    platform: "browser",
    format: "esm",
    jsx: "automatic",
    define: {
      "process.env.NODE_ENV": '"production"',
      "import.meta.env.DEV": "false",
      "import.meta.env.PROD": "true",
    },
    bundle: true,
    metafile: true,
    write: false,
    outdir: root,
    assetNames: "media/[hash]-[name]",
    loader: Object.fromEntries(
      ["png", "webp", "svg", "ttf", "woff", "woff2", "otf", "jpg"].map((k) => [
        "." + k,
        "file",
      ]),
    ),
    nodePaths: [path.resolve(".tmp/dw001-paired/node_modules")],
    logLevel: "silent",
    plugins: [
      {
        name: "worker-url",
        setup(b) {
          b.onResolve({ filter: /\?url$/ }, (a) => ({
            path: require.resolve(a.path.slice(0, -4)),
            namespace: "url",
          }));
          b.onLoad({ filter: /.*/, namespace: "url" }, (a) => ({
            contents: fs.readFileSync(a.path),
            loader: "file",
          }));
        },
      },
    ],
  });
  const files = Object.fromEntries(
    out.outputFiles.map((f) => [
      path.relative(root, f.path).replaceAll("\\", "/"),
      f.contents,
    ]),
  );
  files["index.html"] = Buffer.from(
    '<!doctype html><html><head><meta charset="UTF-8"><link rel="stylesheet" href="./main.css"></head><body><div id="root"></div><script type="module" src="./main.tsx"></script></body></html>',
  );
  return {
    files,
    meta: {
      inputs: Object.keys(out.metafile.inputs),
      outputs: Object.fromEntries(
        Object.entries(files).map(([f, b]) => [f, sha(b)]),
      ),
    },
  };
}
async function brokerFor(file) {
  const outfile = path.join(root, "lease.mjs");
  await esbuild.build({
    outfile,
    alias,
    platform: "node",
    bundle: true,
    packages: "external",
    format: "esm",
    entryPoints: ["src/main/docx/storage.ts"],
  });
  const { DocxStorage } = await import(pathToFileURL(outfile).href);
  const broker = new DocxStorage({
    library: root,
    recovery: root,
    scope: () => ({ workspaceId: "current", root }),
    owns: (wc) => wc === 1,
    pick: async () => null,
    saved: (f) => assert.equal(path.resolve(f), path.resolve(file)),
  });
  const live = await broker.open(1, {
    workspaceId: "current",
    sessionId: null,
    path: file,
    requestId: randomUUID(),
    mode: "path",
  });
  assert(live.ok, JSON.stringify(live));
  return {
    broker,
    live: {
      ...live,
      hash: live.ref.diskHash,
      data: Array.from(new Uint8Array(live.data)),
    },
  };
}
async function fixture() {
  const zip = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/format.docx"),
  );
  const w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const contents = [];
  // 26 full-width characters fit each 416 px line. Pages have room for
  // 20 lines at this exact height. No explicit page breaks are present.
  const phrase = "通过观察多组样本分析材料结构变化记录温湿度与光照条件";
  function para(n, tags = "", label = "") {
    const text = label || phrase.repeat(n).slice(0, 26 * n - 4);
    contents.push(text);
    return (
      "<w:p><w:pPr>" +
      tags +
      '<w:spacing w:before="0" w:after="0" w:line="360" w:lineRule="exact"/><w:ind w:firstLine="0" w:left="0"/><w:jc w:val="left"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Arial" w:eastAsia="宋体"/><w:sz w:val="24"/></w:rPr><w:t>' +
      text +
      "</w:t></w:r></w:p>"
    );
  }
  const section =
    '<w:sectPr><w:pgSz w:w="8640" w:h="9600"/><w:pgMar w:top="1200" w:bottom="1200" w:left="1200" w:right="1200" w:header="500" w:footer="500" w:gutter="0"/></w:sectPr>';
  const title = '<w:keepNext/><w:keepLines/><w:outlineLvl w:val="0"/>';
  const widow = "<w:widowControl/>";
  const body = [
    para(18),
    para(1, title, "甲　标题与下段同页"),
    para(4, widow),
    para(15),
    para(4, widow),
    para(12),
    para(5, widow),
    para(15),
    para(6, "<w:keepLines/>"),
    para(41, widow),
    para(1, title, "乙　连续标题"),
    para(1, title, "丙　研究结果"),
    para(10, widow),
    para(4, '<w:widowControl w:val="0"/>'),
    para(19),
    para(8, widow),
    ...Array.from({ length: 12 }, (_, i) =>
      para(
        1,
        widow,
        "样本 " +
          (i + 1) +
          "：" +
          "实验组数据均来自合成样本。".repeat(10) +
          "测量结果为 26.5 ℃。逐项核验单元格内外的词间距。",
      ),
    ),
  ].join("");
  zip.file(
    "word/document.xml",
    '<w:document xmlns:w="' +
      w +
      '"><w:body>' +
      body +
      section +
      "</w:body></w:document>",
    { date: new Date("2026-01-01T00:00:00"), createFolders: false },
  );
  return { input: await zip.generateAsync({ type: "nodebuffer" }), contents };
}
function setup({ live, hash }) {
  const empty = async () => [],
    idle = () => () => {},
    no = async () => false;
  localStorage.setItem("aidocs.showAi", "0");
  window.desktop = {
    getLanguage: async () => "zh",
    getTheme: async () => "light",
    getDocumentTheme: async () => "follow",
    onLanguageChanged: idle,
    listTemplates: empty,
    listThemes: empty,
    onThemeChanged: idle,
    getRecentFiles: empty,
    getAiSettings: async () => ({ providers: {}, provider: "openai" }),
    onAiSettingsChanged: idle,
    aiGskStatus: async () => ({ loggedIn: false }),
    skillsList: empty,
    docPasswordIntentRevision: async () => 0,
    discardDocPasswordIntents: async () => {},
    onLinkSourceMark: idle,
    onKeyOverridesChanged: idle,
    getKeyOverrides: async () => ({}),
    onOpenDocx: idle,
    onRenamedDocx: idle,
    onMenuCommand: idle,
    onPastePlain: idle,
    onMcpCommand: idle,
    onZoteroRequest: idle,
    onGskLoginLanded: idle,
    consumeNewBlankDoc: no,
    consumeAiDocContent: async () => null,
    consumeHeadlessExport: async () => null,
    consumePendingOpenDocx: async () =>
      live || {
        path: "D:/DW001-Fixture/input.docx",
        name: "input.docx",
        dataUrl: location.origin + "/input.docx",
        hash,
      },
    docxWriting: live
      ? {
          activate: window.activate,
          recovery: window.recovery,
          save: (q) =>
            window.save({ ...q, data: Array.from(new Uint8Array(q.data)) }),
        }
      : undefined,
  };
}
async function main() {
  const { input, contents } = await fixture();
  put("input.docx", input);
  put("working.docx", input);
  const results = {};
  let saved = false;
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    for (const side of ["up", "local", "upEdited", "reopen"]) {
      const upstream = side.startsWith("up");
      const edited = side === "upEdited" || side === "reopen";
      const bytes = fs.readFileSync(path.join(root, "working.docx"));
      if (!edited) assert(input.equals(bytes));
      const { broker, live } = upstream
        ? {}
        : await brokerFor(path.join(root, "working.docx"));
      if (live) assert.equal(sha(Buffer.from(live.data)), sha(bytes));
      const { files, meta } = await (!upstream ? localBuild() : build());
      json(side + "-build.json", meta);
      const errors = [];
      const page = await browser.newPage({
        viewport: { width: 1440, height: 1050 },
        locale: "zh-CN",
        offline: true,
        serviceWorkers: "block",
      });
      page.on("pageerror", (e) => {
        errors.push(String(e.stack));
        console.log(e.stack.slice(0, 300));
      });
      page.on("console", (m) => {
        if (m.type() === "error") console.log(m.text().slice(0, 200));
      });
      const base = "https://docs.invalid/";
      await page.route("**/*", (route) => {
        const url = route.request().url();
        const key = url.startsWith(base) && url.slice(base.length);
        const file =
          key === "input.docx"
            ? bytes
            : {
                "main.tsx": files["main.js"],
                "parse-worker.ts": files["parse-worker.js"],
              }[key] || files[key];
        if (!file) {
          errors.push(url);
          console.log(url);
          return route.abort();
        }
        const type =
          {
            html: "text/html",
            css: "text/css",
            tsx: "text/javascript",
            ts: "text/javascript",
            ttf: "font/ttf",
            png: "image/png",
          }[key.split(".").pop()] || "application/octet-stream";
        return route.fulfill({ contentType: type, body: Buffer.from(file) });
      });
      if (!upstream) {
        await page.exposeFunction("save", async (q) => {
          const r = await broker.save(1, {
            ...q,
            data: Uint8Array.from(q.data).buffer,
          });
          saved = r.ok;
          console.log("saved", r.ok, r.code);
          return r;
        });
        await page.exposeFunction("activate", async (q) => {
          const r = await broker.activate(1, q);
          if (!r.ok || q.action !== "activate") return r;
          const lease = broker.get(1);
          assert.equal(lease.grantId, q.grantId);
          return { ...r, expiresAt: lease.expires };
        });
        await page.exposeFunction("recovery", (q) => broker.recovery(1, q));
      }
      await page.addInitScript(setup, {
        hash: sha(bytes),
        live: !upstream ? live : null,
      });
      const start = performance.now();
      await page.goto(base + "index.html");
      await page.waitForSelector(".doc-page[contenteditable=true]");
      await page.waitForFunction(
        () =>
          document.querySelectorAll(".doc-page>p,.doc-page>h1").length >= 12,
      );
      await page.evaluate(() => document.fonts.ready);
      const readyMs = performance.now() - start;
      await page.waitForTimeout(800);
      put(side + ".html", await page.content());
      const measured = await page.evaluate(() => {
        const el = document.querySelector(".page-wrap");
        const wrap = el.getBoundingClientRect();
        const items = (selector) =>
          [...el.querySelectorAll(selector)].map((node) => {
            const b = node.getBoundingClientRect();
            return {
              x: b.x - wrap.x,
              y: b.y - wrap.y,
              w: b.width,
              h: b.height,
              mb: parseFloat(
                getComputedStyle(node).getPropertyValue("--gap-mb"),
              ),
            };
          });
        const paras = [...el.querySelectorAll(".doc-page>:is(p,h1,h2)")].map(
          (p) => {
            const range = document.createRange(),
              w = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
            const lines = [];
            while (w.nextNode()) {
              const n = w.currentNode;
              if (
                n.parentElement.closest(
                  ".page-gap,.page-gap-cut,[contenteditable=false]",
                )
              )
                continue;
              for (let i = 0; i < n.length; i++) {
                range.setStart(n, i);
                range.setEnd(n, i + 1);
                const r = range.getBoundingClientRect();
                if (!r.width && lines.length) {
                  lines.at(-1).text += n.data[i];
                  continue;
                }
                const y = r.y - wrap.y;
                if (lines.at(-1)?.y !== y)
                  lines.push({ y, x: r.x - wrap.x, h: r.height, text: "" });
                lines.at(-1).text += n.data[i];
              }
            }
            return lines;
          },
        );
        return {
          zoom: getComputedStyle(el.parentElement).zoom,
          width: wrap.width,
          height: wrap.height,
          sheets: items(".page-sheet"),
          gaps: items(".page-gap,.page-gap-cut"),
          paras,
        };
      });
      measured.readyMs = readyMs;
      measured.hash = sha(bytes);
      // Use actual paper edges. The widow adjustment can shorten a sheet.
      // The gap includes both margins plus a 28 px separator at 100% zoom.
      measured.pages = [0, ...measured.gaps.map((g) => g.y + g.mb + 28)].map(
        (top, i) => ({
          top,
          height:
            (i === measured.gaps.length
              ? measured.height
              : measured.gaps[i].y + measured.gaps[i].mb) - top,
        }),
      );
      measured.counts = measured.paras.map((lines) =>
        lines.reduce((a, line) => {
          const page = measured.pages.findIndex(
            (p) => line.y >= p.top && line.y + line.h <= p.top + p.height,
          );
          assert(
            page >= 0 &&
              line.y >= measured.pages[page].top + 77 &&
              line.y + line.h <=
                measured.pages[page].top + measured.pages[page].height - 77,
            "line outside text area " + line.y,
          );
          a[page + 1] = (a[page + 1] || 0) + 1;
          return a;
        }, {}),
      );
      assert.equal(measured.zoom, "1");
      assert.equal(measured.width, 576);
      assert.equal(measured.pages.length, 13);
      assert.deepEqual(measured.counts.slice(0, 16), [
        { 1: 18 },
        { 2: 1 },
        { 2: 4 },
        { 2: 15 },
        { 3: 4 },
        { 3: 12 },
        { 3: 3, 4: 2 },
        { 4: 15 },
        { 5: 6 },
        { 5: 14, 6: 20, 7: 7 },
        { 7: 1 },
        { 7: 1 },
        { 7: 10 },
        { 7: 1, 8: 3 },
        { 8: 17, 9: 2 },
        { 9: 8 },
      ]);
      const expected = contents.slice();
      if (edited) expected[expected.length - 1] += "改";
      results[side] = measured;
      console.log(side, measured.hash, measured.pages.length, "pages");
      assert.deepEqual(errors, []);
      assert.deepEqual(
        measured.paras.map((lines) => lines.map((l) => l.text).join("")),
        expected,
      );
      measured.paper = [];
      for (let i = 0; i < measured.gaps.length + 1; i++) {
        const clip = await page.evaluate(({ top, height }) => {
          const el = document.querySelector(".page-wrap");
          const scroller = document.querySelector(".editor-scroll");
          scroller.scrollTop += el.getBoundingClientRect().y + top - 265;
          const pos = el.getBoundingClientRect();
          return {
            x: Math.round(pos.x),
            y: Math.round(pos.y + top),
            width: 576,
            height: Math.round(height),
          };
        }, measured.pages[i]);
        const png = await page.screenshot({
          path: path.join(root, side + "-p" + (i + 1) + ".png"),
          clip,
        });
        const bitmap = await loadImage(png);
        assert.equal(bitmap.width, clip.width);
        assert.equal(bitmap.height, clip.height);
        const ctx = createCanvas(clip.width, clip.height).getContext("2d");
        ctx.drawImage(bitmap, 0, 0);
        const pixels = ctx.getImageData(0, 0, clip.width, clip.height).data;
        const { top, height } = measured.pages[i];
        const ink = measured.paras
          .flat()
          .filter((l) => l.y >= top && l.y < top + height)
          .map((l) => {
            let sum = 0,
              moment = 0;
            const start = Math.round(l.y - top);
            for (let y = start; y < start + 20; y++) {
              for (let x = 80; x < 496; x++) {
                const darkness = 1 - pixels[(clip.width * y + x) * 4] / 255;
                sum += darkness;
                moment += darkness * y;
              }
            }
            assert(sum > 20, "missing visible text on page " + (i + 1));
            return { pixels: sum, center: moment / sum };
          });
        measured.paper.push({ hash: sha(png), ink });
      }
      json(side + ".json", measured);
      assert.equal(
        measured.paper.flatMap((p) => p.ink).length,
        measured.paras.flat().length,
      );
      if (side === "local") {
        await page.locator(".doc-page[contenteditable=true]").focus();
        await page.keyboard.press("Control+End");
        await page.keyboard.insertText("改");
        await page.waitForTimeout(450);
        await page.keyboard.press("Control+s");
        for (let i = 0; i < 30 && !saved; i++) await page.waitForTimeout(150);
        assert(saved);
      }
      assert.deepEqual(errors, []);
      await page.close();
    }
    function compare(a, b) {
      assert.equal(a.hash, b.hash);
      assert.deepEqual(a.counts, b.counts);
      const left = a.paras.flat(),
        right = b.paras.flat();
      assert.deepEqual(
        left.map((l) => l.text),
        right.map((l) => l.text),
      );
      const delta = (prop) =>
        Math.max(...left.map((l, i) => Math.abs(l[prop] - right[i][prop])));
      const inkShift = Math.max(
        ...a.paper.flatMap((p, i) =>
          p.ink.map((l, j) => Math.abs(l.center - b.paper[i].ink[j].center)),
        ),
      );
      const exactPages = a.paper.flatMap((p, i) =>
        p.hash === b.paper[i].hash ? [i + 1] : [],
      );
      const summary = {
        hash: a.hash,
        exactPages,
        inkShift,
        lines: left.length,
        pages: a.pages.length,
        openMs: [a.readyMs, b.readyMs],
        lineTop: delta("y"),
        lineLeft: delta("x"),
        lineBoxHeight: delta("h"),
        shorterPages: [a, b].map((s) =>
          s.pages.flatMap(({ height }, i) =>
            height < 637 ? [{ page: i + 1, height }] : [],
          ),
        ),
      };
      assert(
        summary.lineTop <= 1 &&
          summary.lineLeft <= 1 &&
          summary.inkShift <= 2.1,
      );
      return summary;
    }
    const summary = {
      browser: browser.version(),
      fresh: compare(results.up, results.local),
      saved: compare(results.upEdited, results.reopen),
    };
    console.log(JSON.stringify(summary));
    json("result.json", summary);
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(
    e.errors?.map((m) => [m.location?.file, m.text]).slice(0, 18) || e,
  );
  process.exitCode = 1;
});
