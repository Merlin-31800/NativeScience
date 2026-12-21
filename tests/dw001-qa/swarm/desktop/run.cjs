// DW-001. Fixed loopback model only, real chat -> approval -> registry ->
// editor -> undo/redo -> physical DOCX -> new Electron process with a fresh profile.
"use strict";
const fs = require("node:fs");
const p = require("node:path");
const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const assert = require("node:assert/strict");
const JSZip = require("jszip");
const project = p.resolve(__dirname, "../../../.."),
  qa = p.join(project, "tests/dw001-qa/e405");
const out = p.resolve(project, "../integration/out");
const tmp = p.join(project, ".tmp");
const fixture = p.join(tmp, "dw001-qa-size-input-12c507e0/size.docx");
const originalHash =
  "f8cdad8a7fc8104d6427c4053fda5680f26cd647a45a0ca5819c6f1c33a45317";
const sha = (b) => createHash("sha256").update(b).digest("hex");
const digest = (f) => sha(fs.readFileSync(f));
const put = (file, data) =>
  fs.writeFileSync(file, JSON.stringify(data, null, 2), { flag: "wx" });
const read = (root, file) =>
  JSON.parse(fs.readFileSync(p.join(root, file), "utf8"));
const lines = (root, file) =>
  fs
    .readFileSync(p.join(root, file), "utf8")
    .trim()
    .split("\n")
    .map(JSON.parse);
const pin = {
  "p9ui.cjs":
    "61D676F5D3B74CE13F08CD3A19E5A3768DE10F45EE145EBCDCC4ACF39AAAB9DF",
  "p7bboot.cjs":
    "EF48C965B792D83ED21D5D603DAD59173F6D01C157EA366A64293BDAD04DEA53",
  "p7coldguard.cjs":
    "D541E23ADDDD4687B2A961958DBE1C08AA77B7CD58AF0B39D7E6AFEE785AA861",
  "p7coldui.cjs":
    "6219A5B5F5A0CB48BEA5C4800741963A672F64D426AD6D321840291080513AB9",
  "p7fmtboot.cjs":
    "D2716F71A09B848FFEEA1AA31CA26862D0CD3E3EF5C8B9DAED0B666E29BB3DB1",
  "p7commit.cjs":
    "FE01AF83C99FD6DE1BD6B92578B17CE95D774B8B0C0B3EDE67865BEF94F22C68",
};
function copyBundle(root, cold) {
  const build = p.join(root, "build"),
    inputs = {};
  assert.equal(fs.realpathSync(root), root);
  assert.equal(fs.realpathSync(out), out);
  fs.mkdirSync(build);
  function copy(dir) {
    for (const e of fs.readdirSync(p.join(out, dir), { withFileTypes: true })) {
      const rel = p.join(dir, e.name),
        source = p.join(out, rel),
        dest = p.join(build, rel);
      assert(!e.isSymbolicLink());
      if (e.isDirectory()) {
        fs.mkdirSync(dest);
        copy(rel);
        continue;
      }
      assert(e.isFile());
      inputs[rel] = digest(source);
      fs.copyFileSync(source, dest, fs.constants.COPYFILE_EXCL);
      assert.equal(digest(dest), inputs[rel]);
    }
  }
  copy("");
  for (const f of [
    "main/index.js",
    "main/agent-host.js",
    "renderer/index.html",
  ])
    assert(inputs[p.normalize(f)], f);
  assert(Object.keys(inputs).some((k) => k.startsWith("preload" + p.sep)));
  put(p.join(root, "inputs.json"), inputs);
  const files = cold
    ? ["p7bboot.cjs", "p7coldguard.cjs", "p7coldui.cjs"]
    : ["p7fmtboot.cjs", "p7commit.cjs", "p9ui.cjs"];
  files.forEach((name, i) => {
    const source = p.join(qa, name);
    assert.equal(digest(source), pin[name].toLowerCase(), name);
    let js = fs.readFileSync(source, "utf8");
    if (i === 1) {
      // The local worktree junction resolves to the private dependencies copy.
      // Permit read-only access to the same resolved dependency directory only.
      const mods = fs.realpathSync(p.join(project, "node_modules"));
      assert(
        [
          p.join(project, "node_modules"),
          p.resolve(project, "../node_modules"),
        ].includes(mods),
      );
      js = js.replace(
        "inside(f,mods)||",
        "inside(f,mods)||inside(f," + JSON.stringify(mods) + ")||",
      );
    }
    fs.writeFileSync(
      p.join(build, ["boot.cjs", "guard.cjs", "p7ui.cjs"][i]),
      js,
      { flag: "wx" },
    );
  });
  fs.writeFileSync(p.join(root, "variant.txt"), cold ? "cold" : "sequence", {
    flag: "wx",
  });
  return inputs;
}
async function launch(dir, cold) {
  const { SystemRoot, SystemDrive } = process.env,
    home = p.join(dir, "home");
  fs.mkdirSync(p.join(dir, "tmp"));
  const env = {
    SystemRoot,
    SystemDrive,
    WINDIR: SystemRoot,
    HOME: home,
    USERPROFILE: home,
    PATH: SystemRoot + "\\System32",
    TEMP: p.join(dir, "tmp"),
    TMP: p.join(dir, "tmp"),
    NO_PROXY: "127.0.0.1",
  };
  const ps = p.join(
    SystemRoot,
    "System32/WindowsPowerShell/v1.0/powershell.exe",
  );
  const child = spawn(
    ps,
    [
      "-NonInteractive",
      "-NoProfile",
      "-ExecutionPolicy",
      "RemoteSigned",
      "-File",
      p.join(__dirname, "launch.ps1"),
      p.basename(dir),
      cold ? "cold" : "edit",
    ],
    { env, windowsHide: true, stdio: "inherit", cwd: dir },
  );
  const code = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  assert.equal(code, 0, "desktop guard or application failed in " + dir);
  assert.equal(read(dir, "checked.json").exitCode, 0);
  const main = lines(dir, "main.jsonl");
  assert(
    main.some(
      (r) =>
        r.event === "loaded" &&
        r.offscreen &&
        !r.visible &&
        !r.focus &&
        !r.focusable,
    ),
  );
  assert(!main.some((r) => r.event === "request" && !r.allow));
  const native = fs.readFileSync(p.join(dir, "native.log"), "utf8");
  assert(native.includes("visible=0 foreground=0 tcp=0 udp=0 exit=0"));
  assert(native.includes("remainingBeforeJobClose=0"));
  assert(native.includes("desktopClosed=True"));
  return read(dir, "pass.json");
}
async function verifyDocx(file) {
  const open = (f) => JSZip.loadAsync(fs.readFileSync(f), { checkCRC32: true });
  const before = await open(fixture),
    after = await open(file);
  const parts = (z) =>
    Object.keys(z.files)
      .filter((k) => !z.files[k].dir)
      .sort();
  assert.deepEqual(parts(before), parts(after));
  for (const part of parts(before)) {
    const a = await before.file(part).async("nodebuffer"),
      b = await after.file(part).async("nodebuffer");
    if (part !== "word/document.xml") {
      assert(a.equals(b), part);
      continue;
    }
    const xml = a.toString(),
      split = xml.indexOf("乙组：");
    assert(split > 0);
    let count = 0;
    const expected =
      xml.slice(0, split) +
      xml.slice(split).replace(/<w:sz w:val="28"\/>/g, () => {
        count++;
        return '<w:sz w:val="32"/>';
      });
    assert.equal(count, 3);
    assert.equal(
      b.toString(),
      expected,
      "unexpected change outside the selected second sentence",
    );
  }
  return parts(before);
}
function verifyTrace(root, pass) {
  const events = lines(root, "events.jsonl");
  const issued = events.filter((r) => r.kind === "issued"),
    receipts = events.filter((r) => r.kind === "receipt");
  const ids = issued.map((r) => r.toolCallId);
  assert.equal(new Set(ids).size, 4);
  assert.deepEqual(
    issued.map((r) => r.name),
    [
      "docx_read_blocks",
      "docx_apply_ops",
      "docx_apply_ops",
      "docx_read_blocks",
    ],
  );
  assert.equal(issued[1].args.dryRun, true);
  assert(!issued[2].args.dryRun);
  assert.deepEqual(pass.authorized, ids);
  assert.deepEqual(
    receipts.map((r) => r.toolCallId),
    ids,
  );
  assert.deepEqual(
    receipts.map((r) => r.status),
    ["uniform", "planned", "applied", "uniform"],
  );
  assert.equal(receipts[0].pt, 14);
  assert.equal(receipts[3].pt, 16);
  const at = (k) => pass.trace.find((r) => r.k === k);
  for (const k of ["selected", "after1", "after2", "confirm3", "Z", "S"])
    assert.equal(at(k).dirty, false, k);
  for (const k of ["after3", "after4", "Y", "beforeS"])
    assert.equal(at(k).dirty, true, k);
  assert.deepEqual(at("selected").glyphs, at("after2").glyphs);
  assert.deepEqual(at("selected").glyphs, at("Z").glyphs);
  assert(!at("after2").undo && at("Z").redo && at("Y").undo);
  assert.deepEqual(at("after3").glyphs, at("Y").glyphs);
  assert.deepEqual(at("Y").glyphs, at("S").glyphs);
  assert.notDeepEqual(at("selected").glyphs, at("S").glyphs);
  assert(
    pass.trace.filter((x) => x.k !== "S").every((x) => x.hash === originalHash),
  );
  const main = lines(root, "main.jsonl");
  const calls = main.filter((r) => r.event === "mcp");
  const approvals = main.filter(
    (r) => r.event === "ipc" && r.channel === "docs:writing:approve-tool",
  );
  const results = main.filter((r) => r.event === "mcp-result");
  assert.deepEqual(
    calls.map((r) => r.toolCallId),
    ids,
  );
  assert.deepEqual(
    calls.map((r) => "docx_" + r.command),
    issued.map((r) => r.name),
  );
  assert.deepEqual(
    approvals.map((r) => r.requestId),
    ids,
  );
  assert.equal(new Set(calls.map((r) => r.transport)).size, 4);
  assert.deepEqual(
    results.map((r) => r.transport),
    calls.map((r) => r.transport),
  );
  assert.deepEqual(
    results.map((r) => r.mutated),
    [false, false, true, false],
  );
  calls.forEach((r, i) => {
    const approval = approvals[i];
    assert(approval.ok && approval.result && approval.auto === false);
    assert(r.runId && r.runId === approval.runId && r.runId === calls[0].runId);
    assert(results[i].ok && main.indexOf(r) < main.indexOf(approval));
    assert(main.indexOf(approval) < main.indexOf(results[i]));
  });
  const writes = main.filter((r) => r.event === "writeAudit");
  assert.deepEqual(
    writes.map((r) => r.op),
    ["create", "writeFile", "sync", "tx-prepare", "tx-commit", "tx-close"],
  );
  assert.equal(writes[3].sha, at("S").hash);
  assert.equal(writes[5].code, 0);
  return {
    ids,
    receipts,
    saved: at("S"),
    saveCheckedMs: at("S").ms - at("beforeS").ms,
  };
}
async function run() {
  assert.equal(fs.realpathSync(tmp), tmp);
  if (!fs.existsSync(fixture)) {
    const src = p.resolve(
      project,
      "../snapshot/.tmp/dw001-qa-size-input-12c507e0/size.docx",
    );
    assert.equal(digest(src), originalHash);
    fs.mkdirSync(p.dirname(fixture), { recursive: true });
    fs.copyFileSync(src, fixture, fs.constants.COPYFILE_EXCL);
  }
  assert.equal(digest(fixture), originalHash);
  const driver = p.join(project, "tests/dw001-mx/loopback.cjs");
  assert.equal(
    digest(driver),
    "14d0dbb541725b8c416c1181b0d264ace6cf0389b1d566c689af92c44295ced1",
  );
  const edit = await require(driver).start("sequence");
  console.log("edit", edit.dir);
  let pass, inputs;
  try {
    inputs = copyBundle(edit.dir, false);
    pass = await launch(edit.dir, false);
  } finally {
    edit.close();
  }
  const checked = verifyTrace(edit.dir, pass);
  const parts = await verifyDocx(edit.filePath);
  assert.equal(digest(edit.filePath), checked.saved.hash);
  const cold = fs.mkdtempSync(p.join(tmp, "dw001-loopback-"));
  console.log("cold", cold);
  for (const f of ["workspace", "home", "profile"])
    fs.mkdirSync(p.join(cold, f));
  const coldFile = p.join(cold, "workspace", "size.docx");
  fs.copyFileSync(edit.filePath, coldFile, fs.constants.COPYFILE_EXCL);
  assert.equal(digest(coldFile), checked.saved.hash);
  assert.deepEqual(copyBundle(cold, true), inputs);
  const reopened = await launch(cold, true);
  assert.equal(reopened.cold.hash, checked.saved.hash);
  assert.deepEqual(reopened.cold.glyphs, checked.saved.glyphs);
  assert.equal(reopened.cold.text, checked.saved.text);
  const report = {
    edit: edit.dir,
    cold,
    tools: checked.ids,
    parts,
    sha256: checked.saved.hash,
    bundleManifest: digest(p.join(edit.dir, "inputs.json")),
    joinedLoopbackApprovalMs: checked.receipts.map((r) => r.elapsedMs),
    saveCheckedMs: checked.saveCheckedMs,
    reopenCheckedMs: reopened.upperMs,
  };
  put(p.join(edit.dir, "verified.json"), report);
  console.log(JSON.stringify(report));
}
run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
