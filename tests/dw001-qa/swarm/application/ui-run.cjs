// Run from the integration root. The desktop runner and upstream must consume the same seeded bytes.
const fs = require("node:fs"),
  path = require("node:path"),
  assert = require("node:assert/strict");
const sha = (b) =>
  require("node:crypto").createHash("sha256").update(b).digest("hex");
const [source, ...lanes] = process.argv.slice(2);
assert(source && lanes.length);
const seed = fs.readFileSync(source);
const dir = path.resolve("tests/dw001-qa/swarm");
const list = lanes.flatMap((lane) => {
  assert(/^[a-z]+$/.test(lane));
  return require(path.join(dir, lane, "cases.cjs")).map((c) => ({
    ...c,
    lane,
  }));
});
assert.equal(list.length, new Set(list.map((c) => c.name)).size);
(async () => {
  const driver = await require(path.join(dir, "updesk/run.cjs")).createDriver();
  const rows = [];
  console.log("DRIVER", driver.dir);
  try {
    for (const c of list) {
      if (
        process.env.DW_CASES &&
        !process.env.DW_CASES.split(",").includes(c.name)
      )
        continue;
      const row = { lane: c.lane, name: c.name, passed: false };
      rows.push(row);
      try {
        const file = path.join(path.dirname(source), c.name + ".docx.input");
        const before = fs.existsSync(file)
          ? fs.readFileSync(file)
          : c.seed
            ? Buffer.from(await c.seed(Buffer.from(seed)))
            : Buffer.from(seed);
        fs.writeFileSync(path.join(driver.dir, c.name + ".input.docx"), before);
        row.input = sha(before);
        const provider = path.join(dir, c.lane, "provider.cjs");
        const providers = {
          ...c.providers,
          ...(fs.existsSync(provider) ? require(provider) : {}),
        };
        const alt =
          process.env.DW_ALT_IMAGE === "1" && c.name === "insert_image";
        const overrides = alt
          ? {
              args: c.upArgs,
              imageBytes: c.png,
              selection: { from: 20, to: 20 },
            }
          : {};
        row.alternateImageTransport = alt;
        const result = await driver.run({
          ...c,
          ...overrides,
          before,
          providers,
        });
        row.reopenedBody = result.reopenedBody;
        row.receiptMs = result.receiptMs;
        row.visibleMs = result.visibleMs;
        row.out = result.out;
        row.output = result.output;
        row.after = sha(result.after);
        row.check = await c.verify({ ...result, side: "up", before });
        row.passed = true;
      } catch (e) {
        row.error = e.stack.slice(0, 1150);
        process.exitCode = 1;
      }
      console.log(c.name, row.passed ? "OK" : row.error.slice(0, 210));
      fs.writeFileSync(
        path.join(driver.dir, "checks.json"),
        JSON.stringify(rows, null, 2),
      );
    }
  } finally {
    await driver.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
