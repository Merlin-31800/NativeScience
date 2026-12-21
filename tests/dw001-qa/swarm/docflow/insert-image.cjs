// Run from the isolated checkout: node tests/dw001-qa/swarm/docflow/insert-image.cjs
// Docs skill, editor, history and OOXML engine. The web loader returns fixture bytes only.
const fs = require("node:fs");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { chromium } = require("playwright");
const { bundle } = require("../../paired-tools.cjs");
const hash = (data) => createHash("sha256").update(data).digest("hex");

function extra(r) {
  return (
    "export { createDocsSkill } from './" +
    r +
    "/ai/docs-skill';" +
    "export { blocksToPmDoc, pmDocToSavePlan } from './" +
    r +
    "/editor/convert';" +
    "export { buildBlankDocx, parseDocx, saveDocx } from '@genoffice/docx-engine';" +
    "export {undo,redo,undoDepth} from '@tiptap/pm/history';export {default as JSZip} from 'jszip';"
  );
}

async function fixture() {
  const canvas = document.createElement("canvas");
  canvas.width = 320;
  canvas.height = 160;
  canvas.getContext("2d").fillRect(0, 0, 220, 120);
  const input = await app.parseDocx(await app.buildBlankDocx());
  const doc = await app.saveDocx(
    input,
    ["Left", "Right"].map((s) => ({
      kind: "xml",
      xml: "<w:p><w:r><w:t>" + s + "</w:t></w:r></w:p>",
    })),
  );
  return {
    doc: Array.from(doc),
    png: canvas.toDataURL(),
    jpeg: canvas.toDataURL("image/jpeg"),
    gif: "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
  };
}

async function run({ seed, kind, id }) {
  const src = await app.parseDocx(Uint8Array.from(seed.doc));
  const element = document.body.appendChild(document.createElement("div"));
  const editor = new app.Editor({
    element,
    extensions: app.editorExtensions,
    content: app.blocksToPmDoc(src.blocks, src.sections),
  });
  const web = "https://fixture.invalid/a.png";
  let downloads = 0;
  window.desktop = {
    async fetchImage(url) {
      downloads++;
      if (url !== web) throw Error("Unexpected host request");
      return { base64: seed.png.split(",")[1] };
    },
  };
  try {
    const skill = app.createDocsSkill(
      () => editor,
      () => ({ bullet: null, ordered: null }),
    );
    if (!skill.tools.some((t) => t.name === "insert_image"))
      throw Error("missing tool");
    const urls = {
      web,
      jpeg: seed.jpeg,
      gif: seed.gif,
      mismatched: seed.png.replace("image/png", "image/jpeg"),
      bad: "data:image/png;base64,iVBORw0KGgoAAAAN",
      svg: "data:image/svg+xml;base64,PHN2Zy8+",
      file: "file:///forbidden.png",
      empty: "",
      nonString: [seed.png],
    };
    const input = {
      url: urls[kind] ?? seed.png,
      maxWidthPx: kind === "negative" ? -5 : 120,
    };
    editor.commands.setTextSelection(5);
    skill.buildContext();
    const before = editor.state.doc;
    const controller = new AbortController();
    const t = performance.now();
    const pending = skill.executeTool(
      { name: "insert_image", id, input },
      controller.signal,
    );
    if (kind === "cancel") controller.abort();
    if (kind === "moved") editor.commands.setTextSelection(1);
    if (kind === "readonly") editor.setEditable(false);
    if (kind === "edited") editor.commands.insertContent("x");
    const expected = editor.state.doc;
    const depth = app.undoDepth(editor.state);
    const result = await pending;
    const ms = performance.now() - t;
    if (result.isError) {
      if (
        !expected.eq(editor.state.doc) ||
        (!before.eq(expected) && kind !== "edited") ||
        depth !== app.undoDepth(editor.state) ||
        result.mutated
      )
        throw Error("Unexpected write on rejection");
      return { ms, downloads, error: result.output };
    }
    if (!result.mutated || before.eq(editor.state.doc))
      throw Error("No mutation");
    const after = editor.state.doc;
    if (
      !app.undo(editor.state, editor.view.dispatch) ||
      !before.eq(editor.state.doc) ||
      !app.redo(editor.state, editor.view.dispatch) ||
      !after.eq(editor.state.doc)
    )
      throw Error("History mismatch");
    const plan = app.pmDocToSavePlan(editor.getJSON(), src.blocks);
    const saveStart = performance.now();
    const data = await app.saveDocx(src, plan.saveBlocks, {
      newPictures: plan.newPictures,
    });
    const saveMs = performance.now() - saveStart;
    const zip = await app.JSZip.loadAsync(data);
    const xml = await zip.file("word/document.xml").async("string");
    const rels = await zip.file("word/_rels/document.xml.rels").async("string");
    const media = zip.file(/^word\/media\/[^/]+$/);
    const embed = /<a:blip\b[^>]*r:embed="([^"]+)"/.exec(xml)?.[1];
    if (
      media.length !== 1 ||
      !embed ||
      !rels.includes('Id="' + embed + '"') ||
      (await media[0].async("base64")) !==
        seed[kind === "web" ? "png" : kind].split(",")[1]
    )
      throw Error("Image relationship or bytes mismatch");
    if (
      !(
        xml.indexOf(">Left<") >= 0 &&
        xml.indexOf(">Left<") < xml.indexOf("<w:drawing>") &&
        xml.indexOf("<w:drawing>") < xml.indexOf(">Right<")
      )
    )
      throw Error("Wrong anchor");
    const reopenStart = performance.now();
    const reopened = await app.parseDocx(data);
    const reopenMs = performance.now() - reopenStart;
    const sizes = reopened.blocks
      .filter((b) => b.type === "image")
      .map((b) => [b.imageWidthPx, b.imageHeightPx]);
    return {
      ms,
      downloads,
      saveMs,
      reopenMs,
      sizes,
      output: result.output,
      xml,
      data: Array.from(data),
    };
  } finally {
    editor.destroy();
    element.remove();
  }
}

async function main() {
  fs.mkdirSync(".tmp/docflow", { recursive: true });
  const dir = fs.mkdtempSync(".tmp/docflow/run-");
  const chrome = await chromium.launch({ channel: "chrome", headless: true });
  const pages = {};
  const evidence = {
    chrome: chrome.version(),
    requests: [],
    bundles: {},
    cases: {},
  };
  try {
    for (const side of ["up", "local"]) {
      const code = await bundle(side === "local", extra);
      evidence.bundles[side] = hash(code);
      const page = (pages[side] = await chrome.newPage({
        offline: true,
        locale: "zh-CN",
      }));
      await page.route("**/*", (r) => {
        evidence.requests.push(r.request().url());
        return r.abort();
      });
      await page.route(
        "https://fixture.invalid/",
        (r) => r.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
        { times: 1 },
      );
      await page.goto("https://fixture.invalid/");
      await page.addScriptTag({ content: code });
    }
    const seed = await pages.up.evaluate(fixture);
    evidence.doc = hash(Buffer.from(seed.doc));
    evidence.png = hash(Buffer.from(seed.png.split(",")[1], "base64"));
    evidence.jpeg = hash(Buffer.from(seed.jpeg.split(",")[1], "base64"));
    fs.writeFileSync(dir + "/input.docx", Buffer.from(seed.doc));
    for (const kind of [
      "web",
      "png",
      "jpeg",
      "gif",
      "bad",
      "mismatched",
      "svg",
      "file",
      "empty",
      "nonString",
      "negative",
      "cancel",
      "readonly",
      "edited",
      "moved",
    ]) {
      const rows = (evidence.cases[kind] = { up: [], local: [] });
      for (let i = 0; i < (["web", "png"].includes(kind) ? 8 : 1); i++) {
        for (const side of i % 2 ? ["local", "up"] : ["up", "local"]) {
          const id = kind + "-" + i;
          const { xml, data, ...res } = await pages[side].evaluate(run, {
            seed,
            kind,
            id,
          });
          rows[side].push({ id, ...res, xml: xml && hash(xml) });
          const success =
            kind === "web" ||
            (side === "local" && ["png", "jpeg", "gif"].includes(kind));
          assert.equal(res.downloads, Number(kind === "web"));
          assert.equal(
            Boolean(res.error),
            !success,
            JSON.stringify({ kind, side, res }),
          );
          if (side === "local") {
            if (["readonly", "edited", "moved"].includes(kind))
              assert.equal(res.error, "STALE_RANGE");
            if (kind === "cancel")
              assert.match(res.error, /stopped by the user/);
            if (kind === "bad") assert.match(res.error, /could not be decoded/);
            if (kind === "mismatched")
              assert.equal(res.error, "invalid image data");
          }
          if (success) {
            assert.deepEqual(
              res.sizes,
              kind === "gif" ? [[1, 1]] : [[120, 60]],
            );
            assert.match(res.output, kind === "gif" ? /1×1/ : /120×60/);
            if (!i)
              fs.writeFileSync(
                dir + "/" + side + "-" + kind + ".docx",
                Buffer.from(data),
              );
          }
        }
        if (kind === "web" || kind === "png") {
          assert.equal(rows.local[i].output, evidence.cases.web.up[i].output);
          assert.equal(rows.local[i].xml, evidence.cases.web.up[i].xml);
        }
      }
      if (rows.up.length > 1) {
        for (const side of ["up", "local"]) {
          const times = rows[side]
            .slice(1)
            .map((x) => x.ms)
            .sort((a, b) => a - b);
          console.log(kind, side, "warm median ms", times[3]);
        }
      }
    }
    assert.deepEqual(evidence.requests, []);
    console.log("passed", dir);
  } finally {
    fs.writeFileSync(dir + "/report.json", JSON.stringify(evidence, null, 2));
    await chrome.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
