import config from '../blackbox/vitest.config.mjs'
export default {
  ...config,
  cacheDir: '.tmp/edtab/cache',
  test: { ...config.test, include: ['tests/dw001-qa/swarm/edtab/*.spec.mjs'] },
}
