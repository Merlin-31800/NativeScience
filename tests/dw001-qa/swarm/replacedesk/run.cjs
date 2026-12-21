// Offline Electron test. Reuse the pinned desktop harness and loopback transport.
// Only the UI sequence after selection and the synthetic model reply are changed.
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
async function main() {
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
  const scenario = fs.readFileSync(p.join(__dirname, "scenario.txt"), "utf8");
  const desktop = load(
    p.join(__dirname, "../desktop/run.cjs"),
    "cb806b07571fcad747f5f952ab7629d7220a248ee7e1b009e282af3900150376",
    (src) => {
      const fake = fs.readFileSync(p.join(__dirname, "offline.txt"), "utf8");
      const code = src
        .slice(0, src.indexOf("async function verifyDocx"))
        .replace('cold ? "cold" : "sequence"', 'cold ? "cold" : "reverse"');
      // p9ui is checked against the desktop harness's existing digest before substitution.
      return (
        code.replace(
          "if (i === 1)",
          [
            "if (!cold && i === 0) js = js.replace('action:a.action,requestId:a.requestId', 'action:a.action,command:a.command,mode:a.mode,requestId:a.requestId')",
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
  const handle = await driver("sequence");
  const dir = handle.dir;
  console.log(dir);
  const inputs = desktop.copyBundle(dir, false);
  const pass = await desktop.launch(dir, false);
  const saved = pass.trace.at(-1);
  const cold = fs.mkdtempSync(p.resolve(dir, "../dw001-loopback-"));
  console.log(cold);
  for (const f of ["workspace", "home", "profile"])
    fs.mkdirSync(p.join(cold, f));
  const coldFile = p.join(cold, "workspace", "size.docx");
  fs.copyFileSync(handle.filePath, coldFile, fs.constants.COPYFILE_EXCL);
  assert.equal(sha(coldFile), saved.hash);
  assert.deepEqual(desktop.copyBundle(cold, true), inputs);
  const reopened = await desktop.launch(cold, true);
  assert.equal(reopened.cold.hash, saved.hash);
  assert.equal(reopened.cold.text, saved.text);
  assert.deepEqual(reopened.cold.glyphs, saved.glyphs);
  const main = desktop.lines(dir, "main.jsonl");
  const model = main.filter((e) => e.event === "replace-model");
  const ipc = main.filter(
    (e) =>
      e.event === "ipc" &&
      /^docs:writing:(authorize|generate)$/.test(e.channel),
  );
  assert.equal(model.length, 2);
  assert.equal(ipc.length, 4);
  for (let i = 0; i < 2; i++) {
    const { body } = model[i];
    assert.deepEqual(
      body.messages.map((m) => m.role),
      ["system", "user"],
    );
    assert.deepEqual(JSON.parse(body.messages[1].content), {
      instruction: "把选中句子中的反应改为响应，其他内容不变。",
      selection: "反应时间为 24 ms。",
    });
    assert(!JSON.stringify(body).match(/甲组|乙组|size\.docx/));
    const [auth, gen] = ipc.slice(2 * i, 2 * i + 2);
    assert.equal(auth.channel, "docs:writing:authorize");
    assert.equal(gen.channel, "docs:writing:generate");
    assert(auth.requestId && auth.requestId === gen.requestId);
    assert.equal(gen.command, "replace_selection");
    assert.equal(gen.mode, "suggest");
    assert(
      auth.ok && gen.ok && auth.main && gen.main && !auth.auto && !gen.auto,
    );
  }
  assert.notEqual(ipc[0].requestId, ipc[2].requestId);
  const writes = main.filter((r) => r.event === "writeAudit");
  assert.deepEqual(
    writes.map((w) => w.op),
    ["create", "writeFile", "sync", "tx-prepare", "tx-commit", "tx-close"],
  );
  assert.equal(writes[3].sha, saved.hash);
  assert.equal(writes[5].code, 0);
  assert(!main.some((e) => e.event === "mcp" || e.event === "blocked"));
  const [test] = require("./cases.cjs");
  await test.verify({
    before: fs.readFileSync(fixture),
    after: fs.readFileSync(coldFile),
    side: "local",
  });
  const at = (k) => pass.trace.find((s) => s.k === k);
  const result = {
    dir,
    cold,
    manifest: sha(p.join(dir, "inputs.json")),
    input: sha(fixture),
    output: saved.hash,
    ipc,
    focus: at("selected").pm,
    acceptCheckedMs: at("send").ms - at("proposal-send").ms,
    saveCheckedMs: saved.ms - at("beforeS").ms,
    reopenCheckedMs: reopened.upperMs,
  };
  desktop.put(p.join(dir, "verified-replace.json"), result);
  console.log(result);
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
