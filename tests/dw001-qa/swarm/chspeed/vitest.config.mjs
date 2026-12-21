import config from '../blackbox/vitest.config.mjs'
export default {
  ...config,
  cacheDir: '.tmp/chspeed/cache',
  test: { ...config.test, include: ['tests/dw001-qa/swarm/chspeed/sheets.spec.mjs'] },
}
