import { resolve } from "node:path";
import config from "../blackbox/vitest.config.mjs";
export default {
  ...config,
  cacheDir: resolve(".tmp/commentui/cache"),
  test: {
    ...config.test,
    include: ["tests/dw001-qa/swarm/commentui/replay.spec.mjs"],
  },
};
