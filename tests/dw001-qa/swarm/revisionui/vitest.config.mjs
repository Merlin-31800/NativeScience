import { mkdirSync, mkdtempSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'
const root = process.cwd()
const tmp = resolve(root, '.tmp/revisionui')
mkdirSync(tmp, { recursive: true })
process.env.DW_TOOLS_DIR = mkdtempSync(tmp + '/live-')
export default defineConfig({
  root,
  cacheDir: tmp + '/cache',
  test: {
    include: ['tests/dw001-qa/swarm/revisionui/*.spec.mjs'],
    environment: 'node',
    testTimeout: 30000,
    maxWorkers: 1,
    minWorkers: 1,
  },
  resolve: {
    alias: Object.fromEntries(
      [
        'shared',
        'main',
        'packages/docx-engine',
        'packages/font-metrics',
        'packages/i18n',
        'packages/ui',
        'packages/electron-utils',
        'packages/agent-core',
        'packages/ai-provider',
      ].map((s) => ['@' + s.replace('packages/', 'genoffice/'), resolve(root, 'src', s)]),
    ),
  },
})
