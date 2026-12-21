import base from '../application/vitest.config.mjs'
export default {
  ...base,
  cacheDir: '.tmp/aitoc/cache',
  test: { ...base.test, include: ['tests/dw001-qa/swarm/aitoc/*.spec.mjs'] },
}
