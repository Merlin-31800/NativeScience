import { resolve } from 'node:path'
import shared from '../blackbox/vitest.config.mjs'

export default {
  ...shared,
  cacheDir: resolve('.tmp/onepic/cache'),
  test: {
    ...shared.test,
    include: ['tests/dw001-qa/swarm/onepic/insert.spec.mjs'],
  },
}
