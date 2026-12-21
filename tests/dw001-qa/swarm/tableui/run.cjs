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
const mode = process.argv[2] ?? "redoClose";
assert(["redoClose", "redoFail"].includes(mode));
const tmp = p.join(project, ".tmp");
const fixture = p.join(qa, "../layout/inputs/adjacent.docx");
const originalHash =
  "b555eb63a377cbb334998c4f736ff529545f1194449833f88e5f490e118ba34e";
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
  "p13ui.cjs":
    "d80d991f7011372d949b4de25259f60aaec169ff4a046a4015a370fd0a8cc017",
  "layoutcoldboot.cjs":
    "b92092185711dbe94fef824dc3ba368cdf683beea47c56599a582eef0eb075f5",
  "p7coldguard.cjs":
    "D541E23ADDDD4687B2A961958DBE1C08AA77B7CD58AF0B39D7E6AFEE785AA861",
  "layoutcoldui.cjs":
    "4769d689e5ffaf7d432d340b8c093a9bd12268f8e791a9a3c4de4f0b801d3bbc",
  "redoboot.cjs":
    "ea0dadec1ccdfc9ca40dfba16866cd4c7685314b7d7748b5c9e24ad101ba06bf",
  "commit13.cjs":
    "01020f67137a5e6c8648cebd33e29b32065c81a8242600281a46b188907b629e",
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
    ? ["layoutcoldboot.cjs", "p7coldguard.cjs", "layoutcoldui.cjs"]
    : ["redoboot.cjs", "commit13.cjs", "p13ui.cjs"];
  files.forEach((name, i) => {
    const source = p.join(qa, name);
    assert.equal(digest(source), pin[name].toLowerCase(), name);
    let js = fs.readFileSync(source, "utf8");
    if (name === "redoboot.cjs") {
      // The tab now has a three-option prompt distinct from the whole-window exit prompt.
      const oldPrompt =
        "assert.equal(o.message,'文档尚未保存');assert.equal(o.cancelId,1);assert.equal(o.buttons[1],'返回编辑')";
      assert(js.includes(oldPrompt));
      js = js
        .replace(
          oldPrompt,
          "assert.equal(o.message,'此文档有未保存的更改。');assert.equal(o.cancelId,2);assert.equal(o.defaultId,0);assert.deepEqual(o.buttons,['保存','不保存','取消'])",
        )
        .replace(
          "return {response:1,checkboxChecked:false}",
          "return {response:2,checkboxChecked:false}",
        );
      assert(js.includes("return {response:2,checkboxChecked:false}"));
    }
    if (name === "p13ui.cjs") {
      js = js.replace(
        "const table=['adjacent'",
        `if (await read('!!document.querySelector(".autosave-toggle input")?.checked')) await click('.autosave-toggle.on');
      assert(await read('document.querySelector(".autosave-toggle input")?.checked === false'));
      const table=['adjacent'`,
      );
      js = js.replace(
        "return {trace,shown,blocked}",
        "return {trace,shown,blocked,authorized:[...ids]}",
      );
    }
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
  fs.writeFileSync(p.join(root, "variant.txt"), cold ? "cold" : mode, {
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
    const strip = (xml) =>
      xml.replace(/<w:(tblBorders|tcBorders)>[\s\S]*?<\/w:\1>/g, "");
    const table = (xml) => xml.match(/<w:tbl>[\s\S]*?<\/w:tbl>/g);
    const [originalTable, neighbor] = table(a.toString());
    const [now, next] = table(b.toString());
    assert.equal(next, neighbor);
    assert.equal(strip(now), strip(originalTable));
    assert.equal(
      a.toString().replace(originalTable, ""),
      b.toString().replace(now, ""),
    );
    assert.notEqual(now, originalTable);
    const borders = (fragment, kind, expected) => {
      const found = fragment.match(
        new RegExp("<w:" + kind + ">([\\s\\S]*?)</w:" + kind + ">", "g"),
      );
      assert.equal(found?.length, 1);
      const names =
        kind === "tblBorders"
          ? ["top", "left", "bottom", "right", "insideH", "insideV"]
          : ["top", "left", "bottom", "right"];
      const lines = names.map((key) =>
        expected[key]
          ? "<w:" +
            key +
            ' w:val="single" w:sz="' +
            expected[key] +
            '" w:color="000000"/>'
          : "<w:" + key + ' w:val="nil"/>',
      );
      assert.equal(
        found[0],
        "<w:" + kind + ">" + lines.join("") + "</w:" + kind + ">",
      );
    };
    borders(now, "tblBorders", { top: 12, bottom: 12 });
    const rows = now.match(/<w:tr>[\s\S]*?<\/w:tr>/g);
    assert.equal(rows.length, 4);
    rows.forEach((row, i) => {
      const cells = row.match(/<w:tc>[\s\S]*?<\/w:tc>/g);
      assert.equal(cells.length, [3, 5, 5, 5][i]);
      for (const cell of cells)
        borders(
          cell,
          "tcBorders",
          [{ top: 12 }, { bottom: 6 }, {}, { bottom: 12 }][i],
        );
    });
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
    ["table", "preview", "verified", "table"],
  );
  assert.equal(receipts[0].header, 4);
  assert.equal(receipts[3].header, 6);
  assert.equal(receipts[1].changed, 0);
  assert.equal(receipts[2].changed, 74);
  assert.equal(new Set(receipts.map((r) => r.objectId)).size, 1);
  assert(receipts[0].objectId);
  assert.equal(receipts[2].matched, 74);
  assert(pass.shown && !pass.blocked);
  const at = (k) => pass.trace.find((r) => r.k === k);
  for (const k of ["selected", "after1", "after2", "confirm3", "Z", "S"])
    assert.equal(at(k).dirty, false, k);
  for (const k of ["after3", "after4", "Y", "beforeS"])
    assert.equal(at(k).dirty, true, k);
  assert.deepEqual(at("selected").doc, at("after2").doc);
  assert.deepEqual(at("selected").doc, at("Z").doc);
  assert(!at("after2").undo && at("Z").redo && at("Y").undo);
  assert.deepEqual(at("after3").doc, at("Y").doc);
  assert.deepEqual(at("Y").doc, at("S").doc);
  assert.notDeepEqual(at("selected").doc, at("S").doc);
  assert(
    pass.trace
      .slice(0, pass.trace.indexOf(at("saved")))
      .every((x) => x.hash === originalHash),
  );
  const main = lines(root, "main.jsonl");
  assert.equal(main.filter((r) => r.event === "unsaved" && r.cancel).length, 1);
  assert.equal(
    main.filter(
      (r) =>
        r.event === "ipc" && r.channel === "docs:writing:confirm-close" && r.ok,
    ).length,
    1,
  );
  assert.deepEqual(at("closed").doc, at("Y").doc);
  assert(at("closed").dirty && at("Y").dirty);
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
  const audit = main.filter((r) => r.event === "writeAudit");
  const saves = main.filter((r) => r.channel === "docs:writing:save");
  const inject = mode === "redoFail";
  assert.deepEqual(
    saves.map((e) => e.event),
    inject ? ["invoke", "ipc", "invoke", "ipc"] : ["invoke", "ipc"],
  );
  assert.equal(saves.at(-1).ok, true);
  if (inject) {
    assert.equal(saves[1].ok, false);
    assert.equal(saves[1].code, "NO_SPACE");
    assert.notEqual(saves[1].requestId, saves[3].requestId);
    assert.deepEqual(
      audit.slice(0, 5).map((r) => r.op),
      ["create", "writeFile", "sync", "inject", "unlink"],
    );
    assert(audit.slice(0, 5).every((r) => r.n === audit[0].n));
    assert.notEqual(audit[5].n, audit[0].n);
    assert(
      at("failure").dirty &&
        at("failure").undo &&
        at("failure").hash === originalHash,
    );
    assert.deepEqual(at("failure").doc, at("Y").doc);
  }
  const writes = audit.slice(inject ? 5 : 0);
  assert.equal(writes[3].old, originalHash);
  assert.equal(writes[3].tmp, writes[0].n);
  assert.equal(writes[3].sha, writes[1].sha);
  assert.equal(writes[3].n, "adjacent.docx");
  assert(
    main.indexOf(saves.at(-2)) < main.indexOf(writes[0]) &&
      main.indexOf(writes[5]) < main.indexOf(saves.at(-1)),
  );
  const saveIpcMs =
    Date.parse(saves.at(-1).time) - Date.parse(saves.at(-2).time);
  assert.deepEqual(
    writes.map((r) => r.op),
    ["create", "writeFile", "sync", "tx-prepare", "tx-commit", "tx-close"],
  );
  assert.equal(writes[3].sha, at("S").hash);
  assert.equal(writes[5].code, 0);
  return {
    ids,
    receipts,
    saveIpcMs,
    saved: at("S"),
    saveCheckedMs: at("saved").ms - at("saving").ms,
  };
}
async function run() {
  assert.equal(fs.realpathSync(tmp), tmp);
  assert.equal(digest(fixture), originalHash);
  const driver = p.join(project, "tests/dw001-mx/loopback.cjs");
  assert.equal(
    digest(driver),
    "14d0dbb541725b8c416c1181b0d264ace6cf0389b1d566c689af92c44295ced1",
  );
  const edit = await require(driver).start("adjacent");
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
  const coldFile = p.join(cold, "workspace", "adjacent.docx");
  fs.copyFileSync(edit.filePath, coldFile, fs.constants.COPYFILE_EXCL);
  assert.equal(digest(coldFile), checked.saved.hash);
  assert.deepEqual(copyBundle(cold, true), inputs);
  const reopened = await launch(cold, true);
  assert.equal(reopened.cold.hash, checked.saved.hash);
  assert.deepEqual(reopened.cold.glyphs, checked.saved.glyphs);
  assert.equal(reopened.cold.text, checked.saved.text);
  assert.equal(digest(coldFile), checked.saved.hash);
  // These two caches retain original XML until the next parse. The exact saved
  // XML, including every tcPr border, was independently checked in verifyDocx.
  function liveDoc(doc) {
    const copy = structuredClone(doc);
    const target = copy.content[0];
    assert.equal(target.type, "docTable");
    delete target.attrs.originalStructure;
    for (const row of target.content) {
      for (const cell of row.content) delete cell.attrs.rawTcPr;
    }
    return copy;
  }
  assert.deepEqual(liveDoc(reopened.cold.doc), liveDoc(checked.saved.doc));
  const report = {
    mode,
    saveIpcMs: checked.saveIpcMs,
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
