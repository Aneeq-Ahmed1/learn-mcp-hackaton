import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-04",
		compatibilityDate: "2026-12-11",
		entrypoint: "src/index.ts",
		env: {
			// Step 04's own namespace: learn-mcp-step-04-notes.
			NOTES: bindings.kv({
				id: "0c350224653d49278d94317ce80f0a99",
			}),
			// Auth data only (users, sessions, OAuth clients). Business data lives
			// in Neon from step 5 on; notes stay in KV.
			AUTH_DB: bindings.d1({
				id: "3d8264ab-611b-4359-ae9b-bbb8cbafb57b",
			}),
			// This Worker's exact public origin: a bare URL with no path,
			// trailing slash, query or hash. It is a plain variable, not a
			// secret: this is the local default, and each fork commits its own
			// origin (for example https://learn-mcp-step-04.<account>.workers.dev).
			// .dev.vars can override it while developing, so the type is
			// `string`, not the literal default.
			BETTER_AUTH_URL: bindings.text<string>(
				"https://learn-mcp-step-04.dabros031.workers.dev",
			),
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
