import config from '../blackbox/vitest.config.mjs'

export default {
  ...config,
  cacheDir: '.tmp/edlive/cache',
  test: { ...config.test, include: ['tests/dw001-qa/swarm/edlive/*.spec.mjs'] },
}
