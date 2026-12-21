import base from '../blackbox/vitest.config.mjs'
export default {
  ...base,
  cacheDir: '.tmp/edauto/cache',
  test: { ...base.test, include: ['tests/dw001-qa/swarm/edauto/*.spec.mjs'] },
}
