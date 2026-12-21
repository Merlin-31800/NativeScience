import config from '../blackbox/vitest.config.mjs'

export default {
  ...config,
  cacheDir: '.tmp/operror/cache',
  test: { ...config.test, include: ['tests/dw001-qa/swarm/operror/*.spec.mjs'] },
}
