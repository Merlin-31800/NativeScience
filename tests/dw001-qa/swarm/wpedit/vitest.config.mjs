import { resolve } from 'node:path'
import shared from '../blackbox/vitest.config.mjs'

export default {
  ...shared,
  cacheDir: resolve('.tmp/wpedit/cache'),
  test: {
    ...shared.test,
    include: ['tests/dw001-qa/swarm/wpedit/edit.spec.mjs'],
  },
}
