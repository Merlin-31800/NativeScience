import { resolve } from 'node:path'
import config from '../blackbox/vitest.config.mjs'

export default {
  ...config,
  cacheDir: resolve('.tmp/cxguard/cache'),
  test: { ...config.test, include: ['tests/dw001-qa/swarm/cxguard/*.spec.mjs'] },
}
