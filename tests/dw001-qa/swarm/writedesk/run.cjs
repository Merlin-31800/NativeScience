// Offline Electron test. Reuse the pinned desktop harness and loopback transport.
// Log the IPC command alongside existing metadata. Only provider replies are synthetic.
"use strict";
const fs = require("node:fs");
const p = require("node:path");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { compileFunction } = require("node:vm");
const tests = p.resolve(__dirname, "../../..");
const sha = (file) =>
  createHash("sha256").update(fs.readFileSync(file)).digest("hex");
function load(file, hash, transform) {
  assert.equal(sha(file), hash);
  const code = transform(fs.readFileSync(file, "utf8"));
  return compileFunction(code, ["require", "__dirname", "__filename"], {
    filename: file,
  })(require, p.dirname(file), file);
}
const [testCase] = require("./cases.cjs");
async function main() {
  const keep = process.argv.includes("--keep");
  const driver = load(
    p.join(tests, "dw001-mx/loopback.cjs"),
    "14d0dbb541725b8c416c1181b0d264ace6cf0389b1d566c689af92c44295ced1",
    (src) => {
      // Reuse creation of the synthetic profile and document. No server or network is needed.
      return (
        src.slice(0, src.indexOf("const block =")) +
        "const baseURL='http://127.0.0.1:49877/v1'\n" +
        src.slice(
          src.indexOf("const config={activeProviderId"),
          src.indexOf("return {...info,close:"),
        ) +
        "return info } return start"
      );
    },
  );
  const scenario =
    "const keep=" +
    keep +
    ",plan=" +
    JSON.stringify(testCase.prompt) +
    "\n" +
    fs.readFileSync(p.join(__dirname, "scenario.txt"), "utf8");
  const desktop = load(
    p.join(__dirname, "../desktop/run.cjs"),
    "cb806b07571fcad747f5f952ab7629d7220a248ee7e1b009e282af3900150376",
    (src) => {
      const fake =
        "const keep=" +
        keep +
        ",writerHtml=" +
        JSON.stringify(testCase.writerHtml) +
        "\n" +
        fs.readFileSync(p.join(__dirname, "offline.txt"), "utf8");
      const code = src.slice(0, src.indexOf("async function verifyDocx"));
      // p9ui is checked against the desktop harness's existing digest before substitution.
      return (
        code.replace(
          "if (i === 1)",
          [
            "if(!cold && i===0)js=js.replace('action:a.action,requestId:a.requestId','command:a.command,action:a.action,requestId:a.requestId')",
            "if (!cold && i === 1) js += " + JSON.stringify("\n" + fake),
            "if (!cold && i === 2) {",
            ' const cut=js.indexOf("if(mode===\\x27multi\\x27){await read")',
            ' const end=js.lastIndexOf("}catch(e){await shot")',
            " assert(cut>0&&end>cut)",
            " js=js.slice(0,cut)+" +
              JSON.stringify(scenario) +
              "+js.slice(end)",
            "}",
            "if (i === 1)",
          ].join("\n"),
        ) + "return {copyBundle,launch,lines,originalHash,put}"
      );
    },
  );
  const fixture = p.resolve(
    tests,
    "../.tmp/dw001-qa-size-input-12c507e0/size.docx",
  );
  if (!fs.existsSync(fixture)) {
    const source = p.resolve(
      tests,
      "../../snapshot/.tmp/dw001-qa-size-input-12c507e0/size.docx",
    );
    assert.equal(sha(source), desktop.originalHash);
    fs.mkdirSync(p.dirname(fixture), { recursive: true });
    fs.copyFileSync(source, fixture, fs.constants.COPYFILE_EXCL);
  }
  const edit = await driver("sequence");
  console.log(edit.dir);
  assert.equal(sha(edit.filePath), desktop.originalHash);
  const inputs = desktop.copyBundle(edit.dir, false);
  const pass = await desktop.launch(edit.dir, false);
  const main = desktop.lines(edit.dir, "main.jsonl");
  const calls = main.filter((r) => r.event === "writer");
  assert.equal(calls.length, 2);
  for (const { body } of calls) {
    assert.deepEqual(
      body.messages.map((r) => r.role),
      ["system", "user"],
    );
    assert.deepEqual(JSON.parse(body.messages[1].content), {
      instruction: testCase.prompt,
    });
    assert(!JSON.stringify(body).match(/甲组|乙组|size\.docx/));
  }
  const ipc = main.filter(
    (r) =>
      r.event === "ipc" &&
      /^docs:writing:(authorize|generate)$/.test(r.channel),
  );
  assert.deepEqual(
    ipc.map((r) => r.channel),
    Array(2).fill(["docs:writing:authorize", "docs:writing:generate"]).flat(),
  );
  assert(
    ipc.every(
      (r) =>
        r.ok &&
        r.result &&
        r.main &&
        r.requestId &&
        !r.auto &&
        r.command === testCase.name,
    ),
  );
  assert.equal(ipc[0].requestId, ipc[1].requestId);
  assert.equal(ipc[2].requestId, ipc[3].requestId);
  assert.notEqual(ipc[0].requestId, ipc[2].requestId);
  assert(!main.some((r) => ["blocked", "mcp"].includes(r.event)));
  const writes = main.filter((r) => r.event === "writeAudit");
  assert.deepEqual(
    writes.map((r) => r.op),
    ["create", "writeFile", "sync", "tx-prepare", "tx-commit", "tx-close"],
  );
  const saved = pass.trace.at(-1);
  assert.equal(saved.hash, writes[3].sha);
  assert.equal(saved.hash, sha(edit.filePath));
  assert.equal(writes[5].code, 0);
  const after = fs.readFileSync(edit.filePath);
  const before = await testCase.seed();
  await testCase.verifyFile({ before, after, keep });
  const JSZip = require("jszip");
  const a = await JSZip.loadAsync(before),
    b = await JSZip.loadAsync(after);
  assert.deepEqual(Object.keys(a.files).sort(), Object.keys(b.files).sort());
  for (const k of Object.keys(a.files)) {
    if (a.files[k].dir) continue;
    if (k === "word/document.xml") {
      const x = await a.file(k).async("string"),
        y = await b.file(k).async("string");
      assert(y.startsWith(x.slice(0, x.indexOf("</w:p>") + 6)));
      assert(y.endsWith(x.slice(x.indexOf("<w:sectPr>"))));
    } else
      assert(
        (await a.file(k).async("nodebuffer")).equals(
          await b.file(k).async("nodebuffer"),
        ),
        k,
      );
  }
  const cold = fs.mkdtempSync(p.join(p.dirname(edit.dir), "dw001-loopback-"));
  console.log(cold);
  for (const f of ["workspace", "home", "profile"])
    fs.mkdirSync(p.join(cold, f));
  const file = p.join(cold, "workspace", "size.docx");
  fs.copyFileSync(edit.filePath, file, fs.constants.COPYFILE_EXCL);
  assert.deepEqual(desktop.copyBundle(cold, true), inputs);
  const reopened = await desktop.launch(cold, true);
  assert.equal(reopened.cold.hash, saved.hash);
  assert.equal(reopened.cold.text, saved.text);
  assert.deepEqual(reopened.cold.glyphs, saved.glyphs);
  const report = {
    edit: edit.dir,
    cold,
    command: testCase.name,
    path: "document dock append; trusted approval with offline model; no MCP registration",
    partialDiscarded: true,
    secondDraft: keep ? "kept-partial" : "complete",
    acceptedCheckMs: pass.acceptedCheckMs,
    saveCheckMs: saved.ms - pass.trace.at(-2).ms,
    reopenCheckMs: reopened.upperMs,
    manifest: sha(p.join(edit.dir, "inputs.json")),
    before: desktop.originalHash,
    after: saved.hash,
  };
  desktop.put(p.join(edit.dir, "verified-writer.json"), report);
  console.log(report);
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
