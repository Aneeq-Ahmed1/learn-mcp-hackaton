import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Run the tests inside the real Workers runtime (workerd, through Miniflare)
// instead of Node, using the same cloudflare.config.ts as `cf dev`. That means
// a test exercises the actual MCP handler, not a stand-in for it.
export default defineConfig({
  plugins: [
    cloudflareTest({
      config: true,
    }),
  ],
  // The resolver's Node-only tests run under vitest.node.config.ts, because
  // node:dns, node:https and node:http do not exist in the Workers runtime.
  test: {
    include: ["test/**/*.spec.ts"],
  },
});
