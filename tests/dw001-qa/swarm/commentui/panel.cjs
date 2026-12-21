// Mount the real comments panel and its App state hooks, editor extension
// and review callbacks. This is not the full Electron shell.
const { chromium } = require("playwright");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { transformSync } = require("esbuild");
const { bundle } = require("../../paired-tools.cjs");

function extra(r) {
  const app = fs.readFileSync(r + "/App.tsx", "utf8");
  const hooks = app.slice(
    app.indexOf("const [comments, setCommentsState]"),
    app.indexOf("const [watermark, setWatermark]"),
  );
  assert.ok(hooks.includes("commentsLiveRef"));
  return transformSync(
    "import {useRef,useCallback,useState, createElement} from 'react';" +
      "import {flushSync} from 'react-dom'; import {createRoot} from 'react-dom/client';" +
      "import {CommentsPanel} from './" +
      r +
      "/components/CommentsPanel';" +
      "export {LayoutUndoExtension} from './" +
      r +
      "/editor/layout-undo-extension';" +
      "export {commentAnchors} from './" +
      r +
      "/editor/comments';" +
      "export {EditorState} from '@tiptap/pm/state';" +
      "export {addCommentAt,replyToComment,resolveComment,deleteComment,editComment} from './" +
      r +
      "/review-actions';" +
      "export {pmDocToSavePlan,blocksToPmDoc} from './" +
      r +
      "/editor/convert';" +
      "export {buildBlankDocx,parseDocx,saveDocx} from '@genoffice/docx-engine';" +
      "export {flushSync,createRoot,createElement}; export function Panel({ctx}){" +
      hooks +
      "Object.assign(ctx,{setComments,setCommentsDirty,commentsDirty});" +
      "Object.defineProperty(ctx,'comments',{get:()=>commentsLiveRef.current,configurable:true});" +
      "return createElement(CommentsPanel,{editor:ctx.editor, comments,docNode:ctx.editor.state.doc,composing:false})}",
    { loader: "ts", format: "esm" },
  ).code;
}
async function exercise() {
  const a = window.app;
  const original = await a.parseDocx(await a.buildBlankDocx());
  const editor = new a.Editor({
    extensions: [...a.editorExtensions, a.LayoutUndoExtension],
    content: {
      type: "doc",
      content: [
        {
          type: "docParagraph",
          content: [{ type: "text", text: "Left Target Right" }],
        },
      ],
    },
  });
  const ctx = { editor, dirtyRef: { current: false }, setStatus() {} };
  const el = document.body.appendChild(document.createElement("section"));
  const root = a.createRoot(el);
  const render = () =>
    a.flushSync(() => root.render(a.createElement(a.Panel, { ctx })));
  render();
  const evidence = [];
  async function action(name, fn, save = false) {
    let ok;
    a.flushSync(() => {
      ok = fn();
    });
    render();
    const anchors = a.commentAnchors(editor.state.doc).map((x) => x.id);
    const state = {
      name,
      ok,
      anchors,
      comments: ctx.comments.map((x) => [x.id, x.text, !!x.done]),
      panel: [...el.querySelectorAll(".comment-text")].map((n) => n.innerText),
      dirty: ctx.commentsDirty,
      body: editor.state.doc.textContent,
      history: editor.can().undo(),
      redo: editor.can().redo(),
    };
    if (save) {
      const plan = a.pmDocToSavePlan(editor.getJSON(), original.blocks);
      const data = await a.saveDocx(original, plan.saveBlocks, {
        comments: ctx.comments,
      });
      const reopened = await a.parseDocx(data);
      const ed = new a.Editor({
        extensions: a.editorExtensions,
        content: a.blocksToPmDoc(reopened.blocks),
      });
      state.saved = {
        body: ed.state.doc.textContent,
        anchors: a.commentAnchors(ed.state.doc).map((x) => x.id),
        comments: reopened.comments.map((x) => [x.id, x.text, !!x.done]),
      };
      ed.destroy();
    }
    evidence.push(state);
  }
  const add = () => a.addCommentAt(ctx, { from: 6, to: 12 }, "Question", "QA");
  const reply = () => a.replyToComment(ctx, "1", "Answer", "QA");
  const undo = () => editor.commands.undo();
  const redo = () => editor.commands.redo();
  try {
    editor.setEditable(false);
    await action("denied", add);
    editor.setEditable(true);
    await action("add", add);
    await action("undoAdd", undo, true);
    await action("redoAdd", redo, true);
    await action("reply", reply);
    await action("undoReply", undo, true);
    await action("redoReply", redo, true);
    await action("resolve", () => a.resolveComment(ctx, "1", true));
    await action("undoResolve", undo, true);
    await action("redoResolve", redo, true);
    await action("delete", () => a.deleteComment(ctx, "1"));
    await action("undoDelete", undo, true);
    await action("redoDelete", redo, true);
    await action("undoDeleteAgain", undo);
    editor.setEditable(false);
    await action("deniedThread", () => [
      reply(),
      a.resolveComment(ctx, "1", false),
      a.deleteComment(ctx, "1"),
    ]);
    editor.setEditable(true);
    await action("release", () => {
      const { schema, plugins } = editor.state;
      const doc = schema.nodes.doc.createAndFill(
        null,
        schema.nodes.docParagraph.createAndFill(),
      );
      editor.view.updateState(a.EditorState.create({ schema, plugins, doc }));
      return editor.commands.undo();
    });
    // Loading another document provides a new empty comments list in file-actions.
    await action("otherDocument", () => {
      ctx.setComments([]);
      ctx.setCommentsDirty(false);
      return editor.commands.redo();
    });
    return evidence;
  } finally {
    root.unmount();
    editor.destroy();
  }
}
async function main() {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await browser.newPage({ locale: "zh-CN", offline: true });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/*", (route) => {
      errors.push(route.request().url());
      return route.abort();
    });
    await page.addScriptTag({ content: await bundle(true, extra) });
    const data = await page.evaluate(exercise);
    fs.mkdirSync(".tmp/commentui", { recursive: true });
    const path = fs.mkdtempSync(".tmp/commentui/panel-");
    console.log(path);
    fs.writeFileSync(
      path + "/panel.json",
      JSON.stringify({ errors, data }, null, 2),
    );
    console.table(
      data.map((x) => ({
        name: x.name,
        marks: x.anchors.length,
        metadata: x.comments.length,
        panel: x.panel.length,
        saved: x.saved?.comments.length,
      })),
    );
    assert.deepEqual(errors, []);
    const expected = [0, 1, 0, 1, 2, 1, 2, 2, 2, 2, 0, 2, 0, 2, 2, 2, 0];
    for (const [i, row] of data.entries()) {
      assert.equal(row.comments.length, expected[i], row.name);
      assert.equal(
        row.anchors.length,
        row.name === "release" ? 0 : expected[i],
        row.name,
      );
      assert.equal(row.body, i >= 15 ? "" : "Left Target Right");
      if (row.saved)
        assert.deepEqual(
          row.saved,
          { body: row.body, anchors: row.anchors, comments: row.comments },
          row.name,
        );
    }
    assert.deepEqual(data[2].panel, []);
    assert.deepEqual(data[3].panel, ["Question"]);
    assert.deepEqual(
      data[7].comments.map((x) => x[2]),
      [true, true],
    );
    assert.deepEqual(
      data[8].comments.map((x) => x[2]),
      [false, false],
    );
    assert.deepEqual(
      data[9].comments.map((x) => x[2]),
      [true, true],
    );
    assert.equal(data[0].history, false);
    assert.equal(data[0].dirty, false);
    assert.deepEqual(data[14].ok, [false, false, false]);
    assert.deepEqual(data[14].comments, data[13].comments);
    assert.equal(data[15].ok, false);
    assert.equal(data[15].history, false);
    assert.equal(data[15].redo, false);
    assert.equal(data.at(-1).history, false);
    assert.equal(data.at(-1).redo, false);
    assert.equal(data.at(-1).ok, false);
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
