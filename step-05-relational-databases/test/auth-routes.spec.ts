// Gate 7c-2: the Worker's routing. `/mcp` stays with the MCP handler (the 86
// tests in mcp.spec.ts already drive the real default export, so they prove
// that path still behaves the same, including its OAuth token check), and every
// other request goes to the Worker's own pages or to Better Auth, which serves
// the OAuth discovery documents and the endpoints those pages call.
//
// The tests call the default export directly and pass their own Env, so a
// missing or invalid variable can be tested without touching the real one.
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import migrationSql from "../migrations/0001_better-auth.sql?raw";
import rateLimitSql from "../migrations/0002_rate-limit.sql?raw";
import worker from "../src/index";

// HTTPS, because the deployed Worker uses it, and assertBaseURL only allows
// plain HTTP on loopback. The secret is long enough for validation to pass.
const BASE_URL = "https://example.workers.dev";
const SECRET = "test-only-secret-with-at-least-32-chars";
const CIMD_SECRET = "test-only-cimd-resolver-secret-32-chars";
const CIMD_URL = "https://resolver.example/resolve";

// A full Env, so the tests can call the same fetch the platform calls while
// still controlling the auth variables (for example to omit the secret).
function testEnv(overrides: Partial<Env> = {}): Env {
	return {
		AUTH_DB: env.AUTH_DB,
		DATABASE_URL: env.DATABASE_URL,
		BETTER_AUTH_URL: BASE_URL,
		BETTER_AUTH_SECRET: SECRET,
		CIMD_RESOLVER_URL: CIMD_URL,
		CIMD_RESOLVER_SECRET: CIMD_SECRET,
		...overrides,
	};
}

async function get(path: string, authEnv: Env = testEnv()) {
	return worker.fetch(
		new Request(`${BASE_URL}${path}`),
		authEnv,
		createExecutionContext(),
	);
}

// The test file shares one local D1 instance, so replay the committed
// migrations once, in order, exactly as `cf d1 migrations apply` would on a
// fresh database.
beforeAll(async () => {
	await env.AUTH_DB.exec(migrationSql);
	await env.AUTH_DB.exec(rateLimitSql);
});

describe("Worker routing", () => {
	it("mounts Better Auth on /api/auth", async () => {
		const response = await get("/api/auth/get-session");

		// A visitor with no cookie has no session, so the endpoint answers 200
		// with null. Any other status would mean the handler is not mounted.
		expect(response.status).toBe(200);
		expect(await response.json()).toBeNull();
	});

	it("answers unknown paths with Better Auth's 404", async () => {
		const response = await get("/not-an-endpoint");

		expect(response.status).toBe(404);
	});

	it("serves the protected-resource metadata for /mcp", async () => {
		const response = await get("/.well-known/oauth-protected-resource");

		expect(response.status).toBe(200);
		const metadata = (await response.json()) as {
			resource: string;
			authorization_servers: string[];
		};
		// The resource is the URL clients call, not the Worker origin, so an
		// access token cannot be replayed against another path.
		expect(metadata.resource).toBe(`${BASE_URL}/mcp`);
		expect(metadata.authorization_servers).toContain(`${BASE_URL}/api/auth`);
	});

	it("serves the same metadata at the resource-specific path", async () => {
		const response = await get("/.well-known/oauth-protected-resource/mcp");

		expect(response.status).toBe(200);
		expect((await response.json()) as { resource: string }).toMatchObject({
			resource: `${BASE_URL}/mcp`,
		});
	});

	it("serves authorization-server metadata without dynamic registration", async () => {
		const response = await get(
			"/.well-known/oauth-authorization-server/api/auth",
		);

		expect(response.status).toBe(200);
		const metadata = (await response.json()) as {
			issuer: string;
			code_challenge_methods_supported?: string[];
			registration_endpoint?: string;
		};
		expect(metadata.issuer).toBe(`${BASE_URL}/api/auth`);
		// Clients must use PKCE, and with neither CIMD nor DCR enabled no
		// client can register itself yet.
		expect(metadata.code_challenge_methods_supported).toContain("S256");
		expect(metadata.registration_endpoint).toBeUndefined();
	});

	it("fails loudly when the signing secret is missing", async () => {
		const response = await get("/api/auth/get-session", {
			...testEnv(),
			BETTER_AUTH_SECRET: "",
		});

		// The message names the variable to fix, and the response never
		// contains a secret value.
		expect(response.status).toBe(500);
		const body = await response.text();
		expect(body).toContain("BETTER_AUTH_SECRET");
		expect(body).not.toContain(SECRET);
	});

	it("fails loudly when the origin is not a bare https origin", async () => {
		const response = await get("/api/auth/get-session", {
			...testEnv(),
			BETTER_AUTH_URL: "http://example.workers.dev",
		});

		expect(response.status).toBe(500);
		expect(await response.text()).toContain("BETTER_AUTH_URL");
	});
});
