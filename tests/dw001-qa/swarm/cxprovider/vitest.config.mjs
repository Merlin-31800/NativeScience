import { resolve } from 'node:path'
import config from '../blackbox/vitest.config.mjs'
export default {
  ...config,
  cacheDir: resolve('.tmp/cxprovider/cache'),
  test: { ...config.test, include: ['tests/dw001-qa/swarm/cxprovider/provider.spec.mjs'] },
}
