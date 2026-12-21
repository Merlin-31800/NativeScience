import config from '../notes/vitest.config.mjs'
export default {
  ...config,
  cacheDir: process.env.DW_TOOLS_DIR + '/cache',
  test: {
    ...config.test,
    include: ['tests/dw001-qa/swarm/noteui/live.spec.mjs'],
  },
}
