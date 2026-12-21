import config from '../blackbox/vitest.config.mjs'

export default {
  ...config,
  cacheDir: '.tmp/genfeed/cache',
  test: { ...config.test, include: ['tests/dw001-qa/swarm/genfeed/*.spec.mjs'] },
}
