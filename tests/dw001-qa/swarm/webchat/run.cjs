// Real offscreen Electron, existing unselected DOCX. Model and DDG responses are fixtures.
"use strict";
const fs = require("node:fs");
const p = require("node:path");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { compileFunction } = require("node:vm");
const tests = p.resolve(__dirname, "../../..");
const sha = (f) =>
  createHash("sha256").update(fs.readFileSync(f)).digest("hex");
function load(file, hash, fn) {
  assert.equal(sha(file), hash);
  return compileFunction(
    fn(fs.readFileSync(file, "utf8")),
    ["require", "__dirname", "__filename"],
    { filename: file },
  )(require, p.dirname(file), file);
}

// This runs inside the isolated test guard. Never forward the search request.
function intercept(query, html) {
  if (role !== "agent") return;
  const assert = require("node:assert/strict");
  const guarded = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (url !== "https://html.duckduckgo.com/html/") return guarded(url, init);
    log("fixtureSearch", { url, method: init.method, body: init.body });
    assert.equal(init.method, "POST");
    assert.equal(init.body, new URLSearchParams({ q: query }).toString());
    return new Response(html);
  };
}

async function run() {
  const test = require("../webdesk/cases.cjs")[0];
  const { html } = require("../webdesk/fixture.cjs");
  const provider = require("../webdesk/provider.cjs");
  const integration = p.resolve(tests, "../../integration");
  const fixture = p.join(integration, ".tmp/trycases/run-mIPXIS/seed.docx");
  assert.equal(
    sha(fixture),
    "15ca7e7ad6c2f70620a1e75dbccec4052730e4a5a3da5e2bd1c5160d2b9af610",
  );
  const before = fs.readFileSync(fixture);
  const cwd = process.cwd();
  let up;
  try {
    // The read-only upstream object store is attached to the integration tree.
    process.chdir(integration);
    up = await provider.webSearch(test.args.query, test.args.maxResults);
  } finally {
    process.chdir(cwd);
  }
  const expected = up.results
    .map(
      ({ title, url, snippet }, i) =>
        i + 1 + ". " + title + "\n   " + url + "\n   " + snippet,
    )
    .join("\n");
  await test.verify({
    before,
    after: fs.readFileSync(fixture),
    output: expected,
    side: "up",
  });
  const stub =
    "\n;(" +
    intercept.toString() +
    ")(" +
    JSON.stringify(test.args.query) +
    "," +
    JSON.stringify(html) +
    ")\n";
  const start = load(
    p.join(tests, "dw001-mx/loopback.cjs"),
    "14d0dbb541725b8c416c1181b0d264ace6cf0389b1d566c689af92c44295ced1",
    (src) =>
      src
        .replace(
          "const fixtureHash=fixtures[fixture]",
          "const fixtureHash=" + JSON.stringify(sha(fixture)),
        )
        .replace(
          /const source = fs.readFileSync\(path\.join.+/,
          "const source=fs.readFileSync(" + JSON.stringify(fixture) + ")",
        )
        .replace(
          /const basePrompt = .+/,
          "const basePrompt = " + JSON.stringify("DW001-R8 " + test.prompt),
        )
        .replace(
          /const steps = [\s\S]*?let objectId/,
          "const steps = " +
            JSON.stringify([["WebSearch", test.args]]) +
            "\n  let objectId",
        )
        .replace(
          "const messages = body.messages",
          "audit('catalog',{names})\n    const messages = body.messages",
        )
        .replace(
          "const info = summarize(r.content,layout)",
          "audit('actual',{content:r.content})\n      const info = summarize(r.content,layout)",
        )
        .replace("module.exports={start}", "return start"),
  );
  const scenario = fs
    .readFileSync(p.join(__dirname, "../gendesk/scenario.txt"), "utf8")
    .replace(
      "await shot('result')",
      [
        "assert(await read('document.body.innerText.includes(\"本地固定序列已停止\")'))",
        "await click('.ns-step > div')",
        "await wait(300)",
        "await shot('result')",
      ].join("\n"),
    );
  const desktop = load(
    p.join(__dirname, "../desktop/run.cjs"),
    "cb806b07571fcad747f5f952ab7629d7220a248ee7e1b009e282af3900150376",
    (src) =>
      src
        .slice(0, src.indexOf("async function verifyDocx"))
        .replace(
          '"../integration/out"',
          process.argv.includes("--own-build")
            ? '"out"'
            : '"../integration/out"',
        )
        .replace(
          "if (i === 1)",
          [
            "if (i === 2) {",
            ' const start = js.indexOf("await choose(18,")',
            ' const end = js.lastIndexOf("}catch(e){await shot")',
            " assert(start>0 && end>start)",
            " js = js.slice(0,start)+" +
              JSON.stringify(scenario) +
              "+js.slice(end)",
            "}",
            "if (i === 1) js += " + JSON.stringify(stub),
            "if (i === 1)",
          ].join("\n"),
        ) + "return {copyBundle,launch,lines,put}",
  );
  const handle = await start("read");
  try {
    const dir = handle.dir;
    console.log(dir);
    desktop.copyBundle(dir, false);
    const pass = await desktop.launch(dir, false);
    const events = desktop.lines(dir, "events.jsonl");
    const main = desktop.lines(dir, "main.jsonl");
    const shown = JSON.parse(
      fs.readFileSync(p.join(dir, "result.json"), "utf8"),
    ).visible;
    const agent = desktop.lines(dir, "agent.jsonl");
    assert(
      events.some((e) => e.kind === "catalog" && e.names.includes("WebSearch")),
    );
    assert(!events.some((e) => e.kind === "rejected"));
    const issued = events.filter((e) => e.kind === "issued");
    const receipts = events.filter((e) => e.kind === "receipt");
    assert.deepEqual(
      issued.map((e) => e.name),
      ["WebSearch"],
    );
    assert.deepEqual(issued[0].args, test.args);
    assert.deepEqual(
      receipts.map((e) => e.toolCallId),
      [issued[0].toolCallId],
    );
    assert(events.some((e) => e.kind === "stop" && e.reason === "single-call"));
    assert(
      !main.some((e) => ["mcp", "writeAudit", "blocked"].includes(e.event)),
    );
    assert(!agent.some((e) => e.event === "writeAudit"));
    // The guard rejects the app startup git probe before the chat request.
    for (const e of agent.filter((e) => e.event === "blocked")) {
      assert(
        e.what === "child.execFile" &&
          e.program === "git" &&
          e.time < issued[0].at,
      );
    }
    assert.deepEqual(
      main.filter((e) => e.event === "sent").map((e) => e.anchor),
      [[null, null]],
    );
    assert(!main.some((e) => e.event === "ipc" && /approval/i.test(e.channel)));
    assert.equal(agent.filter((e) => e.event === "fixtureSearch").length, 1);
    const actual = events.filter((e) => e.kind === "actual");
    assert.equal(actual.length, 1);
    assert.equal(sha(handle.filePath), handle.fixtureHash);
    const guidance =
      "\n\n[Guidance: In your next response, briefly explain what you discovered from the output above and your next planned step before executing any further tools.]";
    const output = actual[0].content.endsWith(guidance)
      ? actual[0].content.slice(0, -guidance.length)
      : actual[0].content;
    // Keep the generic tool's heading and no-snippet layout in both UI and model.
    // The pinned provider has empty snippets. Compare every ranked title and URL.
    const report = {
      manifest: sha(p.join(dir, "inputs.json")),
      document: sha(handle.filePath),
      tool: issued[0].name,
      toolCallId: issued[0].toolCallId,
      elapsedMs: receipts[0].elapsedMs,
      output,
      up,
      automatic: true,
      dirty: pass.dirty,
    };
    console.log(report);
    const prefix =
      'Web search results for "' +
      test.args.query +
      '" (' +
      up.results.length +
      "):\n\n";
    assert(output.startsWith(prefix));
    assert(up.results.every((r) => r.snippet === ""));
    assert.equal(
      output.slice(prefix.length),
      expected.replaceAll("\n   \n", "\n").trimEnd(),
    );
    assert(shown.includes("WebSearch • 已完成"));
    assert(shown.includes(output));
    desktop.put(p.join(dir, "verified-webchat.json"), report);
  } finally {
    handle.close();
  }
}
run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
