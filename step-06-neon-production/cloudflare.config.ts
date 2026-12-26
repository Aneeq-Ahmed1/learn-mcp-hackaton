import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-06",
		// Newest date supported by the pinned workerd runtime (1.20261208.1).
		compatibilityDate: "2026-12-21",
		entrypoint: "src/index.ts",
		env: {
			// Auth data only (users, sessions, OAuth clients). This step gets its
			// own D1 database, never step 5's.
			AUTH_DB: bindings.d1({
				id: "f3ae482f-bd4b-450b-a7b1-4208dda582e5",
			}),
			// This Worker's exact public origin: a bare URL with no path,
			// trailing slash, query or hash. It is a plain variable, not a
			// secret: this is the local default, and each fork commits its own
			// origin (for example https://learn-mcp-step-06.<account>.workers.dev).
			// .dev.vars can override it while developing, so the type is
			// `string`, not the literal default.
			BETTER_AUTH_URL: bindings.text<string>(
				"https://learn-mcp-step-06.dabros031.workers.dev",
			),
			// Pooled connections to the step-06 Neon production branch through
			// the connector role (the Worker never receives the owner connection
			// string). Query caching is disabled when the Hyperdrive config is
			// created, so a cached statement can never cross companies.
			HYPERDRIVE: bindings.hyperdrive({
				// Locally, `cf dev` and the Worker tests read
				// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE from
				// the git-ignored .env (see .env.example), so the connection
				// string with the connector's password never enters this file.
				id: "61b9ee8a774541c8b5a7974529341f57",
			}),
			// Signs session cookies and OAuth tokens (at least 32 characters).
			// Never committed: .dev.vars locally, `cf workers secrets update`
			// on the deployed Worker.
			BETTER_AUTH_SECRET: bindings.secret(),
			// The Node.js CIMD resolver service (cimd-resolver/server.ts). The
			// local default is plain HTTP on loopback; a deployed Worker needs
			// that service's public HTTPS /resolve URL, so update this value (or
			// override it in .dev.vars locally) when the service is deployed.
			CIMD_RESOLVER_URL: bindings.text<string>(
				"https://desktop-s8sal71.taila0832c.ts.net/resolve",
			),
			// Shared HMAC secret (at least 32 characters) used to sign requests
			// to the resolver. Set the same value in the resolver's environment.
			// Never committed: .dev.vars locally, `cf workers secrets update`
			// on the deployed Worker.
			CIMD_RESOLVER_SECRET: bindings.secret(),
		},
	},
});
