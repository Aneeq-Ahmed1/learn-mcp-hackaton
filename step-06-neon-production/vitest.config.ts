import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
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

// The Worker under test has no owner database binding: the deployed Worker
// reaches Postgres only through HYPERDRIVE as the connector role. Tests still
// need the owner's dev-branch connection string for schema reset, migrations
// and seeding. Pass that one value in as a test-only Miniflare binding from the
// git-ignored .dev.vars (or an environment variable). It never enters the
// Worker configuration or production bundle.
function ownerDatabaseUrlForTests(): string | undefined {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  try {
    const vars = parseEnv(readFileSync(".dev.vars", "utf8"));
    return vars.DATABASE_URL || undefined;
  } catch {
    return undefined;
  }
}

const ownerDatabaseUrl = ownerDatabaseUrlForTests();

// Run the tests inside the real Workers runtime (workerd, through Miniflare)
// instead of Node, using the same cloudflare.config.ts as `cf dev`. That means
// a test exercises the actual MCP handler, not a stand-in for it.
export default defineConfig({
  plugins: [
    windowsCjsRequires(),
    cloudflareTest({
      config: true,
      miniflare: {
        bindings: ownerDatabaseUrl
          ? { TEST_DATABASE_URL: ownerDatabaseUrl }
          : {},
      },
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
