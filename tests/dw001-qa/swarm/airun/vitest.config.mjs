import { resolve } from 'node:path'
import config from '../blackbox/vitest.config.mjs'
export default {
  ...config,
  cacheDir: resolve('.tmp/airun/cache'),
  test: {
    ...config.test,
    testTimeout: 240000,
    include: ['tests/dw001-qa/swarm/airun/run.spec.mjs'],
  },
}
