import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/remote*.nodecheck.ts"],
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 15000,
  },
});
