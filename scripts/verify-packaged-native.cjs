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
  console.log(JSON.stringify({ event: "packaged_native_verified", ...result }));
};
