import base from '../application/vitest.config.mjs'
export default {
  ...base,
  test: { ...base.test, include: ['tests/dw001-qa/swarm/wpalt/*.spec.mjs'] },
}
