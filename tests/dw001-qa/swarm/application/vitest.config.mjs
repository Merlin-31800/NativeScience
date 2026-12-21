import { resolve } from "node:path";
import { defineConfig } from "vitest/config";
const root = process.cwd();
export default defineConfig({
  root,
  cacheDir: resolve(root, ".tmp/trycases/cache"),
  test: {
    include: ["tests/dw001-qa/swarm/application/storage.spec.mjs"],
    environment: "node",
    testTimeout: 30000,
    hookTimeout: 30000,
    maxWorkers: 1,
    minWorkers: 1,
  },
  resolve: {
    alias: Object.fromEntries(
      [
        "shared",
        "main",
        "packages/docx-engine",
        "packages/font-metrics",
        "packages/i18n",
        "packages/ui",
        "packages/electron-utils",
        "packages/agent-core",
        "packages/ai-provider",
      ].map((s) => [
        "@" + s.replace("packages/", "genoffice/"),
        resolve(root, "src", s),
      ]),
    ),
  },
});
