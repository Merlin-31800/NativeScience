import { resolve } from "node:path";
import config from "../blackbox/vitest.config.mjs";
export default {
  ...config,
  cacheDir: resolve(".tmp/commentdesk/cache"),
  test: {
    ...config.test,
    include: ["tests/dw001-qa/swarm/commentdesk/replay.spec.mjs"],
  },
};
