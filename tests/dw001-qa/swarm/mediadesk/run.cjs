// node tests/dw001-qa/swarm/mediadesk/run.cjs
// Product UI negative case. This cannot establish a production media provider.
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { compileFunction } = require("node:vm");
const { createHash } = require("node:crypto");
const JSZip = require("jszip");
const [test] = require("./cases.cjs");
const root = path.resolve(__dirname, "../../../..");
const sha = (file) =>
  createHash("sha256").update(fs.readFileSync(file)).digest("hex");
function driver(file, hash, adapt) {
  assert.equal(sha(file), hash);
  return compileFunction(
    adapt(fs.readFileSync(file, "utf8")),
    ["require", "__dirname", "__filename"],
    { filename: file },
  )(require, path.dirname(file), file);
}
async function main() {
  const buildDriver = (bytes) =>
    driver(
      path.join(root, "tests/dw001-mx/loopback.cjs"),
      "14d0dbb541725b8c416c1181b0d264ace6cf0389b1d566c689af92c44295ced1",
      (code) =>
        code
          .slice(0, code.indexOf("const block ="))
          .replace(
            "fs.writeFileSync(filePath,source,",
            "fs.writeFileSync(filePath,Buffer.from('" +
              bytes.toString("base64") +
              "','base64'),",
          ) +
        "const baseURL='http://127.0.0.1:49877/v1'\n" +
        code
          .slice(
            code.indexOf("const config={activeProviderId"),
            code.indexOf("return {...info,close:"),
          )
          .replace(
            "fixtureHash,driver:",
            "fixtureHash:sha(fs.readFileSync(filePath)),driver:",
          ) +
        "return info } return start",
    );
  const fixture = path.join(
    root,
    ".tmp/dw001-qa-size-input-12c507e0/size.docx",
  );
  const original = path.resolve(
    root,
    "../snapshot/.tmp/dw001-qa-size-input-12c507e0/size.docx",
  );
  if (!fs.existsSync(fixture)) {
    fs.mkdirSync(path.dirname(fixture), { recursive: true });
    fs.copyFileSync(original, fixture, fs.constants.COPYFILE_EXCL);
  }
  const doc = await JSZip.loadAsync(fs.readFileSync(fixture));
  const xml = "word/document.xml";
  const body = await doc.file(xml).async("string");
  doc.file(
    xml,
    body.replace(
      "<w:sectPr>",
      "<w:p><w:r><w:t>middle</w:t></w:r></w:p><w:sectPr>",
    ),
  );
  const input = await test.seed(
    await doc.generateAsync({ type: "nodebuffer" }),
  );
  const zip = await JSZip.loadAsync(input);
  const png = await zip.file("word/media/picture-2.png").async("base64");
  const scenario = fs
    .readFileSync(path.join(__dirname, "scenario.txt"), "utf8")
    .replace("__PNG__", png);
  const desktop = driver(
    path.join(__dirname, "../desktop/run.cjs"),
    "cb806b07571fcad747f5f952ab7629d7220a248ee7e1b009e282af3900150376",
    (code) =>
      code
        .slice(0, code.indexOf("async function verifyDocx"))
        .replace(
          "if (i === 1)",
          [
            "if (i === 1) js += \"\\nglobalThis.fetch=deny('unexpected media request')\"",
            "if (i === 2){",
            " const cut=js.indexOf(\"if(mode==='multi'){await read\")",
            ' const end=js.lastIndexOf("}catch(e){await shot")',
            " assert(cut>0&&end>cut)",
            " js=js.slice(0,cut)+" +
              JSON.stringify(scenario) +
              "+js.slice(end)",
            "}",
            "if (i === 1)",
          ].join("\n"),
        ) + "return {copyBundle,launch,lines,originalHash,put}",
  );
  assert.equal(sha(fixture), desktop.originalHash);
  const handle = await buildDriver(input)("sequence");
  assert(input.equals(fs.readFileSync(handle.filePath)));
  const { dir } = handle;
  console.log(dir);
  desktop.copyBundle(dir, false);
  const pass = await desktop.launch(dir, false);
  const blockedGit = [];
  for (const role of ["main", "agent", "worker"]) {
    const file = role + ".jsonl";
    if (!fs.existsSync(path.join(dir, file))) continue;
    const events = desktop.lines(dir, file);
    for (const e of events) {
      if (
        role === "agent" &&
        e.event === "blocked" &&
        e.what === "child.execFile" &&
        e.program === "git"
      ) {
        blockedGit.push(e.time);
      } else {
        assert(
          !["writeAudit", "mcp", "blocked", "localFetch", "localTCP"].includes(
            e.event,
          ),
          JSON.stringify(e),
        );
      }
    }
    assert(
      !events.some(
        (e) =>
          e.event === "ipc" &&
          /^docs:writing:(authorize|generate)$/.test(e.channel),
      ),
    );
  }
  assert(input.equals(fs.readFileSync(handle.filePath)));
  const result = {
    manifest: sha(path.join(dir, "inputs.json")),
    input: sha(handle.filePath),
    blockedGit,
    selected: pass.image,
    productionMediaSuccess: false,
    scope: "PNG preview only; text consent cancelled",
    options: pass.choices,
    preview: pass.view,
    trace: pass.trace.map((t) => t.k),
  };
  desktop.put(path.join(dir, "verified-preview-only.json"), result);
  console.log(result);
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
