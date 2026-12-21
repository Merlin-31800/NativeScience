// Real Chromium editor, review actions and DOCX engine. The state adapter is
// synchronous. No React, chat approval, external requests or Electron IPC.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { chromium } = require("playwright");
const JSZip = require("jszip");
const { bundle } = require("../../paired-tools.cjs");
const sha = (data) => createHash("sha256").update(data).digest("hex");
const extra = (r) =>
  (r.startsWith("src/")
    ? "export {LayoutUndoExtension} from './" +
      r +
      "/editor/layout-undo-extension';"
    : "") +
  "export {addCommentAt,replyToComment,resolveComment} from './" +
  r +
  "/review-actions';" +
  "export {pmDocToSavePlan,blocksToPmDoc} from './" +
  r +
  "/editor/convert';" +
  "export {commentAnchors} from './" +
  r +
  "/editor/comments';" +
  "export {buildBlankDocx,parseDocx,saveDocx} from '@genoffice/docx-engine';";

async function seed() {
  const a = window.app;
  const original = await a.parseDocx(await a.buildBlankDocx());
  const p = (text) => ({
    type: "docParagraph",
    content: [{ type: "text", text }],
  });
  const plan = a.pmDocToSavePlan(
    { type: "doc", content: [p("Twin"), p("Twin Twin"), p("Last")] },
    original.blocks,
  );
  return Array.from(await a.saveDocx(original, plan.saveBlocks));
}

async function run(bytes) {
  const a = window.app;
  const parsed = await a.parseDocx(new Uint8Array(bytes));
  const extensions = a.LayoutUndoExtension
    ? [...a.editorExtensions, a.LayoutUndoExtension]
    : a.editorExtensions;
  const editor = new a.Editor({
    extensions,
    content: a.blocksToPmDoc(parsed.blocks),
  });
  const ctx = {
    editor,
    comments: [],
    dirtyRef: { current: false },
    setStatus() {},
    setComments(fn) {
      ctx.comments = typeof fn === "function" ? fn(ctx.comments) : fn;
    },
    setCommentsDirty(dirty) {
      ctx.dirty = dirty;
    },
  };
  const access = {
    list: () => ctx.comments,
    add: (range, body) => a.addCommentAt(ctx, range, body, "Tester"),
    reply: (id, body) => a.replyToComment(ctx, id, body, "Tester"),
    resolve: (id) => {
      if (!ctx.comments.some((c) => c.id === id)) return false;
      a.resolveComment(ctx, id, true);
      return true;
    },
  };
  const call = (name, input) =>
    a.executeTool(
      editor,
      { name, input },
      {},
      undefined,
      undefined,
      null,
      access,
    );
  const snapshot = (ed = editor, comments = ctx.comments) => ({
    anchors: a
      .commentAnchors(ed.state.doc)
      .map(({ id, from, to }) => [
        id,
        from,
        to,
        ed.state.doc.textBetween(from, to),
      ]),
    threads: comments.map((c) => [c.id, c.parentId ?? "", c.text, !!c.done]),
    text: ed.state.doc.textContent,
  });
  const ms = {};
  const timed = async (name, fn) => {
    const t = performance.now();
    const value = await fn();
    ms[name] = performance.now() - t;
    return value;
  };
  try {
    const rows = [];
    for (const [name, input] of [
      [
        "add_comment",
        { blockIndex: 1, text: "Twin", occurrence: 2, comment: "Only second" },
      ],
      ["reply_comment", { parentId: "1", text: "Follow up" }],
    ]) {
      const result = await timed(name, () => call(name, input));
      const applied = snapshot();
      if (!editor.commands.undo()) throw Error("no undo for " + name);
      const undone = snapshot();
      if (!editor.commands.redo()) throw Error("no redo for " + name);
      rows.push({ result, applied, undone, redone: snapshot() });
    }
    const resolved = await timed("resolve_comment", () =>
      call("resolve_comment", { id: "2" }),
    );
    const final = snapshot();
    const saved = await timed("save", () => {
      const plan = a.pmDocToSavePlan(editor.getJSON(), parsed.blocks);
      return a.saveDocx(parsed, plan.saveBlocks, { comments: ctx.comments });
    });
    const reopened = await timed("reopen", async () => {
      const doc = await a.parseDocx(saved);
      const fresh = new a.Editor({
        extensions: a.editorExtensions,
        content: a.blocksToPmDoc(doc.blocks),
      });
      try {
        return snapshot(fresh, doc.comments);
      } finally {
        fresh.destroy();
      }
    });
    const hidden = [];
    for (const input of [{ text: "AB" }, {}, { text: "B" }, { text: "A" }]) {
      const del = { type: "del", attrs: { author: "Prior" } };
      const text = (text, marks = []) => ({ type: "text", text, marks });
      editor.commands.setContent({
        type: "doc",
        content: [
          {
            type: "docParagraph",
            content: [text("A"), text("hidden", [del]), text("B")],
          },
        ],
      });
      ctx.comments = [];
      ctx.dirty = ctx.dirtyRef.current = false;
      const refreshed = await call("get_document_context", {});
      if (refreshed.isError) throw Error(refreshed.output);
      const before = JSON.stringify(editor.getJSON());
      const result = await call("add_comment", {
        blockIndex: 0,
        comment: "Check",
        ...input,
      });
      hidden.push({
        input,
        result,
        unchanged: before === JSON.stringify(editor.getJSON()),
        dirty: ctx.dirty,
        after: snapshot(),
      });
    }
    return {
      rows,
      resolved,
      final,
      reopened,
      hidden,
      saved: Array.from(saved),
      ms,
    };
  } finally {
    editor.destroy();
  }
}
async function main() {
  fs.mkdirSync(".tmp/commentui", { recursive: true });
  const out = fs.mkdtempSync(".tmp/commentui/ui-");
  console.log(out);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const report = { browser: browser.version(), errors: [], sides: [] };
  const pages = [];
  try {
    for (const local of [false, true]) {
      const code = await bundle(local, extra);
      const page = await browser.newPage({ locale: "zh-CN", offline: true });
      page.on("pageerror", (e) => report.errors.push(e.message));
      await page.route("**/*", (route) => {
        report.errors.push(route.request().url());
        return route.abort();
      });
      await page.route(
        "https://fixture.invalid/",
        (route) =>
          route.fulfill({
            body: '<!doctype html><html lang="zh-CN"><body></body></html>',
            contentType: "text/html",
            headers: {
              "Cross-Origin-Opener-Policy": "same-origin",
              "Cross-Origin-Embedder-Policy": "require-corp",
            },
          }),
        { times: 1 },
      );
      await page.goto("https://fixture.invalid/");
      await page.addScriptTag({ content: code });
      pages.push(page);
      report.sides.push({ local, bundle: sha(code), warm: [] });
    }
    const bytes = await pages[0].evaluate(seed);
    fs.writeFileSync(out + "/seed.docx", Buffer.from(bytes));
    report.input = sha(Buffer.from(bytes));
    for (let i = 0; i <= 6; i++) {
      for (const id of i % 2 ? [1, 0] : [0, 1]) {
        const { saved, ms, ...rest } = await pages[id].evaluate(run, bytes);
        const side = report.sides[id];
        if (!i) {
          fs.writeFileSync(
            out + (id ? "/local.docx" : "/up.docx"),
            Buffer.from(saved),
          );
          const zip = await JSZip.loadAsync(Buffer.from(saved), {
            checkCRC32: true,
          });
          const xml = await zip.file("word/document.xml").async("string");
          const markers = {};
          for (const tag of [
            "commentRangeStart",
            "commentRangeEnd",
            "commentReference",
          ])
            markers[tag] = Array.from(
              xml.matchAll(
                new RegExp("<w:" + tag + '\\b[^>]*?w:id="(\\d+)"', "g"),
              ),
              (m) => m[1],
            ).sort();
          Object.assign(side, {
            result: rest,
            first: ms,
            markers,
            sha: sha(Buffer.from(saved)),
          });
        } else {
          assert.deepEqual(rest, side.result);
          side.warm.push(ms);
        }
      }
    }
    for (const side of report.sides) {
      side.medianMs = {};
      for (const key of Object.keys(side.first)) {
        const samples = side.warm.map((row) => row[key]).sort((a, b) => a - b);
        side.medianMs[key] = Number(((samples[2] + samples[3]) / 2).toFixed(4));
      }
    }
    fs.writeFileSync(out + "/report.json", JSON.stringify(report, null, 2));
    console.table(report.sides.map((s) => s.medianMs));
    assert.deepEqual(report.errors, []);
    for (const { result, markers } of report.sides) {
      for (const ids of Object.values(markers))
        assert.deepEqual(ids, ["1", "2"]);
      for (const row of result.rows) {
        assert.ok(!row.result.isError);
        assert.deepEqual(row.applied, row.redone);
      }
      assert.deepEqual(result.rows[0].undone.anchors, []);
      assert.deepEqual(
        result.rows[1].undone.anchors,
        result.rows[0].applied.anchors,
      );
      assert.ok(!result.resolved.isError);
      assert.deepEqual(result.final, {
        text: "TwinTwin TwinLast",
        threads: [
          ["1", "", "Only second", true],
          ["2", "1", "Follow up", true],
        ],
        anchors: [
          ["1", 12, 16, "Twin"],
          ["2", 12, 16, "Twin"],
        ],
      });
      assert.deepEqual(result.reopened, result.final);
      for (const row of result.hidden.slice(2)) {
        assert.ok(!row.result.isError);
        assert.equal(row.after.anchors[0][3], row.input.text);
      }
    }
    const [up, local] = report.sides.map((s) => s.result);
    for (const key of ["resolved", "final", "reopened"])
      assert.deepEqual(local[key], up[key]);
    for (const [i, row] of local.rows.entries()) {
      for (const key of ["result", "applied", "redone"])
        assert.deepEqual(row[key], up.rows[i][key]);
      assert.deepEqual(
        row.undone.threads,
        i === 0 ? [] : local.rows[0].applied.threads,
      );
    }
    for (const row of up.hidden.slice(0, 2))
      assert.equal(row.after.anchors[0][3], "AhiddenB");
    for (const row of local.hidden.slice(0, 2)) {
      assert.equal(row.result.isError, true);
      assert.match(row.result.output, /pending deletion/);
      assert.equal(row.unchanged, true);
      assert.equal(row.dirty, false);
      assert.deepEqual(row.after.threads, []);
    }
    console.log(
      "Metadata count after undo (minimal upstream / local desktop extension):",
      report.sides.map((s) =>
        s.result.rows.map((r) => r.undone.threads.length),
      ),
    );
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
