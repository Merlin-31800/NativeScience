import base from '../application/vitest.config.mjs'
export default {
  ...base,
  cacheDir: '.tmp/aifield/cache',
  test: { ...base.test, include: ['tests/dw001-qa/swarm/aifield/*.spec.mjs'] },
}
