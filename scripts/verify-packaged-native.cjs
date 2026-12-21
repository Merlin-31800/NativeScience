const { join } = require("node:path");
const { existsSync } = require("node:fs");
const { probeElectron } = require("./electron-native.cjs");
module.exports = async (context) => {
  const platform = context.electronPlatformName;
  if (platform !== process.platform)
    throw new Error(
      "Native artifact acceptance must run on the target OS before packaging.",
    );
  const name = context.packager.appInfo.productFilename;
  const executable =
    platform === "win32"
      ? join(context.appOutDir, `${name}.exe`)
      : platform === "darwin"
        ? join(context.appOutDir, `${name}.app`, "Contents", "MacOS", name)
        : join(context.appOutDir, context.packager.executableName ?? name);
  const resources =
    platform === "darwin"
      ? join(context.appOutDir, `${name}.app`, "Contents", "Resources")
      : join(context.appOutDir, "resources");
  const app = join(
    resources,
    existsSync(join(resources, "app.asar")) ? "app.asar" : "app",
  );
  const result = probeElectron(executable, app);
  if (!result.ok)
    throw new Error(
      `Packaged SQLite native module failed the actual Electron/FTS5 probe: ${result.error}`,
    );

  // Fail the build instead of emitting a silently broken package when cats runtime
  // staging (stage:cats-runtime) or sidecar resources were not produced.
  const requiredCatsResources = [
    join(resources, "cats-runtime", "cats", "__init__.py"),
    join(resources, "cats-runtime", platform === "win32" ? "python" : "python", platform === "win32" ? "python.exe" : "bin"),
    join(resources, "sidecar", "cats_host.py"),
    join(resources, "sidecar", "src", "nexus_browser_service", "__init__.py"),
  ];
  const missingCatsResources = requiredCatsResources.filter((p) => !existsSync(p));
  if (missingCatsResources.length > 0) {
    throw new Error(
      `Packaged cats runtime resources are missing (run stage:cats-runtime before packaging): ${missingCatsResources.join(", ")}`,
    );
  }
  console.log(
    JSON.stringify({
      event: "packaged_native_verified",
      ...result,
      catsRuntimeResources: "ok",
    }),
  );
};
