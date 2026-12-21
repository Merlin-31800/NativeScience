import { defineConfig } from '@playwright/test'

/**
 * 子代理模块 UI E2E（Electron 真实应用 + 本地脚本化 Mock LLM）。
 * 目录位于顶层 e2e/，不落入 bun test（tests/）与 vitest（tests/dom/）扫描范围。
 * 运行：npm run build && npm run test:ui-e2e
 */
export default defineConfig({
  testDir: '.',
  testMatch: '*.e2e.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 240_000,
  expect: { timeout: 20_000 },
  outputDir: '../test-results/ui-e2e',
  reporter: [['list'], ['json', { outputFile: '../test-results/ui-e2e-report.json' }]],
  use: {
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
})
