// Isolated full Docs renderers; no model, Electron menus, or user documents.
const fs = require("node:fs"),
  path = require("node:path"),
  assert = require("node:assert/strict");
const { build, sha } = require("../updesk/build.cjs");
const { chromium } = require("playwright");
const es = require("esbuild"),
  { randomUUID } = require("node:crypto");
const JSZip = require("jszip");
const dir = path.resolve(".tmp/vtable");
fs.mkdirSync(dir, { recursive: true });
const out = fs.mkdtempSync(dir + "/run-");
const alias = Object.fromEntries(
  fs
    .readdirSync("src/packages")
    .map((n) => ["@genoffice/" + n, path.resolve("src/packages", n)]),
);
alias["@shared"] = path.resolve("src/shared");
alias["@renderer"] = path.resolve("src/renderer/src");
const defs = {
  "process.env.NODE_ENV": '"production"',
  "import.meta.env.DEV": "false",
  "import.meta.env.PROD": "true",
};
async function localFiles(index, testPlugins = []) {
  const bundle = await es.build({
    entryPoints: { main: "src/renderer/src/components/word/main.tsx" },
    outdir: dir,
    assetNames: "media/[hash]-[name]",
    alias,
    format: "esm",
    platform: "browser",
    external: ["fs/promises", "path"],
    jsx: "automatic",
    write: false,
    bundle: true,
    metafile: true,
    define: defs,
    logLevel: "silent",
    loader: Object.fromEntries(
      ["png", "webp", "svg", "ttf", "woff", "woff2", "otf", "jpg"].map((k) => [
        "." + k,
        "file",
      ]),
    ),
    plugins: [
      ...testPlugins,
      {
        name: "url",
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
    bundle.outputFiles.map((f) => [
      path.relative(dir, f.path).replaceAll("\\", "/"),
      f.contents,
    ]),
  );
  files["index.html"] = index;
  return files;
}
function broker() {
  const file = out + "/broker.cjs";
  es.buildSync({
    entryPoints: ["src/main/docx/storage.ts"],
    outfile: file,
    alias,
    bundle: true,
    platform: "node",
    packages: "external",
    format: "cjs",
    define: defs,
    logLevel: "silent",
  });
  const { DocxStorage } = require(file);
  return new DocxStorage({
    library: out,
    recovery: out,
    scope: () => ({ workspaceId: "current", root: out }),
    owns: (wc) => wc === 1,
    pick: async () => null,
    saved: () => {},
  });
}
function setup({ local, hash, live }) {
  localStorage.setItem("aidocs.showAi", "0");
  const idle = () => () => {},
    empty = async () => [],
    bool = async () => false;
  window.desktop = {
    getLanguage: async () => "zh",
    getTheme: async () => "light",
    getDocumentTheme: async () => "follow",
    onLanguageChanged: idle,
    listTemplates: empty,
    listThemes: empty,
    onThemeChanged: idle,
    getRecentFiles: empty,
    getAiSettings: async () => ({}),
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
    consumeNewBlankDoc: bool,
    consumeAiDocContent: async () => null,
    consumeHeadlessExport: async () => null,
    consumePendingOpenDocx: async () =>
      local
        ? {
            ...live,
            hash: live.ref.diskHash,
            data: await (await fetch("/input.docx")).arrayBuffer(),
          }
        : {
            path: "D:/DW001-Fixture/input.docx",
            name: "input.docx",
            dataUrl: location.origin + "/input.docx",
            hash,
          },
    docxWriting: {
      activate: window.activate,
      recovery: window.recovery,
      save: (q) =>
        window.save({ ...q, data: Array.from(new Uint8Array(q.data)) }),
      status: window.statusRequest,
    },
    onAiStream: idle,
  };
}
// Reuse a single browser and both bundles for a batch. Supply a unique key per fixture.
async function render(
  browser,
  files,
  local,
  before,
  key,
  { edit, inspect, ready = ".doc-page .doc-table", height = 1440 } = {},
) {
  assert.match(key, /^[a-z0-9-]+$/i);
  const file = path.join(out, key + ".docx");
  if (local) fs.writeFileSync(file, before, { flag: "wx" });
  const name = (local ? "local" : "up") + "-" + key;
  const errors = [],
    receipts = [];
  const page = await browser.newPage({
    viewport: { width: 1440, height },
    locale: "zh-CN",
    offline: true,
    serviceWorkers: "block",
  });
  page.setDefaultTimeout(5500);
  page.on("pageerror", (e) => {
    errors.push(e.message);
    console.error(e.stack?.slice(0, 250));
  });
  page.on("console", (m) => {
    if (m.type() === "error") console.error(m.text().slice(0, 240));
  });
  const base = "https://docs.invalid/";
  await page.route("**/*", (route) => {
    const url = route.request().url();
    const k = url.startsWith(base) && url.slice(base.length);
    const file =
      k === "input.docx"
        ? before
        : {
            "main.tsx": files["main.js"],
            "parse-worker.ts": files["parse-worker.js"],
          }[k] || files[k];
    if (!file) {
      errors.push(url);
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
      }[k.split(".").pop()] || "application/octet-stream";
    return route.fulfill({ contentType: type, body: Buffer.from(file) });
  });
  let live;
  if (local) {
    const storage = broker();
    live = await storage.open(1, {
      mode: "path",
      workspaceId: "current",
      sessionId: null,
      path: file,
      requestId: randomUUID(),
    });
    assert.equal(live.ok, true, live.code);
    assert.equal(sha(Buffer.from(live.data)), sha(before));
    delete live.data;
    await page.exposeFunction("save", async (q) => {
      const r = await storage.save(1, {
        ...q,
        data: Uint8Array.from(q.data).buffer,
      });
      console.log("save", r.status, r.code, !!r.commit);
      receipts.push(r);
      return r;
    });
    await page.exposeFunction("statusRequest", (q) => storage.status(1, q));
    // Match docxIpc.ts's activation response, including its lease check.
    await page.exposeFunction("activate", async (q) => {
      const a = await storage.activate(1, q);
      if (!a.ok || q.action !== "activate") return a;
      const lease = storage.get(1);
      assert.equal(lease.grantId, q.grantId);
      return { ok: true, expiresAt: lease.expires };
    });
    await page.exposeFunction("recovery", (q) => storage.recovery(1, q));
  }
  await page.addInitScript(setup, { local, hash: sha(before), live });
  try {
    const start = performance.now();
    await page.goto(base + "index.html");
    await page.locator(ready).first().waitFor();
    await page.evaluate(() => document.fonts.ready);
    const visibleMs = performance.now() - start;
    await page.waitForTimeout(450);
    const report = await page.evaluate(measure);
    report.visibleMs = visibleMs;
    fs.writeFileSync(
      out + "/" + name + ".json",
      JSON.stringify(report, null, 2),
    );
    console.log(
      name,
      report.tables.map((t) => [...t.box, t.rows.length]),
    );
    await page.screenshot({ path: out + "/" + name + ".png" });
    fs.writeFileSync(
      out + "/" + name + ".html",
      await page.locator(".doc-page").first().innerHTML(),
    );
    await page
      .locator(".doc-page")
      .first()
      .screenshot({ path: out + "/" + name + "-paper.png" });
    if (inspect) await inspect(page, report);
    if (edit) {
      assert(local);
      await page.locator(".doc-page[contenteditable=true]").first().waitFor();
      await edit(page, report);
      await page.keyboard.press("Control+s");
      for (let i = 0; !receipts.length && i < 80; i++)
        await page.waitForTimeout(100);
      assert.equal(receipts.at(-1)?.status, "saved");
    }
    assert.deepEqual(errors, []);
    return report;
  } catch (e) {
    await page.screenshot({ path: out + "/" + name + "-err.png" });
    console.error(
      name,
      errors,
      (await page.locator("body").innerText()).slice(-400),
    );
    throw e;
  } finally {
    await page.close();
  }
}
function measure() {
  const r = document.querySelector(".doc-page");
  const xy = (e) => {
    const b = e.getBoundingClientRect();
    return [b.x, b.y, b.width, b.height];
  };
  const cell = (e) => {
    const style = getComputedStyle(e),
      walk = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
    const lines = [],
      text = [];
    while (walk.nextNode()) {
      const node = walk.currentNode;
      if (!node.data.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      text.push([node.data, getComputedStyle(node.parentElement).fontSize]);
      for (const { left, top, right, bottom } of range.getClientRects())
        lines.push([left, top, right, bottom]);
    }
    return {
      box: xy(e),
      merge: [e.rowSpan, e.colSpan],
      border: ["Top", "Right", "Bottom", "Left"].map(
        (s) => style["border" + s],
      ),
      text,
      lines,
    };
  };
  return {
    page: xy(r),
    tables: [...r.querySelectorAll(".doc-table")].map((x) => ({
      box: xy(x),
      rows: [...x.rows].map((row) => ({
        kind: row.matches(".page-gap")
          ? "gap"
          : row.matches(".page-repeat-header")
            ? "repeat"
            : "row",
        box: xy(row),
        cells: [...row.cells].map(cell),
      })),
    })),
  };
}
const widths = (report) => report.tables[0].rows[2].cells.map((c) => c.box[2]);
async function drag(page, report, side, gesture) {
  const column = gesture === "outer" ? 4 : 0;
  const delta = gesture === "outer" ? 32 : 24;
  const [x, y, width, height] = report.tables[0].rows[2].cells[column].box;
  await page.mouse.click(x + width / 2, y + height / 2);
  await page.mouse.move(x + width - 2, y + height / 2);
  await page
    .locator(".column-resize-handle")
    .first()
    .waitFor({ state: "attached" });
  const started = performance.now();
  await page.mouse.down();
  await page.mouse.move(x + width - 2 + delta, y + height / 2, { steps: 6 });
  const preview = await page.evaluate(measure);
  assert(
    Math.abs(widths(preview)[column] - width - delta) < 1,
    "preview " + gesture,
  );
  if (gesture === "cancel") await page.keyboard.press("Escape");
  await page.mouse.up();
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))),
      ),
  );
  const elapsedMs = performance.now() - started;
  await page.waitForTimeout(250);
  const changed = await page.evaluate(measure);
  changed.gestureMs = elapsedMs;
  changed.preview = widths(preview);
  const file = out + "/" + side + "-" + gesture;
  fs.writeFileSync(file + ".json", JSON.stringify(changed, null, 2));
  await page.screenshot({ path: file + ".png" });
  if (gesture === "cancel") {
    assert.deepEqual(widths(changed), widths(report));
  } else {
    assert(Math.abs(widths(changed)[column] - width - delta) < 1);
    if (gesture === "inner") {
      assert.equal(changed.tables[0].box[2], report.tables[0].box[2]);
      assert(Math.abs(widths(changed)[1] - widths(report)[1] + delta) < 1);
      assert.equal(changed.tables[0].rows[2].cells[0].lines.length, 1);
    } else {
      assert(
        Math.abs(changed.tables[0].box[2] - report.tables[0].box[2] - delta) <
          1,
      );
    }
    if (side === "local") {
      await page.keyboard.press("Control+z");
      await page.waitForTimeout(250);
      assert.deepEqual(
        widths(await page.evaluate(measure)),
        widths(report),
        "undo " + gesture,
      );
      await page.keyboard.press("Control+y");
      await page.waitForTimeout(250);
      assert.deepEqual(
        widths(await page.evaluate(measure)),
        widths(changed),
        "redo " + gesture,
      );
    }
  }
  return changed;
}
const shape = (rows) =>
  rows.map((r) =>
    r.cells.map(({ merge, text, border }) => ({ merge, text, border })),
  );
function compare(key, local, up, gesture) {
  const [first, second] = local.tables;
  assert.equal(local.tables.length, 2);
  assert.equal(up.tables.length, 2);
  assert.equal(first.rows.length, key === "long" ? 83 : 4);
  assert.equal(second.rows.length, 4);
  const gap = second.box[1] - first.box[1] - first.box[3];
  assert(Math.abs(gap - (["gap", "long"].includes(key) ? 31 : 0)) < 1);
  assert.deepEqual(
    first.rows[0].cells.map((c) => c.merge),
    [
      [2, 1],
      [1, 2],
      [1, 2],
    ],
  );
  if (key === "long") {
    const gaps = first.rows.flatMap((r, i) => (r.kind === "gap" ? [i] : []));
    assert.equal(gaps.length, 2);
    for (const i of gaps) {
      const repeat = first.rows.slice(i + 1, i + 3);
      assert.deepEqual(
        repeat.map((r) => r.kind),
        ["repeat", "repeat"],
      );
      assert.deepEqual(shape(repeat), shape(first.rows.slice(0, 2)));
    }
    const ids = first.rows
      .filter((r) => r.kind === "row")
      .slice(2)
      .map((r) => r.cells[0].text.map(([t]) => t).join(""));
    assert.deepEqual(
      ids,
      Array.from(
        { length: 75 },
        (_, i) => "ROW" + String(i + 1).padStart(3, "0"),
      ),
    );
  }
  if (key === "edge" || key === "reopen") {
    const label = first.rows[2].cells[0];
    assert.equal(label.text[0][0], "统计指标单位");
    assert.equal(label.lines.length, key === "edge" && !gesture ? 2 : 1);
  }
  let cells = 0,
    maxY = 0;
  for (const [i, t] of local.tables.entries()) {
    const ref = up.tables[i];
    assert.equal(t.box[2], ref.box[2]);
    assert.deepEqual(
      t.rows.map((r) => r.kind),
      ref.rows.map((r) => r.kind),
    );
    assert.deepEqual(shape(t.rows), shape(ref.rows));
    for (const [j, row] of t.rows.entries()) {
      if (row.kind === "gap") continue;
      for (const [k, c] of row.cells.entries()) {
        const peer = ref.rows[j].cells[k];
        const [x, y, w, h] = c.box;
        cells++;
        maxY = Math.max(maxY, Math.abs(y - peer.box[1]));
        assert(
          Math.abs(x - peer.box[0]) <= 1 &&
            Math.abs(w - peer.box[2]) <= 1 &&
            Math.abs(h - peer.box[3]) <= 1,
        );
        assert(c.lines.length > 0);
        assert.equal(c.lines.length, peer.lines.length);
        for (const [index, line] of c.lines.entries()) {
          const [l, t, r, b] = line;
          assert(
            l >= x - 1 && t >= y - 1 && r <= x + w + 1 && b <= y + h + 1,
            "text overflow " + key + " " + c.text,
          );
          assert(
            line.every((v, m) => Math.abs(v - peer.lines[index][m]) <= 3),
            "text moved " + key + " " + c.text,
          );
        }
      }
    }
  }
  assert(maxY <= 2);
  return {
    key,
    cells,
    maxY,
    width: first.box[2],
    gap,
    localVisibleMs: local.visibleMs,
    upVisibleMs: up.visibleMs,
  };
}
async function grids(bytes) {
  const xml = await (await JSZip.loadAsync(bytes))
    .file("word/document.xml")
    .async("string");
  return [...xml.matchAll(/<w:tblGrid>([\s\S]*?)<\/w:tblGrid>/g)].map((g) =>
    [...g[1].matchAll(/<w:gridCol w:w="(\d+)"/g)].map((m) => Number(m[1])),
  );
}
async function main() {
  console.log(out);
  const { files, meta } = await build(),
    own = await localFiles(files["index.html"]);
  const summary = {
    rev: meta.rev,
    localJs: sha(own["main.js"]),
    localCss: sha(own["main.css"]),
    upJs: sha(files["main.js"]),
    upCss: sha(files["main.css"]),
    cases: [],
  };
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    for (const key of ["edge", "adjacent", "gap", "long"]) {
      let bytes = fs.readFileSync(
        "tests/dw001-qa/layout/" +
          (key === "long"
            ? "long"
            : "inputs/" + (key === "edge" ? "adjacent" : key)) +
          ".docx",
      );
      if (key === "edge") {
        // 5 × 1562 twips. Per-column rounding adds 4 px and incorrectly fits the label on one line.
        const zip = await JSZip.loadAsync(bytes);
        zip.file(
          "word/document.xml",
          (await zip.file("word/document.xml").async("string"))
            .replaceAll('w:w="8000"', 'w:w="7810"')
            .replaceAll('w:w="1600"', 'w:w="1562"')
            .replaceAll('w:w="3200"', 'w:w="3124"')
            .replaceAll("<w:tblPr>", '<w:tblPr><w:tblLayout w:type="fixed"/>')
            .replaceAll(
              "<w:r><w:t>A一",
              '<w:r><w:rPr><w:sz w:val="23"/></w:rPr><w:t>统计指标单位',
            ),
        );
        bytes = await zip.generateAsync({ type: "nodebuffer" });
      }
      if (key === "long") {
        const zip = await JSZip.loadAsync(bytes);
        let n = 0;
        zip.file(
          "word/document.xml",
          (await zip.file("word/document.xml").async("string")).replace(
            /<w:tr>/g,
            (t) => (++n <= 2 ? "<w:tr><w:trPr><w:tblHeader/></w:trPr>" : t),
          ),
        );
        bytes = await zip.generateAsync({ type: "nodebuffer" });
      }
      fs.writeFileSync(out + "/" + key + "-source.docx", bytes);
      const opt = { height: key === "long" ? 3800 : 1440 };
      const gesture = { edge: "inner", gap: "cancel", adjacent: "outer" }[key];
      const operations = {};
      const runDrag = (side) =>
        gesture
          ? async (p, r) => {
              operations[side] = await drag(p, r, side, gesture);
            }
          : null;
      const local = await render(browser, own, true, bytes, key, {
        ...opt,
        [key === "edge" ? "edit" : "inspect"]: runDrag("local"),
      });
      const up = await render(browser, files, false, bytes, key, {
        ...opt,
        inspect: runDrag("up"),
      });
      if (gesture) {
        const result = compare(key, operations.local, operations.up, gesture);
        assert.deepEqual(operations.local.preview, operations.up.preview);
        summary.cases.push({
          ...result,
          key: gesture,
          localGestureMs: operations.local.gestureMs,
          upGestureMs: operations.up.gestureMs,
        });
      }
      summary.cases.push({ ...compare(key, local, up), sha: sha(bytes) });
      if (key === "edge") {
        const saved = fs.readFileSync(out + "/edge.docx");
        const reopened = await render(browser, own, true, saved, "reopen");
        const control = await render(browser, files, false, saved, "reopen");
        const originalGrid = await grids(bytes),
          savedGrid = await grids(saved);
        assert.deepEqual(originalGrid, [
          Array(5).fill(1562),
          Array(5).fill(1562),
        ]);
        assert.deepEqual(savedGrid[1], originalGrid[1]);
        const changed = operations.local;
        // The OOXML grid stores integer twips; the DOM uses subpixel percentages.
        assert(
          widths(reopened).every(
            (w, i) => Math.abs(w - widths(changed)[i]) <= 0.15,
          ),
        );
        assert.deepEqual(
          shape(reopened.tables[0].rows),
          shape(local.tables[0].rows),
        );
        assert(
          savedGrid[0].every(
            (w, i) => Math.abs(w / 15 - widths(reopened)[i]) <= 0.15,
          ),
        );
        summary.cases.push({
          ...compare("reopen", reopened, control),
          sha: sha(saved),
          originalGrid,
          savedGrid,
        });
      }
    }
    console.log(summary.cases);
    fs.writeFileSync(out + "/summary.json", JSON.stringify(summary, null, 2));
  } finally {
    await browser.close();
  }
}
module.exports = { localFiles, render, setup, broker, out, measure };
if (require.main === module)
  main().catch((e) => {
    console.error(
      e.errors?.map((m) => [m.location?.file, m.text]).slice(0, 15) || e,
    );
    process.exitCode = 1;
  });
