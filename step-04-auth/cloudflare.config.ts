import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "learn-mcp-step-04",
		compatibilityDate: "2026-12-11",
		entrypoint: "src/index.ts",
		env: {
			// TEMPORARY: this ID is still Step 03's namespace, kept only so the
			// local Miniflare tests run during the migration gate. Before Step 04
			// is deployed, create learn-mcp-step-04-notes and replace this ID, so
			// the two steps never share a namespace.
			NOTES: bindings.kv({
				id: "fbec0e0724a04de3b3d9b137ac8f848c",
			}),
			// Auth data only (users, sessions, OAuth clients). Business data lives
			// in Neon from step 5 on; notes stay in KV.
			AUTH_DB: bindings.d1({
				id: "3d8264ab-611b-4359-ae9b-bbb8cbafb57b",
			}),
		},
	},
});
