// node tests/dw001-qa/swarm/contextui/run.cjs
// Offline live editors, independent HTML oracle. No approval, model or filesystem transport.
const fs = require("node:fs");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { chromium } = require("playwright");
const { bundle } = require("../../paired-tools.cjs");
const hash = (x) => createHash("sha256").update(x).digest("hex");
const text = (text) => ({ type: "text", text });
const para = (...content) => ({ type: "docParagraph", content });
const image = (attrs, marks) => ({
  type: "docInlineImage",
  attrs: {
    dataUrl:
      "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
    xml: "<private>never-export</private>",
    widthPx: 8,
    heightPx: 8,
    ...attrs,
  },
  marks,
});
const filler = "文".repeat(23992);
const prefix = "preview".repeat(12);
const seed = Array.from({ length: 1024 }, (_, i) =>
  para(text("段落" + i + " test ".repeat(12))),
);
seed[0] = para(
  text(prefix),
  image(),
  image({ rule: { width: 2 } }),
  image({}, [{ type: "del" }]),
  image(),
);
seed[1] = para(image());
seed[2] = {
  type: "docProtected",
  attrs: { blockType: "image", imageDataUrl: image().attrs.dataUrl },
};
seed[3] = para(text("unseen"), image());
seed[3].attrs = { blockRevision: { kind: "del" } };
seed[510] = para(text(filler));
seed[511] = para(text(filler + "x"));
seed[512] = para(text(filler + "x"), image(), text("A & B"), image());
seed[1023] = para(text("last"), image());
const context = { name: "get_document_context", input: {} };
const read = (
  startBlockIndex,
  endBlockIndex = startBlockIndex,
  offset = 0,
) => ({
  name: "read_blocks",
  input: { startBlockIndex, endBlockIndex, offset },
});
const cases = {
  overview: context,
  images: read(0, 1),
  removed: read(3),
  below: read(510),
  exact: read(511),
  split: read(512),
  resume: read(512, 512, 24000),
  overrun: read(511, 511, 24000),
  tail: read(1023),
};
function install({ seed, cases }) {
  const {
    Editor,
    editorExtensions,
    executeTool,
    navigateToBlock,
    parseDocNavHref,
    undoDepth,
    redoDepth,
  } = window.app;
  const host = document.body.appendChild(document.createElement("div"));
  const ed = new Editor({
    element: host,
    extensions: editorExtensions,
    content: { type: "doc", content: seed },
  });
  const run = (req) => executeTool(ed, req, { ordered: null, bullet: null });
  navigateToBlock(ed, parseDocNavHref("docnav://block/512"));
  const snapshot = () =>
    JSON.stringify([
      ed.getJSON(),
      ed.state.selection.toJSON(),
      undoDepth(ed.state),
      redoDepth(ed.state),
    ]);
  let before = snapshot();
  const results = Object.fromEntries(
    Object.entries(cases).map(([k, req]) => [k, run(req)]),
  );
  if (snapshot() !== before)
    throw Error("read changed content, selection or history");
  window.bench = () => {
    const samples = {};
    for (const name of ["overview", "split"]) {
      const req = cases[name];
      const batch = [];
      const start = performance.now();
      for (let i = 0; i < 8; i++) batch.push(run(req));
      samples[name] = (performance.now() - start) / batch.length;
      if (
        batch.some(
          (r) =>
            r.output !== results[name].output ||
            r.mutated !== false ||
            r.isError,
        )
      )
        throw Error("unstable " + name);
    }
    if (snapshot() !== before) throw Error("repeated read changed editor");
    return samples;
  };
  window.afterChange = () => {
    ed.view.dispatch(
      ed.state.tr.insert(
        0,
        ed.schema.nodes.docParagraph.create(null, ed.schema.text("new")),
      ),
    );
    before = snapshot();
    const overview = run(cases.overview);
    const shifted = run({
      name: "read_blocks",
      input: { startBlockIndex: 1024, endBlockIndex: 1024 },
    });
    if (snapshot() !== before) throw Error("shifted read changed editor");
    ed.destroy();
    return { after: overview, shifted };
  };
  return results;
}
function check(results) {
  for (const [key, result] of Object.entries(results)) {
    assert.equal(result.mutated, false, key);
    assert.equal(Boolean(result.isError), key === "overrun", key);
    assert.doesNotMatch(
      result.output,
      /data:image|never-export|base64|<private>/i,
    );
  }
  const output = (name) => results[name].output;
  assert.match(output("overview"), /The document has 1024 blocks/);
  assert.match(output("overview"), /blocks elided here/);
  assert.match(output("overview"), /Current selection: block 512/);
  assert.ok(
    output("overview").includes(
      "0|p|" +
        prefix.slice(0, 20) +
        "… (2 pictures — use analyze_media with blockIndex 0 and pictureIndex 0-1 to see them)",
    ),
  );
  assert.match(
    output("overview"),
    /1\|p\|\(1 picture, no text — use analyze_media with blockIndex 1 to see it\)/,
  );
  assert.match(output("overview"), /2\|[^\n]+\|\(picture, no text — /);
  assert.match(output("overview"), /3\|p\|\[tracked deletion\] unseen\n/);
  assert.match(output("overview"), /1023\|p\|last \(1 picture/);
  assert.equal(
    output("images"),
    "<p>" +
      prefix +
      '<img src="doc:0.0"><img src="doc:0.1"></p>\n<p><img src="doc:1.0"></p>',
  );
  assert.match(output("removed"), /pending tracked deletions/);
  assert.doesNotMatch(output("removed"), /unseen|doc:3\./);
  assert.equal(output("below"), "<p>" + filler + "</p>");
  assert.equal(output("exact"), "<p>" + filler + "x</p>");
  const whole =
    "<p>" + filler + 'x<img src="doc:512.0">A &amp; B<img src="doc:512.1"></p>';
  assert.equal(
    output("split"),
    whole.slice(0, 24000) +
      "\n…(truncated: " +
      whole.length +
      " characters in total, call read_blocks again with offset=24000 to continue)",
  );
  assert.equal(
    output("resume"),
    whole.slice(24000) +
      "\n(end of range: " +
      whole.length +
      " characters in total)",
  );
  assert.match(output("overrun"), /offset 24000 is beyond/);
  assert.equal(output("tail"), '<p>last<img src="doc:1023.0"></p>');
  assert.match(output("after"), /1025 blocks/);
  assert.match(output("after"), /Current selection: block 513/);
  assert.equal(output("shifted"), '<p>last<img src="doc:1024.0"></p>');
}
async function main() {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const pages = {};
  const report = {
    upstream: "0688a85052a5e9143e2f25c38c61b73fb4a9a026",
    browser: browser.version(),
    fixture: hash(JSON.stringify({ seed, cases })),
    script: hash(fs.readFileSync(__filename)),
    scope:
      "Editor and executeTool only. 2 warmups, 8 alternating batches of 8 calls in ms/call.",
    errors: [],
    sides: {},
  };
  try {
    for (const name of ["up", "local"]) {
      const code = await bundle(
        name === "local",
        (root) =>
          "export {undoDepth,redoDepth} from '@tiptap/pm/history';" +
          "export {navigateToBlock,parseDocNavHref} from './" +
          root +
          "/ai/doc-nav';",
      );
      const page = (pages[name] = await browser.newPage({
        offline: true,
        locale: "zh-CN",
      }));
      page.on("pageerror", (e) => report.errors.push(e.message));
      await page.route("**/*", (route) => {
        report.errors.push("network");
        return route.abort();
      });
      await page.route(
        "https://fixture.invalid/",
        (route) =>
          route.fulfill({
            contentType: "text/html",
            body: "<!doctype html><body></body>",
          }),
        { times: 1 },
      );
      await page.goto("https://fixture.invalid/");
      await page.addScriptTag({ content: code });
      const results = await page.evaluate(install, { seed, cases });
      report.sides[name] = { bundle: hash(code), results, batches: [] };
    }
    for (let i = 0; i < 10; i++) {
      for (const key of i % 2 ? ["up", "local"] : ["local", "up"]) {
        const values = await pages[key].evaluate(() => window.bench());
        if (i >= 2) report.sides[key].batches.push(values);
      }
    }
    for (const [name, side] of Object.entries(report.sides)) {
      Object.assign(
        side.results,
        await pages[name].evaluate(() => window.afterChange()),
      );
      side.median = {};
      for (const k of ["overview", "split"]) {
        const times = side.batches.map((x) => x[k]).sort((a, b) => a - b);
        side.median[k] = (times[3] + times[4]) / 2;
      }
      console.log(name, side.median);
    }
  } finally {
    await browser.close();
    fs.mkdirSync(".tmp/contextui", { recursive: true });
    const out = fs.mkdtempSync(".tmp/contextui/run-");
    fs.writeFileSync(out + "/report.json", JSON.stringify(report, null, 2));
    console.log(out);
  }
  assert.deepEqual(report.errors, []);
  check(report.sides.up.results);
  check(report.sides.local.results);
  assert.deepEqual(report.sides.local.results, report.sides.up.results);
  console.log("11/11 paired cases incl. one rejection");
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
