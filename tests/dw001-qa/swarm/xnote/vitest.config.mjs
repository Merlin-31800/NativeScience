import config from '../application/vitest.config.mjs'
export default { ...config, cacheDir: '.tmp/xnote-cache',
  test: { ...config.test, include: ['tests/dw001-qa/swarm/xnote/registry.spec.mjs'] } }
