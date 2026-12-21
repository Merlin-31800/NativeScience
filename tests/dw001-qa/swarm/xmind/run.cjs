// Offline GenOffice and Native Science renderers. Mount the production tool
// result directly, with the same jump callback as AiPanel. No provider or IPC.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { chromium } = require("playwright");
const JSZip = require("jszip");
const { loadImage, createCanvas } = require("@napi-rs/canvas");
const { build, sha } = require("../updesk/build.cjs");
const { localFiles, render, out } = require("../vtable/run.cjs");

const target = "第二段 乙组反应时间为 24 ms。";
async function sample() {
  const z = await JSZip.loadAsync(
    fs.readFileSync("tests/dw001-qa/layout/inputs/format.docx"),
  );
  const text = ["第一段 甲组反应时间为 24 ms。", target, "第三段 对照记录"];
  z.file(
    "word/document.xml",
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      text.map((t) => "<w:p><w:r><w:t>" + t + "</w:t></w:r></w:p>").join("") +
      '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>',
    { date: new Date("2020-01-01Z"), createFolders: false },
  );
  return z.generateAsync({ type: "nodebuffer" });
}
function branch(i, d = 1) {
  const node = { label: d === 1 ? "分组" + i : "记录" + i + "-" + d };
  if (d === 1 && i === 1) node.block = 1;
  if (d === 1 && i === 2) node.block = 999;
  if (d < 6) node.children = [branch(i, d + 1)];
  return node;
}
const input = {
  root: {
    label: "实验数据",
    children: Array.from({ length: 26 }, (_, i) => branch(i + 1)),
  },
};
const expected = ["实验数据"];
for (let i = 1; i <= 24; i++) {
  expected.push("分组" + i);
  for (let d = 2; d <= (i === 24 ? 4 : 5); d++)
    expected.push("记录" + i + "-" + d);
}
const frames = () =>
  new Promise((r) =>
    requestAnimationFrame(() => requestAnimationFrame(() => r(true))),
  );
async function mount(input) {
  const ed = document.querySelector(".doc-page[contenteditable=true]").editor;
  const initial = ed.state.doc;
  if (initial.childCount !== 3 || ed.can().undo())
    throw Error("Wrong input state");
  const host = document.createElement("aside");
  host.id = "dw-map";
  host.style.cssText =
    "position:fixed;right:10px;bottom:36px;width:620px;z-index:99999;background:white";
  document.body.append(host);
  const {
    executeTool,
    createRoot,
    createElement,
    MindMapCard,
    navigateToBlock,
  } = window.mapApi;
  const root = createRoot(host);
  const start = performance.now();
  const result = await executeTool(
    ed,
    { id: "xmind", name: "generate_mindmap", input },
    { bullet: null, ordered: null },
  );
  if (
    result.isError ||
    result.mutated !== false ||
    result.display?.kind !== "mindmap"
  )
    throw Error(result.output);
  const jumps = [];
  root.render(
    createElement(MindMapCard, {
      tree: result.display.tree,
      onAsk: () => {
        throw Error("Unexpected follow-up");
      },
      onJumpBlock: (index) => {
        jumps.push(index);
        navigateToBlock(ed, index);
      },
    }),
  );
  await new Promise((r) =>
    requestAnimationFrame(() => requestAnimationFrame(r)),
  );
  window.mapCheck = () => {
    const { doc, selection } = ed.state;
    return {
      jumps,
      selected: doc.textBetween(selection.from, selection.to),
      browserText: window.getSelection().toString(),
      block: selection.$from.index(0),
      unchanged: doc.eq(initial),
      undo: ed.can().undo(),
      redo: ed.can().redo(),
    };
  };
  return {
    output: result.output,
    tree: result.display.tree,
    renderMs: performance.now() - start,
  };
}
async function exercise(p, prefix) {
  const report = await p.evaluate(mount, input);
  assert.match(
    report.output,
    /120 nodes, depth 5 \(trimmed to the 120-node \/ depth-5 limit\)/,
  );
  assert.equal(report.tree.children.length, 24);
  assert.equal(report.tree.children[0].block, 1);
  assert(!("block" in report.tree.children[1]));
  const card = p.locator("#dw-map .ai-mindmap");
  const nodes = card.locator(".ai-mindmap-node");
  const labels = () =>
    nodes.evaluateAll((ns) =>
      ns.map((n) => n.getAttribute("aria-label")).sort(),
    );
  const all = expected.slice().sort();
  assert.deepEqual(await labels(), all);
  const badge = card.locator(".ai-mindmap-badge");
  assert.equal(await badge.count(), 1);
  const toggle = card.locator('[aria-label="分组1"] .ai-mindmap-toggle');
  report.countText = await card.locator(".ai-mindmap-count").innerText();
  assert.match(report.countText, /120/);
  await toggle.click();
  await p.evaluate(frames);
  assert.equal(await nodes.count(), 116);
  await card.screenshot({ path: prefix + "-collapsed.png" });
  await toggle.press("Space");
  await p.evaluate(frames);
  assert.deepEqual(await labels(), all);
  await badge.click();
  await p.evaluate(frames);
  report.selection = await p.evaluate(() => window.mapCheck());
  const check = {
    jumps: [1],
    selected: target,
    browserText: target,
    block: 1,
    unchanged: true,
    undo: false,
    redo: false,
  };
  assert.deepEqual(report.selection, check);
  await p.screenshot({ path: prefix + "-jump.png" });
  await card.screenshot({ path: prefix + "-map.png" });
  report.live = await card.evaluate((e) => ({
    root: getComputedStyle(e.querySelector(".ai-mindmap-node.root rect")).fill,
    hover: getComputedStyle(
      e.querySelector('.ai-mindmap-node[aria-label="分组1"] rect'),
    ).stroke,
    badge: getComputedStyle(e.querySelector(".ai-mindmap-badge rect")).fill,
  }));
  assert.equal(report.live.root, report.live.badge);
  assert.equal(report.live.hover, report.live.badge);
  report.mapHash = sha(fs.readFileSync(prefix + "-map.png"));
  report.collapsedHash = sha(fs.readFileSync(prefix + "-collapsed.png"));
  report.download = {};
  for (const [i, ext] of [
    [3, "svg"],
    [2, "png"],
  ]) {
    const time = performance.now();
    const [file] = await Promise.all([
      p.waitForEvent("download"),
      card.locator(".ai-mindmap-btn").nth(i).click(),
    ]);
    assert.equal(file.suggestedFilename(), "mindmap." + ext);
    const dest = prefix + "." + ext;
    await file.saveAs(dest);
    assert.equal(await file.failure(), null);
    report.download[ext] = {
      ms: performance.now() - time,
      sha: sha(fs.readFileSync(dest)),
    };
  }
  report.geometry = await p.evaluate(
    (svg) => {
      const d = new DOMParser().parseFromString(svg, "image/svg+xml");
      const count = (kind) =>
        d.querySelectorAll('[data-export="' + kind + '"]').length;
      return {
        nodes: Array.from(d.querySelectorAll(".ai-mindmap-node"), (n) =>
          n.getAttribute("aria-label"),
        ).sort(),
        edges: count("edge"),
        badges: count("badge"),
        root: count("root-box"),
        size: ["width", "height"].map((k) =>
          Number(d.documentElement.getAttribute(k)),
        ),
      };
    },
    fs.readFileSync(prefix + ".svg", "utf8"),
  );
  assert.deepEqual(report.geometry.nodes, all);
  assert.equal(report.geometry.edges, 119);
  assert.equal(report.geometry.badges, 1);
  assert.equal(report.geometry.root, 1);
  const png = await loadImage(prefix + ".png");
  assert.deepEqual(
    [png.width, png.height],
    report.geometry.size.map((x) => x * 2),
  );
  const ctx = createCanvas(png.width, png.height).getContext("2d");
  ctx.drawImage(png, 0, 0);
  const data = ctx.getImageData(0, 0, png.width, png.height).data;
  let orange = 0,
    blue = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i] === 232 && data[i + 1] === 102 && data[i + 2] === 63) orange++;
    if (data[i] === 15 && data[i + 1] === 127 && data[i + 2] === 255) blue++;
  }
  assert(orange > 1000 && blue > 50);
  report.png = { orange, blue, width: png.width, height: png.height };
  const end = await p.evaluate(() => window.mapCheck());
  assert(end.unchanged && !end.undo && !end.redo);
  return report;
}
async function main() {
  console.log(out);
  const before = await sample();
  fs.writeFileSync(out + "/input.docx", before);
  const { files, meta } = await build();
  const own = await localFiles(files["index.html"]);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const report = {
    source: meta.rev,
    browser: browser.version(),
    input,
    docx: sha(before),
  };
  try {
    for (const side of ["up", "local"]) {
      const local = side === "local",
        f = local ? own : files;
      const js = f["main.js"];
      const hook =
        "\nwindow.mapApi={executeTool,createRoot:import_client.createRoot,createElement:import_react.createElement,MindMapCard,navigateToBlock};";
      const r = { js: sha(js), css: sha(f["main.css"]), hook };
      await render(
        browser,
        { ...f, "main.js": Buffer.concat([js, Buffer.from(hook)]) },
        local,
        before,
        "mind",
        {
          ready: ".doc-page[contenteditable=true] p",
          height: 900,
          inspect: async (p, m) => {
            r.openMs = m.visibleMs;
            Object.assign(r, await exercise(p, out + "/" + side));
          },
        },
      );
      r.after = sha(
        fs.readFileSync(out + (local ? "/mind.docx" : "/input.docx")),
      );
      assert.equal(r.after, report.docx);
      console.log(side, r.renderMs, r.download, r.png);
      report[side] = r;
    }
    for (const k of [
      "output",
      "tree",
      "selection",
      "geometry",
      "png",
      "live",
      "mapHash",
      "collapsedHash",
    ])
      assert.deepEqual(report.local[k], report.up[k]);
    for (const k of ["svg", "png"])
      assert.equal(report.local.download[k].sha, report.up.download[k].sha);
  } finally {
    fs.writeFileSync(out + "/mind.json", JSON.stringify(report, null, 2));
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
