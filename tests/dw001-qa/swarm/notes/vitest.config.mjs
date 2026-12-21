import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

const src = resolve('src')
const aliases = [
  'docx-engine',
  'font-metrics',
  'i18n',
  'ui',
  'electron-utils',
  'agent-core',
  'ai-provider',
]
export default defineConfig({
  cacheDir: resolve('.tmp/notes/cache'),
  test: { include: ['tests/dw001-qa/swarm/notes/headless.spec.mjs'], testTimeout: 30000 },
  resolve: {
    alias: {
      '@shared': resolve(src, 'shared'),
      '@main': resolve(src, 'main'),
      ...Object.fromEntries(aliases.map((p) => ['@genoffice/' + p, resolve(src, 'packages', p)])),
    },
  },
})
