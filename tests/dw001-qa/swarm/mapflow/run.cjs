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
        .replace('"../integration/out"', '"out"');
      // p9ui is checked against the desktop harness's existing digest before substitution.
      return (
        code.replace(
          "if (i === 1)",
          [
            "if (i === 1) js += " + JSON.stringify("\n" + fake),
            "if (i === 2) {",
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
  {
    desktop.copyBundle(dir, false);
    const pass = await desktop.launch(dir, false);
    const main = desktop.lines(dir, "main.jsonl");
    const requests = main.filter((e) => e.event === "map");
    assert.equal(requests.length, 1);
    const { body } = requests[0];
    assert.deepEqual(
      body.messages.map((m) => m.role),
      ["system", "user"],
    );
    const input = JSON.parse(body.messages[1].content);
    assert.deepEqual(Object.keys(input).sort(), ["instruction", "selection"]);
    assert.equal(input.selection, "反应时间为 24 ms。");
    assert(
      input.instruction.startsWith("时间单位\n") &&
        input.instruction.includes("JSON") &&
        pass.preview.includes(input.instruction),
    );
    assert(!JSON.stringify(body).match(/甲组|乙组|size\.docx/));
    const ipc = main.filter(
      (x) =>
        x.event === "ipc" &&
        /^docs:writing:(authorize|generate)$/.test(x.channel),
    );
    assert.deepEqual(
      ipc.map((i) => i.channel),
      ["docs:writing:authorize", "docs:writing:generate"],
    );
    assert(
      ipc.every(
        (i) => i.main && i.ok && !i.auto && i.requestId === ipc[0].requestId,
      ),
    );
    assert(
      !main.some((i) => ["writeAudit", "mcp", "blocked"].includes(i.event)),
    );
    assert.equal(sha(handle.filePath), desktop.originalHash);
    const result = {
      manifest: sha(p.join(dir, "inputs.json")),
      sha: sha(handle.filePath),
      focus: pass.focus,
      ipc: ipc.map((x) => x.channel),
      fromConsentToModelResultMs:
        Date.parse(ipc[1].time) - Date.parse(ipc[0].time),
    };
    desktop.put(p.join(dir, "verified-map.json"), result);
    console.log(result);
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
