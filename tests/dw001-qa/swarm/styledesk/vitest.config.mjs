import config from "../blackbox/vitest.config.mjs";
import { resolve } from "node:path";
export default {
  ...config,
  cacheDir: resolve(".tmp/styledesk/cache"),
  test: {
    ...config.test,
    include: ["tests/dw001-qa/swarm/styledesk/registry.spec.mjs"],
  },
};
