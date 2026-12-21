import base from '../application/vitest.config.mjs'
export default {
  ...base,
  cacheDir: '.tmp/onetoc/cache',
  test: { ...base.test, include: ['tests/dw001-qa/swarm/{onetoc,aitoc}/*.spec.mjs'] },
}
