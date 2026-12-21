import { resolve } from 'node:path'
import shared from '../blackbox/vitest.config.mjs'

export default {
  ...shared,
  cacheDir: resolve('.tmp/ainote/cache'),
  test: {
    ...shared.test,
    include: ['tests/dw001-qa/swarm/ainote/notes.spec.mjs'],
  },
}
