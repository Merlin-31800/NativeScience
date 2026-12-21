import { resolve } from 'node:path'
import config from '../blackbox/vitest.config.mjs'
export default {
  ...config,
  cacheDir: resolve('.tmp/oneeq/cache'),
  test: { ...config.test, include: ['tests/dw001-qa/swarm/oneeq/equation.spec.mjs'] },
}
