import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Run the tests inside the real Workers runtime (workerd, through Miniflare)
// instead of Node, using the same wrangler.jsonc as `wrangler dev`. That means
// a test exercises the actual MCP handler, not a stand-in for it.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
    }),
  ],
});
