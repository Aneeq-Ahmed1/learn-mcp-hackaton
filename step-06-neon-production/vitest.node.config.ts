import { defineConfig } from "vitest/config";

// The CIMD resolver service and the @better-auth/cimd/node transport run in
// Node.js, not workerd, so their tests use a separate Node test project.
export default defineConfig({
	test: {
		environment: "node",
		include: [
			"cimd-resolver/test/**/*.spec.ts",
			"test/**/*.node.spec.ts",
		],
		// The migration runner test talks to Neon over the network across
		// several transactions, so the default 5-second timeout is too short.
		testTimeout: 60_000,
		hookTimeout: 60_000,
		server: {
			deps: {
				inline: ["@better-auth/cimd"],
			},
		},
	},
});
