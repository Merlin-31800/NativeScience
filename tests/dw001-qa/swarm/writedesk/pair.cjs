// Compare verified Electron append evidence to the pinned GenOffice Docs UI.
// Run after run.cjs. The upstream renderer driver writes only to this checkout's .tmp.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const JSZip = require("jszip");
const [test] = require("./cases.cjs");
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const evidence = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
async function pair() {
  const run = process.argv[2];
  assert(
    /^dw001-loopback-[a-zA-Z0-9_-]{6}$/.test(run),
    "Expected the completed edit run basename",
  );
  const dir = path.resolve(".tmp", run);
  const local = evidence(path.join(dir, "verified-writer.json"));
  assert.equal(local.command, test.name);
  assert.equal(local.secondDraft, "complete");
  assert.equal(local.edit, dir);
  const before = await test.seed();
  assert.equal(local.before, sha(before));
  const after = fs.readFileSync(path.join(dir, "workspace", "size.docx"));
  assert.equal(local.after, sha(after));
  assert.equal(
    local.manifest,
    sha(fs.readFileSync(path.join(dir, "inputs.json"))),
  );
  assert.equal(
    sha(fs.readFileSync(path.join(local.cold, "workspace", "size.docx"))),
    local.after,
  );
  const text = evidence(path.join(local.cold, "pass.json")).cold.text;
  await test.verifyFile({ before, after });
  const shared = path.join(__dirname, "../updesk/run.cjs");
  const script = fs.existsSync(shared)
    ? shared
    : path.resolve("../updesk/tests/dw001-qa/swarm/updesk/run.cjs");
  const driver = await require(script).createDriver();
  try {
    const result = await driver.run({ ...test, before });
    await test.verify({
      before,
      after: result.after,
      output: result.output,
      side: "up",
    });
    assert.equal(result.body, text);
    assert.equal(result.input, local.before);
    const unzip = (buf) => JSZip.loadAsync(buf, { checkCRC32: true });
    const a = await unzip(after),
      b = await unzip(result.after);
    const files = (z) =>
      Object.keys(z.files)
        .filter((k) => !z.files[k].dir)
        .sort();
    assert.deepEqual(files(a), files(b));
    for (const part of files(a)) {
      const left = await a.file(part).async("nodebuffer");
      const right = await b.file(part).async("nodebuffer");
      assert(left.equals(right), part);
    }
    const summary = {
      input: local.before,
      manifest: local.manifest,
      local: local.edit,
      upstream: result.out,
      parts: files(a),
      localSha: local.after,
      upstreamSha: sha(result.after),
      visibleText: text,
      upstreamSubmitToVisibleMs: result.visibleMs,
      localAcceptCheckMs: local.acceptedCheckMs,
      scope:
        "Different timing endpoints. The local check includes a 310 ms harness delay.",
    };
    fs.writeFileSync(
      path.join(result.out, "pair.json"),
      JSON.stringify(summary, null, 2),
      { flag: "wx" },
    );
    console.log(summary);
  } finally {
    await driver.close();
  }
}
pair().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
