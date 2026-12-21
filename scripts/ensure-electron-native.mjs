import { createRequire } from "node:module";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { probeElectron } from "./electron-native.cjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
export function ensureCompatibleNative({ checkOnly = false, probe, repair }) {
  const before = probe();
  if (before.ok) return { ...before, repaired: false };
  if (checkOnly)
    throw new Error(
      `Electron SQLite compatibility check failed: ${before.error}`,
    );
  repair(before);
  const after = probe();
  if (!after.ok)
    throw new Error(
      `Electron SQLite remains incompatible after rebuilding. Build stopped: ${after.error}`,
    );
  return { ...after, repaired: true };
}
function runNodeScript(file, args = []) {
  const result = spawnSync(process.execPath, [file, ...args], {
    cwd: root,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    windowsHide: true,
    stdio: "inherit",
    timeout: 180000,
  });
  if (result.error || result.status !== 0)
    throw new Error(
      `Native dependency preparation failed (${result.error?.message ?? result.status}). Close running NEXUS processes if the binary is locked, then run npm run native:repair.`,
    );
}
export function main() {
  const checkOnly = process.argv.includes("--check");
  let executable;
  try {
    executable = require("electron");
  } catch (error) {
    if (checkOnly) throw error;
    runNodeScript(
      join(dirname(require.resolve("electron/package.json")), "install.js"),
    );
    executable = require("electron");
  }
  const expectedVersion = require("electron/package.json").version;
  const result = ensureCompatibleNative({
    checkOnly,
    probe: () => {
      const result = probeElectron(executable, root);
      if (result.ok && result.electron !== expectedVersion)
        return {
          ok: false,
          error: `Installed Electron binary ${result.electron} differs from package ${expectedVersion}`,
        };
      return result;
    },
    repair: (before) => {
      console.warn(
        `[native] SQLite is incompatible with Electron ${expectedVersion}; rebuilding for ${process.platform}/${process.arch}.`,
      );
      // Force is intentional: node-gyp/npm can replace the binary while leaving
      // @electron/rebuild's old cache marker intact.
      const cli = join(dirname(require.resolve("@electron/rebuild")), "cli.js");
      runNodeScript(cli, [
        "--force",
        "--only",
        "better-sqlite3",
        "--version",
        expectedVersion,
        "--arch",
        process.arch,
        "--module-dir",
        root,
      ]);
    },
  });
  console.log(JSON.stringify({ event: "electron_native_verified", ...result }));
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
