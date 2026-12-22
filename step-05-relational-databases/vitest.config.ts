import { existsSync } from "node:fs";
import path from "node:path";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig, type Plugin } from "vitest/config";

// On Windows, workerd's module fallback hands CommonJS `require("./x")` calls
// back as `/C:/.../x`. The fallback's own extension lookup misses that leading
// slash, so extensionless requires inside node-postgres (`require('./client')`)
// fail. Resolve those relative to the requiring file here; other systems and
// ordinary imports are untouched.
function windowsCjsRequires(): Plugin {
  const extensions = ["", ".js", ".cjs", ".json", "/index.js"];
  return {
    name: "windows-extensionless-cjs-requires",
    enforce: "pre",
    resolveId(source, importer) {
      if (!importer || !/^\/[A-Za-z]:\//.test(importer)) return null;
      if (!source || source.startsWith("/") || source.includes(":")) {
        return null;
      }
      const cleanImporter = importer.slice(1);
      const base = path.posix.join(path.posix.dirname(cleanImporter), source);
      for (const extension of extensions) {
        const candidate = `${base}${extension}`;
        if (existsSync(candidate)) return candidate;
      }
      return null;
    },
  };
}

// Run the tests inside the real Workers runtime (workerd, through Miniflare)
// instead of Node, using the same cloudflare.config.ts as `cf dev`. That means
// a test exercises the actual MCP handler, not a stand-in for it.
export default defineConfig({
  plugins: [
    windowsCjsRequires(),
    cloudflareTest({
      config: true,
    }),
  ],
  // The resolver's Node-only tests run under vitest.node.config.ts, because
  // node:dns, node:https and node:http do not exist in the Workers runtime.
  test: {
    include: ["test/**/*.spec.ts"],
    exclude: ["test/**/*.node.spec.ts"],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
