const fs = require("node:fs"),
  p = require("node:path"),
  assert = require("node:assert/strict");
const [folder, ...lanes] = process.argv.slice(2);
const root = p.resolve("tests/dw001-qa/swarm");
const runner = require(p.join(root, "docapproval/run.cjs"));
const out = fs.mkdtempSync(".tmp/desktop-tools-");
console.log("EVIDENCE", out);
const rows = [];
const list = lanes.flatMap((lane) => {
  assert(/^[a-z]+$/.test(lane));
  return require(p.join(root, lane, "cases.cjs")).map((s) => ({ ...s, lane }));
});
assert.equal(new Set(list.map((x) => x.name)).size, list.length);
async function worker() {
  while (list.length) {
    const c = list.shift();
    if (
      process.env.DW_CASES &&
      !process.env.DW_CASES.split(",").includes(c.name)
    )
      continue;
    const row = { name: c.name, lane: c.lane, passed: false };
    rows.push(row);
    try {
      const bytes = fs.readFileSync(p.join(folder, c.name + ".docx.input"));
      row.input = require("node:crypto")
        .createHash("sha256")
        .update(bytes)
        .digest("hex");
      const common = {
        ...c,
        verify: async (...args) => {
          row.check = await c.verify(...args);
        },
      };
      const r = await runner.runCase(common, bytes);
      assert.equal(r.before, row.input);
      Object.assign(row, {
        passed: true,
        dir: r.dir,
        manifest: r.manifest,
        ms: r.pass.elapsedMs,
        receiptMs: r.receipts[0].elapsedMs,
        output: r.receipts[0].output,
        after: r.after,
      });
    } catch (e) {
      row.error = e.stack.slice(0, 1100);
      process.exitCode = 1;
    }
    console.log("CASE", row.name, row.passed ? "OK" : row.error.slice(0, 190));
    fs.writeFileSync(
      p.join(out, "results.json"),
      JSON.stringify(rows, null, 2),
    );
  }
}
Promise.all(Array.from({ length: 3 }, worker)).catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
