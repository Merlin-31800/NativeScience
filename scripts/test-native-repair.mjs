// Deliberately reproduce npm replacing Electron SQLite with a Node ABI build.
// Always preserve a known-good binary and restore it if the experiment fails.
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { probeElectron } from "./electron-native.cjs";
const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const moduleRoot = dirname(require.resolve("better-sqlite3/package.json"));
const binary = join(moduleRoot, "build", "Release", "better_sqlite3.node");
const backup = join(root, ".tmp", "electron-sqlite-known-good.node");
const evidence = [];
const electron = require("electron");
const baseline = probeElectron(electron, root);
assert.equal(baseline.ok, true);
await mkdir(join(root, ".tmp"), { recursive: true });
await copyFile(binary, backup);
let success = false;
function run(file, args, cwd = root) {
  const result = spawnSync(process.execPath, [file, ...args], {
    cwd,
    env: { ...process.env },
    windowsHide: true,
    encoding: "utf8",
    timeout: 180000,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error?.message,
  };
}
try {
  let install = run(
    require.resolve("prebuild-install/bin.js"),
    [
      "--runtime=node",
      `--target=${process.versions.node}`,
      `--arch=${process.arch}`,
      `--platform=${process.platform}`,
    ],
    moduleRoot,
  );
  if (install.status !== 0) {
    evidence.push({
      phase: "node_prebuild_unavailable_compiling_locally",
      status: install.status,
    });
    install = run(
      require.resolve("node-gyp/bin/node-gyp.js"),
      [
        "rebuild",
        "--release",
        `--target=${process.versions.node}`,
        `--arch=${process.arch}`,
      ],
      moduleRoot,
    );
  }
  assert.equal(install.status, 0, install.stderr);
  const incompatible = probeElectron(electron, root);
  assert.equal(
    incompatible.ok,
    false,
    "Fault injection must actually reproduce the Electron ABI mismatch",
  );
  evidence.push({ phase: "reproduced", ...incompatible });
  const rejected = run(join(root, "scripts", "ensure-electron-native.mjs"), [
    "--check",
  ]);
  assert.notEqual(rejected.status, 0);
  evidence.push({ phase: "check_rejects_node_abi", ...rejected });
  const repaired = process.env.npm_execpath
    ? run(process.env.npm_execpath, ["run", "build"])
    : run(join(root, "scripts", "ensure-electron-native.mjs"), []);
  evidence.push({ phase: "automatic_repair", ...repaired });
  assert.equal(repaired.status, 0, repaired.stderr);
  const verified = probeElectron(electron, root);
  assert.equal(verified.ok, true);
  evidence.push({ phase: "electron_load_and_fts5", ...verified });
  success = true;
} finally {
  if (!success) await copyFile(backup, binary);
  await writeFile(
    join(root, "docs", "mobile", "native-repair-evidence.json"),
    JSON.stringify(
      { passed: success, baseline, evidence, restoredOnFailure: !success },
      null,
      2,
    ),
  );
}
console.log(JSON.stringify({ passed: success, evidence }));
