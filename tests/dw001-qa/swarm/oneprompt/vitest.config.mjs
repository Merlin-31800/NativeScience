import { resolve } from 'node:path'
import base from '../blackbox/vitest.config.mjs'

export default {
  ...base,
  cacheDir: resolve('.tmp/oneprompt/cache'),
  test: { ...base.test, include: ['tests/dw001-qa/swarm/oneprompt/guide.spec.mjs'] },
}
