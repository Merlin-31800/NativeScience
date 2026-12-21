const { getDefaultConfig } = require("expo/metro-config");
const path = require("path");
const config = getDefaultConfig(__dirname);
if (!config.resolver.assetExts.includes("woff2"))
  config.resolver.assetExts.push("woff2");
config.watchFolders = [path.resolve(__dirname, "../..")];
config.resolver.nodeModulesPaths = [
  path.resolve(__dirname, "node_modules"),
  path.resolve(__dirname, "../../node_modules"),
];
// Shared source must use the mobile React instance.
config.resolver.extraNodeModules = {
  react: path.resolve(__dirname, "node_modules/react"),
  "react-native": path.resolve(__dirname, "node_modules/react-native"),
};
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === "tweetnacl")
    return {
      type: "sourceFile",
      filePath: require.resolve("tweetnacl", { paths: [__dirname] }),
    };
  return context.resolveRequest(context, moduleName, platform);
};
module.exports = config;
