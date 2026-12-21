import { defineConfig } from 'vitest/config'
import common from '../blackbox/vitest.config.mjs'

export default defineConfig({
  ...common,
  cacheDir: '.tmp/createdesk/cache',
  test: { ...common.test, include: ['tests/dw001-qa/swarm/createdesk/create.spec.mjs'] },
})
