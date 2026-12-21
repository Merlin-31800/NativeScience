// Retain all mapflow guards, offscreen launch checks and the original approval scenario.
const fs = require("node:fs");
const path = require("node:path");
const { compileFunction } = require("node:vm");
const { createHash } = require("node:crypto");
const assert = require("node:assert/strict");
const { args } = require("./cases.cjs")[0];
const base = path.resolve(__dirname, "../mapflow");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const read = (name, sha) => {
  const bytes = fs.readFileSync(path.join(base, name));
  assert.equal(hash(bytes), sha, name);
  return bytes.toString();
};
function patch(src, before, after) {
  const updated = src.replace(before, () => after);
  assert.notEqual(updated, src, String(before));
  return updated;
}
const driver = read(
  "run.cjs",
  "8875f625640592bc75ebe498eb4e917b3010f3cd3ca6292df5388e5a80eb79cd",
);
let scenario = read(
  "scenario.txt",
  "b05a27c926c0e2ac2a615e393bfa0b1acf42227b5b884afd2cd2a7abf327aec7",
);
let offline = read(
  "offline.txt",
  "c0cd4f7bbd240025eef1b02eec03c376bdc81f431f58a09b7fdbae7a61aac4c6",
);
offline = patch(
  offline,
  /const content=JSON.stringify[\s\S]*?(?=return Response.json)/,
  "const content=" + JSON.stringify(JSON.stringify(args)) + "\n    ",
);
scenario = scenario.replaceAll("await count(),4", "await count(),5");
const jump = "await node('.ai-mindmap-badge')";
scenario = patch(
  scenario,
  jump,
  fs.readFileSync(path.join(__dirname, "interaction.txt"), "utf8") +
    "\n" +
    jump,
);
let code = patch(
  driver,
  'fs.readFileSync(p.join(__dirname, "scenario.txt"), "utf8")',
  "scenarioText",
);
code = patch(
  code,
  'fs.readFileSync(p.join(__dirname, "offline.txt"), "utf8")',
  "fixedResponse",
);
// Default to the same isolated application build used by the desktop harness.
code = patch(code, /\.replace\('"\.\.\/integration\/out"', '"out"'\)/, "");
code = patch(code, /main\(\)\.catch\(\(e\) => \{[\s\S]*$/, "return main()");
code = patch(code, "console.log(result);", "console.log(result); return dir;");
const launch = compileFunction(code, [
  "require",
  "__dirname",
  "__filename",
  "scenarioText",
  "fixedResponse",
]);
async function main() {
  const dir = await launch(
    require,
    base,
    path.join(base, "run.cjs"),
    scenario,
    offline,
  );
  assert(dir);
  const observed = JSON.parse(
    fs.readFileSync(path.join(dir, "interaction.json")),
  );
  assert.deepEqual(observed.vertical, [374, 276]);
  assert.deepEqual(observed.horizontal, [1030, 54]);
  console.log(observed);
  const { validate } = require("./verify.cjs");
  const evidence = await validate(
    path.join(dir, "observed"),
    observed.horizontal,
  );
  fs.writeFileSync(
    path.join(dir, "verified-exports.json"),
    JSON.stringify(evidence, null, 2),
    { flag: "wx" },
  );
  console.log(evidence);
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
