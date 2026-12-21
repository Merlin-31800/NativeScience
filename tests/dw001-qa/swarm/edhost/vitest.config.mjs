import config from '../blackbox/vitest.config.mjs'

export default {
  ...config,
  cacheDir: '.tmp/edhost/cache',
  test: { ...config.test, include: ['tests/dw001-qa/swarm/edhost/*.spec.mjs'] },
}
