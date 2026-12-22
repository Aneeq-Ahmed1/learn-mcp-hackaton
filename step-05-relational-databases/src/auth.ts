import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { assertCimdResolverEnv, createCimdTransport } from "./cimd";

// This module holds Better Auth's configuration and nothing else, so it can be
// loaded in three places: the Worker (through createAuth), the tests, and the
// schema generator in scripts/ that runs under Node. That is why it takes its
// settings as an argument instead of importing `cloudflare:workers`, which only
// exists inside the Worker runtime.
export interface AuthEnv {
	// The D1 database that holds users, sessions and OAuth clients (auth data
	// only; business data moves to Neon from step 5).
	AUTH_DB: D1Database;
	// The public origin of this Worker, for example https://learn-mcp-step-04.<acct>.workers.dev.
	BETTER_AUTH_URL: string;
	// Signs sessions and the OAuth tokens. At least 32 characters.
	BETTER_AUTH_SECRET: string;
	// HTTPS endpoint of the Node CIMD resolver service (plain http on
	// loopback is allowed while developing).
	CIMD_RESOLVER_URL: string;
	// Shared secret (at least 32 characters) that signs resolver requests.
	CIMD_RESOLVER_SECRET: string;
}

// The MCP endpoint this server protects. Issued tokens are bound to it as their
// audience, and the protected-resource metadata points clients at it.
export const MCP_PATH = "/mcp";

// A Worker's public origin, used as the OAuth issuer and to build the MCP
// resource URL. It must be a bare origin: a trailing slash or a path would make
// the token audience differ from the URL clients request, and credentials, a
// query or a hash have no meaning here. Local development is the one exception:
// plain HTTP is allowed on loopback hosts.
function assertBaseURL(raw: string): URL {
	if (!raw) {
		throw new Error(
			"BETTER_AUTH_URL is not set. Set it to this Worker's public origin, for example https://learn-mcp-step-04.example.workers.dev.",
		);
	}

	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new Error(
			"BETTER_AUTH_URL is not a valid absolute URL. Use this Worker's origin, for example https://learn-mcp-step-04.example.workers.dev.",
		);
	}

	// `origin` drops any path, trailing slash, query, hash and credentials, so
	// comparing it with the raw value rejects all of them in one check.
	if (url.origin !== raw) {
		// The raw value is not echoed: a malformed URL may contain credentials.
		throw new Error(
			`BETTER_AUTH_URL must be a bare origin with no path, trailing slash, query, hash, or credentials. Use ${url.origin}.`,
		);
	}

	const isLoopback =
		url.hostname === "localhost" ||
		url.hostname === "127.0.0.1" ||
		url.hostname === "[::1]";
	if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback)) {
		throw new Error(
			"BETTER_AUTH_URL must use https (or http on localhost while developing).",
		);
	}

	return url;
}

function assertAuthEnv(env: AuthEnv): void {
	assertBaseURL(env.BETTER_AUTH_URL);
	if (!env.BETTER_AUTH_SECRET || env.BETTER_AUTH_SECRET.length < 32) {
		throw new Error(
			"BETTER_AUTH_SECRET must be set to at least 32 characters. Generate one with `openssl rand -base64 32` and store it with `cf workers secrets update BETTER_AUTH_SECRET`.",
		);
	}
	assertCimdResolverEnv(env);
}

// The Worker's validated origin. `assertBaseURL` guarantees `url.origin` equals
// the raw value, so this returns the same string it was given; taking it from
// the parsed URL keeps one source of truth for the auth options, the issuer and
// the routes (pages and tests read the same origin).
export function baseURLOf(env: Pick<AuthEnv, "BETTER_AUTH_URL">): string {
	return assertBaseURL(env.BETTER_AUTH_URL).origin;
}

// A checked AuthEnv built from the Worker's generated Env. Env satisfies this
// shape structurally (it has these three keys plus any others the step binds),
// so src/index.ts can call `createAuth(authEnvFrom(env))` while this module
// still avoids importing `cloudflare:workers`, which only exists in the Worker
// runtime and would break the schema script that loads it under Node.
// createAuth re-checks, because it is also called directly by the tests and the
// schema script, where authEnvFrom never runs.
export function authEnvFrom(env: AuthEnv): AuthEnv {
	assertAuthEnv(env);
	return {
		AUTH_DB: env.AUTH_DB,
		BETTER_AUTH_URL: baseURLOf(env),
		BETTER_AUTH_SECRET: env.BETTER_AUTH_SECRET,
		CIMD_RESOLVER_URL: env.CIMD_RESOLVER_URL,
		CIMD_RESOLVER_SECRET: env.CIMD_RESOLVER_SECRET,
	};
}

// The plugin set is the source of truth for the database schema: the migration
// in migrations/ is generated from exactly this list (see scripts/generate-auth-schema.ts).
// Client registration uses Client ID Metadata Documents (cimd()). Dynamic
// Client Registration stays off: @better-auth/mcp only enables it when asked.
// The metadata fetch runs in the Node resolver service because workerd cannot
// pin a validated IP while verifying TLS against the original hostname; see
// cimd-resolver/server.ts and src/cimd.ts.
export interface AuthDependencies {
	// Test seam for the resolver call; production uses the global fetch.
	cimdFetch?: typeof fetch;
}

export function authOptions(env: AuthEnv, deps: AuthDependencies = {}) {
	const baseURL = baseURLOf(env);

	return {
		baseURL,
		secret: env.BETTER_AUTH_SECRET,
		database: env.AUTH_DB,
		// Better Auth can mint a session JWT at /token and set it in a response
		// header. Session JWTs share the signing key with the OAuth access tokens,
		// so a resource server that checks only issuer and audience could accept
		// one. This server is only an OAuth resource, so it turns both off.
		disabledPaths: ["/token"],
		// Sign-in with email and password is enough for the bootcamp's local
		// testing. SSO through a company's own IdP comes later with @better-auth/sso.
		emailAndPassword: { enabled: true },
		// Better Auth only turns its rate limiter on when NODE_ENV is
		// "production", and a Worker does not set that variable, so turn it on
		// explicitly. The default rule for /sign-in and /sign-up is 3 attempts
		// per 10 seconds per client, which is what stops password guessing and
		// sign-up abuse. Every isolate must see the same counters, so they live
		// in D1 rather than in one isolate's memory (see migrations/).
		rateLimit: {
			enabled: true,
			storage: "database" as const,
		},
		advanced: {
			ipAddress: {
				// Cloudflare sets this header at the edge and overwrites any value
				// a client sends, so each browser gets its own bucket. Without
				// this, Better Auth cannot see the client IP and every caller
				// would share one bucket.
				ipAddressHeaders: ["cf-connecting-ip"],
			},
		},
		plugins: [
			// Issues the JWTs that MCP clients present as Bearer tokens, and the
			// JWKS endpoint the resource server verifies them against.
			jwt({ disableSettingJwtHeader: true }),
			// Companies (tenants). The creator of a company becomes its "owner",
			// which has every permission an "admin" has.
			organization(),
			// mcp() is the OAuth 2.1 server for this MCP resource. It also serves
			// the RFC 9728 protected-resource metadata at /mcp's well-known path.
			mcp({
				loginPage: "/login",
				consentPage: "/consent",
				resource: `${baseURL}${MCP_PATH}`,
				// Every access token carries the company chosen when the user
				// connected. referenceId is the consent's company (the session's
				// active organization at consent time), never a tool argument.
				// Role is deliberately not a claim: the membership table is the
				// source of truth and is read on every request.
				customAccessTokenClaims: ({ referenceId }) =>
					typeof referenceId === "string" && referenceId.length > 0
						? { org_id: referenceId }
						: {},
				// After sign-in, a user who has not chosen a company yet goes to
				// /select-company before consent, because consent is recorded per
				// company. The continuation request comes back here with
				// isContinuation: true, which is why shouldRedirect re-reads the
				// session instead of trusting the earlier call.
				postLogin: {
					page: "/select-company",
					shouldRedirect: ({ session }) =>
						typeof session.activeOrganizationId !== "string",
					consentReferenceId: ({ session }) =>
						typeof session.activeOrganizationId === "string"
							? session.activeOrganizationId
							: undefined,
				},
				// This Worker builds a fresh auth instance for every request, so each
				// instance has its own adapter. The default "adapter" scope would
				// re-check the seeded oauthResource row on every request; "process"
				// shares the seed mark across those instances. A failed seed is not
				// marked, so it still retries.
				resourceSeedScope: "process",
			}),
			// Clients identify themselves with an HTTPS client_id URL that points
			// at their metadata document (MCP 2026-07-28 profile). The document is
			// fetched through the authenticated Node resolver service, never by
			// the Worker directly (see src/cimd.ts). Dynamic Client Registration
			// stays disabled, as the current spec prefers CIMD.
			cimd({
				fetchClientMetadataResource: createCimdTransport(env, deps.cimdFetch),
				metadataProfile: "mcp-2026-07-28",
			}),
		],
	};
}

// One instance per request: the Worker's env bindings only exist while a
// request is being served, and a module-level instance would capture the first
// request's env and reuse it for every later caller.
export function createAuth(env: AuthEnv, deps: AuthDependencies = {}) {
	assertAuthEnv(env);
	return betterAuth(authOptions(env, deps));
}

export type Auth = ReturnType<typeof createAuth>;
