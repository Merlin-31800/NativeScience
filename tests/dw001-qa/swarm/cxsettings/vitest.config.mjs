import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  esbuild: { jsx: 'automatic' },
  test: {
    include: ['tests/dw001-qa/swarm/cxsettings/**/*.domtest.tsx'],
    environment: 'happy-dom',
    globals: true,
  },
  resolve: { alias: { '@shared': resolve('src/shared') } },
})
