import base from '../blackbox/vitest.config.mjs'

export default {
  ...base,
  cacheDir: '.tmp/edtools/cache',
  test: { ...base.test, include: ['tests/dw001-qa/swarm/edtools/*.spec.mjs'] },
}
