// Regenerates migrations/0001_better-auth.sql from the plugin set in src/auth.ts.
//
// Why this file exists: the Worker builds its auth instance per request, so
// src/auth.ts exports a factory that needs the real environment. Better Auth's
// CLI, however, imports a file that exports one finished instance. This file is
// that instance, built from the same options with placeholder values, and an
// in-memory SQLite handle only so the CLI can pick a dialect. The generated DDL
// comes from the plugins and never reads or writes D1.
//
// Run from the step folder:
//   npx auth@1.7.30 generate --config scripts/generate-auth-schema.ts \
//     --output migrations/0001_better-auth.sql --yes
//
// Then read the diff and commit it. test/auth-schema.spec.ts fails if the
// committed migration drifts from the plugin set.
import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { authOptions, type AuthEnv } from "../src/auth";

// Only baseURL-independent DDL matters here, but the plugin validates its
// settings, so the values must be plausible. The secret is a placeholder: this
// file never runs in the Worker and never signs anything.
const schemaGenerationEnv = {
	AUTH_DB: {} as D1Database,
	BETTER_AUTH_URL: "http://localhost:8787",
	BETTER_AUTH_SECRET: "schema-generation-placeholder-not-a-real-secret",
	// Placeholders: schema generation never calls the resolver.
	CIMD_RESOLVER_URL: "http://127.0.0.1:8790/resolve",
	CIMD_RESOLVER_SECRET: "schema-generation-placeholder-not-a-real-secret",
} satisfies AuthEnv;

export const auth = betterAuth({
	...authOptions(schemaGenerationEnv),
	// The CLI refuses the default in-memory adapter, so give it a real SQLite
	// dialect. It stays in memory: nothing is written anywhere.
	database: new DatabaseSync(":memory:"),
});
