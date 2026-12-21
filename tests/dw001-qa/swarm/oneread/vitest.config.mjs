import config from '../blackbox/vitest.config.mjs'

export default {
  ...config,
  cacheDir: '.tmp/oneread/cache',
  test: { ...config.test, include: ['tests/dw001-qa/swarm/oneread/*.spec.mjs'] },
}
