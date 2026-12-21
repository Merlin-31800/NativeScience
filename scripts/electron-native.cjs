// Shared by install/start/build gates and the packaged-artifact gate.
const { spawnSync } = require("node:child_process");
const { dirname } = require("node:path");
const probeSource = String.raw`
  const { createRequire } = require('node:module');
  const path = require('node:path');
  const requireApp = createRequire(path.join(process.argv[1], 'package.json'));
  try {
    if (!process.versions.electron) throw new Error('Probe is not running inside Electron');
    const SQLite = requireApp('better-sqlite3');
    const db = new SQLite(':memory:');
    try {
      db.exec('CREATE VIRTUAL TABLE native_probe USING fts5(content)');
      db.prepare('INSERT INTO native_probe(content) VALUES (?)').run('nexus native probe');
      if (db.prepare("SELECT count(*) AS n FROM native_probe WHERE native_probe MATCH 'nexus'").get().n !== 1) throw new Error('SQLite FTS5 probe failed');
      console.log(JSON.stringify({ ok: true, electron: process.versions.electron, abi: process.versions.modules, arch: process.arch, sqlite: db.prepare('SELECT sqlite_version() AS v').get().v }));
    } finally { db.close(); }
  } catch (error) { console.error(error.message); process.exitCode = 1; }
`;
function probeElectron(executable, moduleRoot) {
  const result = spawnSync(executable, ["-e", probeSource, moduleRoot], {
    cwd: dirname(executable),
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    windowsHide: true,
    encoding: "utf8",
    timeout: 20000,
  });
  if (result.error) return { ok: false, error: result.error.message };
  if (result.status !== 0)
    return {
      ok: false,
      error: String(
        result.stderr || result.stdout || `Electron exited ${result.status}`,
      ).trim(),
    };
  try {
    return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
  } catch {
    return {
      ok: false,
      error: "Electron native probe returned no valid result",
    };
  }
}
module.exports = { probeElectron };
