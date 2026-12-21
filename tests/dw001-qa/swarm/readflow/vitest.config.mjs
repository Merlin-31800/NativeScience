import { resolve } from 'node:path'
import base from '../blackbox/vitest.config.mjs'

export default {
  ...base,
  cacheDir: resolve('.tmp/readflow/cache'),
  test: { ...base.test, include: ['tests/dw001-qa/swarm/readflow/read.spec.mjs'] },
}
