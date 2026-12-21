// Synthetic files only. Test-only entry into the active panel skill, no model transport or production API.
const fs = require("node:fs"),
  assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { localFiles, render, out } = require("../vtable/run.cjs");
const { sha } = require("../updesk/build.cjs");
const fixture = process.argv[2];
const turn = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
const write = turn.calls.some((c) => c.name === "docx_apply_ops");
const plugin = {
  name: "synthetic-docs-panel",
  setup(build) {
    build.onLoad({ filter: /[\\/]word[\\/]App\.tsx$/ }, ({ path }) => {
      const src = fs.readFileSync(path, "utf8");
      const mark = "mcpAiAccessRef.current = {";
      assert(src.includes(mark));
      return {
        loader: "tsx",
        contents:
          'import { createDocsSkill as qaSkill } from "./ai/docs-skill"\n' +
          src.replace(
            mark,
            "window.__qaSkill=()=>qaSkill(()=>editor,()=>({bullet:null,ordered:null}),undefined,()=>aiCommentsAccess,()=>aiHfAccess,()=>false,undefined,()=>aiPageSetupAccess,()=>aiDocExtras,()=>aiNotesAccess);\n" +
              mark,
          ),
      };
    });
  },
};
async function main() {
  const bytes = fs.readFileSync(fixture);
  const html = fs
    .readFileSync("src/renderer/src/components/word/index.html", "utf8")
    .replace("</head>", '<link rel="stylesheet" href="./main.css"></head>');
  const files = await localFiles(Buffer.from(html), [plugin]);
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  console.log("Evidence", out);
  const results = [];
  async function run(page) {
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(2000);
    for (const { name, args } of turn.calls) {
      assert(
        [
          "docx_read_comments",
          "docx_read_notes",
          "docx_read_revisions",
          "docx_get_context",
          "docx_list_styles",
          "docx_read_blocks",
          "docx_apply_ops",
        ].includes(name),
      );
      if (name === "docx_apply_ops")
        assert.deepEqual(args, { ops: [{ op: "updateFields", scope: "TOC" }] });
      const r = await page.evaluate(
        async ({ name, args }) => {
          const panel = window.__qaSkill();
          const context = panel.buildContext();
          const before = performance.now();
          const res = await panel.executeTool(
            {
              id: crypto.randomUUID(),
              name:
                name === "docx_get_context"
                  ? "get_document_context"
                  : name.slice(5),
              input: args,
            },
            new AbortController().signal,
          );
          return {
            name,
            ms: performance.now() - before,
            contextLength: context.length,
            output: res.output,
            error: res.isError,
            changed: res.mutated,
          };
        },
        { name, args },
      );
      console.log(r.name, r.ms, r.error, r.changed, r.output?.slice(0, 90));
      results.push(r);
      fs.writeFileSync(out + "/panel.json", JSON.stringify(results, null, 2));
      assert(!r.error, r.output);
      if (name === "docx_apply_ops") assert.equal(r.changed, true);
      else assert(!r.changed);
    }
  }
  try {
    await render(browser, files, true, bytes, "panel", {
      ready: ".doc-page[contenteditable=true]",
      [write ? "edit" : "inspect"]: run,
    });
    assert.equal(sha(bytes), sha(fs.readFileSync(fixture)));
    assert.equal(
      write,
      sha(bytes) !== sha(fs.readFileSync(out + "/panel.docx")),
    );
    console.log("Saved", write, sha(fs.readFileSync(out + "/panel.docx")));
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
