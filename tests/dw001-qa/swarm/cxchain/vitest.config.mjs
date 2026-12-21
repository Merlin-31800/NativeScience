import config from "../blackbox/vitest.config.mjs";
export default {
  ...config,
  cacheDir: ".tmp/cxchain/cache",
  test: {
    ...config.test,
    testTimeout: 180000,
    include: ["tests/dw001-qa/swarm/cxchain/chain.spec.mjs"],
  },
};
