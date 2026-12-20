import { defineConfig } from "vitest/config";

// The CIMD resolver service and the @better-auth/cimd/node transport run in
// Node.js, not workerd, so their tests use a separate Node test project.
export default defineConfig({
	test: {
		environment: "node",
		include: ["cimd-resolver/test/**/*.spec.ts"],
		server: {
			deps: {
				inline: ["@better-auth/cimd"],
			},
		},
	},
});
