// Gate 7d: Client ID Metadata Documents end to end in the Worker runtime.
//
// The Worker's cimd() plugin talks to the Node resolver through
// src/cimd.ts. Here the resolver call is served in-process by the exact same
// createCimdResolveHandler the Node service uses (cimd-resolver/handler.ts),
// with only the upstream HTTPS fetch injected. That covers the signing
// protocol, payload validation, redirect refusal, size and time limits, and a
// real client registration into D1 through Better Auth's plugin. The Node-only
// guarantees (DNS resolution once, private-address rejection, IP pinning and
// TLS hostname verification) are tested in cimd-resolver/test/node.spec.ts.
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import rateLimitSql from "../migrations/0002_rate-limit.sql?raw";
import migrationSql from "../migrations/0001_better-auth.sql?raw";
import {
	CIMD_MAX_METADATA_BYTES,
	CIMD_MAX_RESOLVER_RESPONSE_BYTES,
	CIMD_REQUEST_HEADER_ALLOWLIST,
	CIMD_RESOLVER_PATH,
	CIMD_RESOLVER_SIGNATURE_HEADERS,
	cimdResolverSignatureInput,
	isRefusedCimdRedirectStatus,
	signCimdResolverRequest,
} from "../cimd-resolver/protocol";
import {
	createCimdResolveHandler,
	type CimdResolverOptions,
} from "../cimd-resolver/handler";
import { createAuth, type AuthEnv } from "../src/auth";
import { createCimdTransport } from "../src/cimd";
import worker from "../src/index";

const BASE_URL = "https://example.workers.dev";
const SECRET = "test-only-secret-with-at-least-32-chars";
const CIMD_SECRET = "test-only-cimd-resolver-secret-32-chars";
const CIMD_URL = "https://resolver.example/resolve";
const CLIENT_ID = "https://client.example/oauth/client.json";
const CALLBACK = "https://client.example/callback";
const CHATGPT_CLIENT_ID = "https://chatgpt.com/oauth/client.json";
const CHATGPT_CALLBACK =
	"https://chatgpt.com/connector_platform_oauth_redirect";
const PASSWORD = "correct-horse-battery-staple";

// Snapshot of https://chatgpt.com/oauth/client.json (2026-12-20). ChatGPT's
// real metadata uses private_key_jwt with a jwks_uri, a cross-origin logo and
// an extra grant type, so an abbreviated fixture would miss profile checks.
const chatgptMetadata = {
	client_id: CHATGPT_CLIENT_ID,
	client_uri: "https://chatgpt.com/",
	client_ip_ranges_uri:
		"https://openai.com/chatgpt-connectors-oauth.json",
	redirect_uris: [CHATGPT_CALLBACK],
	client_name: "ChatGPT",
	logo_uri:
		"https://persistent.oaistatic.com/sonic/misc/openai-logo.png",
	token_endpoint_auth_method: "private_key_jwt",
	token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
	grant_types: [
		"authorization_code",
		"refresh_token",
		"urn:ietf:params:oauth:grant-type:jwt-bearer",
	],
	response_types: ["code"],
	token_endpoint_auth_signing_alg: "RS256",
	jwks_uri: "https://chatgpt.com/oauth/jwks.json",
};

function authEnv(overrides: Partial<AuthEnv> = {}): AuthEnv {
	return {
		AUTH_DB: env.AUTH_DB,
		BETTER_AUTH_URL: BASE_URL,
		BETTER_AUTH_SECRET: SECRET,
		CIMD_RESOLVER_URL: CIMD_URL,
		CIMD_RESOLVER_SECRET: CIMD_SECRET,
		...overrides,
	};
}

function workerEnv(overrides: Partial<Env> = {}): Env {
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

beforeAll(async () => {
	await env.AUTH_DB.exec(migrationSql);
	await env.AUTH_DB.exec(rateLimitSql);
});

// A minimal valid MCP 2026-07-28 CIMD document. Paths vary per case so the
// plugin's in-memory metadata cache never leaks a result between tests.
function metadataDocument(clientId = CLIENT_ID, overrides: Record<string, unknown> = {}) {
	return {
		client_id: clientId,
		client_name: "CIMD test client",
		redirect_uris: [CALLBACK],
		token_endpoint_auth_method: "none",
		...overrides,
	};
}

function jsonResponse(
	body: unknown,
	headers: Record<string, string> = { "content-type": "application/json" },
) {
	return new Response(JSON.stringify(body), { status: 200, headers });
}

type ResolverOptions = Omit<CimdResolverOptions, "secret" | "fetchMetadata">;

function makeResolver(
	fetchMetadata: CimdResolverOptions["fetchMetadata"],
	options: ResolverOptions = {},
) {
	return createCimdResolveHandler({
		secret: CIMD_SECRET,
		fetchMetadata,
		...options,
	});
}

// Adapts the in-process resolver handler to the global fetch signature the
// Worker transport calls, so the transport signs and parses real replies.
function resolverFetch(handler: (request: Request) => Promise<Response>) {
	return (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		expect(url).toBe(CIMD_URL);
		return handler(
			new Request(url, {
				method: init?.method ?? "GET",
				headers: init?.headers,
				body: init?.body,
				signal: init?.signal ?? undefined,
			}),
		);
	}) as typeof fetch;
}

function makeTransport(
	fetchMetadata: CimdResolverOptions["fetchMetadata"],
	options: ResolverOptions = {},
	timeoutMs?: number,
) {
	const handler = makeResolver(fetchMetadata, options);
	return createCimdTransport(
		{ CIMD_RESOLVER_URL: CIMD_URL, CIMD_RESOLVER_SECRET: CIMD_SECRET },
		resolverFetch(handler),
		timeoutMs,
	);
}

async function signedRequest(
	body: string,
	overrides: {
		secret?: string;
		timestamp?: number;
		nonce?: string;
		contentType?: string;
		method?: string;
		headers?: Record<string, string>;
	} = {},
) {
	const timestamp = overrides.timestamp ?? Math.floor(Date.now() / 1000);
	const nonce =
		overrides.nonce ?? btoa(String(Math.random())).replace(/[^A-Za-z0-9]/g, "").slice(0, 24).padEnd(24, "x");
	const signature = await signCimdResolverRequest(
		overrides.secret ?? CIMD_SECRET,
		timestamp,
		nonce,
		body,
	);
	return new Request("https://resolver.example/resolve", {
		method: overrides.method ?? "POST",
		headers: {
			"content-type": overrides.contentType ?? "application/json",
			[CIMD_RESOLVER_SIGNATURE_HEADERS.timestamp]: String(timestamp),
			[CIMD_RESOLVER_SIGNATURE_HEADERS.nonce]: nonce,
			[CIMD_RESOLVER_SIGNATURE_HEADERS.signature]: signature,
			...overrides.headers,
		},
		body: overrides.method === "GET" ? undefined : body,
	});
}

function resolverPayload(overrides: Record<string, unknown> = {}) {
	return JSON.stringify({
		url: CLIENT_ID,
		method: "GET",
		headers: { accept: "application/json" },
		...overrides,
	});
}

async function authorizeWithCimd(
	auth: ReturnType<typeof createAuth>,
	clientId: string,
	state: string,
	redirectUri = CALLBACK,
) {
	const verifier = "cimd-test-verifier-0123456789abcdefghijklmnopqrstuvwxyz";
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(verifier),
	);
	let binary = "";
	for (const byte of new Uint8Array(digest)) binary += String.fromCharCode(byte);
	const challenge = btoa(binary)
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
	const params = new URLSearchParams({
		client_id: clientId,
		redirect_uri: redirectUri,
		response_type: "code",
		code_challenge: challenge,
		code_challenge_method: "S256",
		state,
		resource: `${BASE_URL}/mcp`,
	});
	return auth.handler(
		new Request(`${BASE_URL}/api/auth/oauth2/authorize?${params}`, {
			headers: { accept: "text/html" },
		}),
	);
}

describe("CIMD resolver protocol (Worker side)", () => {
	it("round-trips a signed request through the resolver handler", async () => {
		const upstream = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			expect(String(input)).toBe(CLIENT_ID);
			expect(init?.method).toBe("GET");
			expect(init?.redirect).toBe("manual");
			expect(new Headers(init?.headers).get("accept")).toBe("application/json");
			return jsonResponse(metadataDocument(), {
				"content-type": "application/json",
				etag: '"v1"',
				"set-cookie": "session=must-not-leak",
				"x-secret": "must-not-leak",
			});
		});
		const transport = makeTransport(upstream);
		const response = await transport(CLIENT_ID, {
			method: "GET",
			headers: { accept: "application/json" },
			redirect: "manual",
		});

		expect(response.status).toBe(200);
		expect(upstream).toHaveBeenCalledTimes(1);
		expect(response.headers.get("etag")).toBe('"v1"');
		// Only allowlisted response headers cross the resolver boundary.
		expect(response.headers.get("set-cookie")).toBeNull();
		expect(response.headers.get("x-secret")).toBeNull();
		const body = (await response.json()) as Record<string, unknown>;
		expect(body.client_name).toBe("CIMD test client");
	});

	it("rejects missing, forged, stale and replayed signatures", async () => {
		const handler = makeResolver(async () => jsonResponse(metadataDocument()));
		const body = resolverPayload();

		const unsigned = new Request("https://resolver.example/resolve", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body,
		});
		expect((await handler(unsigned)).status).toBe(401);

		const forged = await signedRequest(body, { secret: "wrong-secret-wrong-secret-wrong-secret" });
		expect((await handler(forged)).status).toBe(401);

		const stale = await signedRequest(body, {
			timestamp: Math.floor(Date.now() / 1000) - 120,
		});
		const staleReply = await handler(stale);
		expect(staleReply.status).toBe(401);
		expect(await staleReply.text()).toContain("stale_timestamp");

		const nonce = "replay-nonce-0123456789abcdef";
		const first = await handler(await signedRequest(body, { nonce }));
		expect(first.status).toBe(200);
		const replay = await handler(await signedRequest(body, { nonce }));
		expect(replay.status).toBe(401);
		expect(await replay.text()).toContain("replayed_request");
	});

	it("rejects wrong methods, content types and tampered bodies before fetching", async () => {
		const upstream = vi.fn(async () => jsonResponse(metadataDocument()));
		const handler = makeResolver(upstream);

		expect(
			(
				await handler(
					new Request("https://resolver.example/resolve", { method: "GET" }),
				)
			).status,
		).toBe(405);

		const wrongType = await handler(
			await signedRequest(resolverPayload(), { contentType: "text/plain" }),
		);
		expect(wrongType.status).toBe(415);

		const request = await signedRequest(resolverPayload());
		const tampered = new Request(request, {
			body: resolverPayload({ method: "HEAD" }),
		});
		expect((await handler(tampered)).status).toBe(401);
		expect(upstream).not.toHaveBeenCalled();
	});

	it.each([
		["a non-HTTPS URL", { url: "http://client.example/oauth/client.json" }],
		["credentials in the URL", { url: "https://user:pass@client.example/client.json" }],
		["a fragment in the URL", { url: "https://client.example/client.json#frag" }],
		["a non-GET/HEAD method", { method: "POST" }],
		["an unknown top-level key", { extra: true }],
		["a non-allowlisted header", { headers: { cookie: "session=1" } }],
		["an authorization header", { headers: { authorization: "Bearer abc" } }],
		["a host header", { headers: { host: "internal.example" } }],
		["a header with a newline", { headers: { accept: "application/json\r\nx: y" } }],
		["headers that are not an object", { headers: "accept: application/json" }],
	])("refuses payload with %s", async (_name, override) => {
		const upstream = vi.fn(async () => jsonResponse(metadataDocument()));
		const handler = makeResolver(upstream);
		const reply = await handler(await signedRequest(resolverPayload(override)));
		expect(reply.status).toBe(400);
		expect(await reply.text()).toContain("invalid_request");
		expect(upstream).not.toHaveBeenCalled();
	});

	it("covers the full request header allowlist only", async () => {
		expect([...CIMD_REQUEST_HEADER_ALLOWLIST].sort()).toEqual([
			"accept",
			"if-modified-since",
			"if-none-match",
		]);
	});

	it.each([301, 302, 303, 307, 308])(
		"refuses redirect status %i and never follows it",
		async (status) => {
			expect(isRefusedCimdRedirectStatus(status)).toBe(true);
			const upstream = vi.fn(async () => {
				return new Response("moved", {
					status,
					headers: { location: "https://private.example/secret.json" },
				});
			});
			const transport = makeTransport(upstream);

			await expect(
				transport(CLIENT_ID, { method: "GET", redirect: "manual" }),
			).rejects.toThrow(/CIMD resolver refused the fetch/);
			expect(upstream).toHaveBeenCalledTimes(1);
		},
	);

	it("lets 304 Not Modified through for cached-document revalidation", async () => {
		expect(isRefusedCimdRedirectStatus(304)).toBe(false);
		const upstream = vi.fn(async () => {
			return new Response(null, {
				status: 304,
				headers: { etag: '"v1"', "cache-control": "max-age=60" },
			});
		});
		const handler = makeResolver(upstream);
		const response = await createCimdTransport(
			{ CIMD_RESOLVER_URL: CIMD_URL, CIMD_RESOLVER_SECRET: CIMD_SECRET },
			resolverFetch(handler),
		)(CLIENT_ID, {
			method: "GET",
			headers: { "if-none-match": '"v1"' },
			redirect: "manual",
		});

		expect(response.status).toBe(304);
		expect(response.headers.get("etag")).toBe('"v1"');
		expect(await response.text()).toBe("");
		expect(upstream).toHaveBeenCalledTimes(1);
	});

	it("keeps the Worker transport's own reply parser strict", async () => {
		const replies: Array<{ name: string; body: string }> = [
			{ name: "invalid JSON", body: "not json" },
			{ name: "missing ok", body: JSON.stringify({ status: 200 }) },
			{ name: "bad status", body: JSON.stringify({ ok: true, status: 99, headers: {}, body: null }) },
			{ name: "non-object headers", body: JSON.stringify({ ok: true, status: 200, headers: [], body: "{}" }) },
			{ name: "numeric body", body: JSON.stringify({ ok: true, status: 200, headers: {}, body: 123 }) },
			{ name: "CRLF header", body: JSON.stringify({ ok: true, status: 200, headers: { "content-type": "application/json\r\nx: y" }, body: "{}" }) },
			{ name: "missing 200 body", body: JSON.stringify({ ok: true, status: 200, headers: {}, body: null }) },
			{ name: "redirect status in envelope", body: JSON.stringify({ ok: true, status: 302, headers: {}, body: null }) },
			{ name: "bad error code", body: JSON.stringify({ ok: false, error: "not a code!" }) },
		];
		for (const reply of replies) {
			const fetchImpl = (async () =>
				new Response(reply.body, {
					status: 200,
					headers: { "content-type": "application/json" },
				})) as typeof fetch;
			const transport = createCimdTransport(
				{ CIMD_RESOLVER_URL: CIMD_URL, CIMD_RESOLVER_SECRET: CIMD_SECRET },
				fetchImpl,
			);
			await expect(
				transport(CLIENT_ID, { method: "GET", redirect: "manual" }),
				reply.name,
			).rejects.toThrow();
		}
	});

	it("enforces the metadata document size limit", async () => {
		const huge = JSON.stringify(
			metadataDocument(CLIENT_ID, { padding: "x".repeat(CIMD_MAX_METADATA_BYTES) }),
		);
		const upstream = vi.fn(async () => jsonResponse(JSON.parse(huge)));
		const transport = makeTransport(upstream);

		await expect(
			transport(CLIENT_ID, { method: "GET", redirect: "manual" }),
		).rejects.toThrow(/metadata_too_large/);
	});

	it("enforces the resolver reply size limit on the Worker side", async () => {
		const fetchImpl = (async () =>
			new Response("x".repeat(CIMD_MAX_RESOLVER_RESPONSE_BYTES + 100), {
				status: 200,
				headers: { "content-type": "application/json" },
			})) as typeof fetch;
		const transport = createCimdTransport(
			{ CIMD_RESOLVER_URL: CIMD_URL, CIMD_RESOLVER_SECRET: CIMD_SECRET },
			fetchImpl,
		);
		await expect(
			transport(CLIENT_ID, { method: "GET", redirect: "manual" }),
		).rejects.toThrow(/size limit/i);
	});

	it("refuses an oversized resolver request body", async () => {
		const handler = makeResolver(async () => jsonResponse(metadataDocument()), {
			maxRequestBytes: 64,
		});
		const reply = await handler(await signedRequest(resolverPayload()));
		expect(reply.status).toBe(413);
		expect(await reply.text()).toContain("request_too_large");
	});

	it("enforces the resolver timeout and reports it as transient", async () => {
		const upstream = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
			return new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () =>
					reject(new DOMException("aborted", "AbortError")),
				);
			});
		});
		const transport = makeTransport(upstream, { timeoutMs: 40 });

		const response = await transport(CLIENT_ID, {
			method: "GET",
			redirect: "manual",
		});
		expect(response.status).toBe(504);
		expect(upstream).toHaveBeenCalledTimes(1);
	});

	it("aborts a hung resolver call after the transport timeout", async () => {
		const fetchImpl = ((_input: RequestInfo | URL, init?: RequestInit) => {
			return new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () =>
					reject(new DOMException("aborted", "AbortError")),
				);
			});
		}) as typeof fetch;
		const transport = createCimdTransport(
			{ CIMD_RESOLVER_URL: CIMD_URL, CIMD_RESOLVER_SECRET: CIMD_SECRET },
			fetchImpl,
			30,
		);
		await expect(
			transport(CLIENT_ID, { method: "GET", redirect: "manual" }),
		).rejects.toThrow();
	});

	it("marks an unreachable upstream as a transient 502 for the plugin", async () => {
		const upstream = vi.fn(async () => {
			throw new TypeError("connection refused");
		});
		const transport = makeTransport(upstream);
		const response = await transport(CLIENT_ID, {
			method: "GET",
			redirect: "manual",
		});
		expect(response.status).toBe(502);
	});

	it("passes redirect: manual to the resolver fetch, which workerd requires", async () => {
		const upstream = vi.fn(async () => jsonResponse(metadataDocument()));
		const innerFetch = resolverFetch(makeResolver(upstream));
		const seenRedirects: Array<string | undefined> = [];
		const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
			seenRedirects.push(init?.redirect);
			if (init?.redirect === "error") {
				// Earlier code used redirect: "error", which workerd rejects
				// without the fetch_redirect_error compatibility flag.
				throw new TypeError(
					'Invalid redirect value. Use "follow" or "manual". To use "error", enable the fetch_redirect_error compatibility flag.',
				);
			}
			return innerFetch(input, init);
		}) as typeof fetch;
		const transport = createCimdTransport(
			{ CIMD_RESOLVER_URL: CIMD_URL, CIMD_RESOLVER_SECRET: CIMD_SECRET },
			fetchImpl,
		);

		const response = await transport(CLIENT_ID, {
			method: "GET",
			redirect: "manual",
		});
		expect(response.status).toBe(200);
		expect(seenRedirects).toEqual(["manual"]);
		expect(upstream).toHaveBeenCalledTimes(1);
	});

	it.each([301, 302, 303, 307, 308])(
		"refuses resolver redirect %i instead of following it",
		async (status) => {
			let calls = 0;
			const fetchImpl = (async () => {
				calls += 1;
				return new Response("moved", {
					status,
					headers: { location: "https://private.example/secret.json" },
				});
			}) as typeof fetch;
			const transport = createCimdTransport(
				{ CIMD_RESOLVER_URL: CIMD_URL, CIMD_RESOLVER_SECRET: CIMD_SECRET },
				fetchImpl,
			);

			await expect(
				transport(CLIENT_ID, { method: "GET", redirect: "manual" }),
			).rejects.toThrow(
				new RegExp(`CIMD resolver returned a redirect \\(HTTP ${status}\\)`),
			);
			expect(calls).toBe(1);
		},
	);

	it("reports a resolver authentication refusal without exposing the secret", async () => {
		const fetchImpl = (async () =>
			new Response(JSON.stringify({ ok: false, error: "unauthorized" }), {
				status: 401,
				headers: { "content-type": "application/json" },
			})) as typeof fetch;
		const transport = createCimdTransport(
			{ CIMD_RESOLVER_URL: CIMD_URL, CIMD_RESOLVER_SECRET: CIMD_SECRET },
			fetchImpl,
		);
		let caught: unknown;
		try {
			await transport(CLIENT_ID, { method: "GET", redirect: "manual" });
		} catch (error) {
			caught = error;
		}
		expect(String(caught)).toContain("HTTP 401, unauthorized");
		expect(String(caught)).not.toContain(CIMD_SECRET);
	});
});

describe("CIMD client registration", () => {
	it("registers a CIMD client from its metadata document and continues authorization", async () => {
		const seen: Array<{ url: string; headers: Headers; redirect: string | null; method: string }> = [];
		const fetchMetadata = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			seen.push({
				url: request.url,
				headers: request.headers,
				redirect: request.redirect,
				method: request.method,
			});
			return jsonResponse(metadataDocument(), {
				"content-type": "application/json",
				etag: '"v1"',
			});
		});
		const auth = createAuth(authEnv(), {
			cimdFetch: resolverFetch(makeResolver(fetchMetadata)),
		});

		const response = await authorizeWithCimd(auth, CLIENT_ID, "state-cimd-ok");
		expect(response.status).toBe(302);
		const location = response.headers.get("location");
		expect(location).toBeTruthy();
		expect(new URL(location ?? "", BASE_URL).pathname).toBe("/login");

		const client = await env.AUTH_DB.prepare(
			"select clientId, name, redirectUris, clientDiscoveryId, tokenEndpointAuthMethod from oauthClient where clientId = ?",
		)
			.bind(CLIENT_ID)
			.first<{
				clientId: string;
				name: string;
				redirectUris: string;
				clientDiscoveryId: string;
				tokenEndpointAuthMethod: string;
			}>();
		expect(client).toBeTruthy();
		expect(client?.clientId).toBe(CLIENT_ID);
		expect(client?.name).toBe("CIMD test client");
		expect(client?.clientDiscoveryId).toBe("cimd");
		expect(client?.tokenEndpointAuthMethod).toBe("none");
		expect(client?.redirectUris).toContain(CALLBACK);

		expect(seen).toHaveLength(1);
		expect(seen[0]?.url).toBe(CLIENT_ID);
		expect(seen[0]?.method).toBe("GET");
		expect(seen[0]?.redirect).toBe("manual");
		expect(seen[0]?.headers.get("accept")).toBe("application/json");
	});

	it("registers ChatGPT from its real CIMD metadata document", async () => {
		const seen: Array<{
			url: string;
			accept: string | null;
			redirect: string | null;
		}> = [];
		const fetchMetadata = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const request = new Request(input, init);
				seen.push({
					url: request.url,
					accept: request.headers.get("accept"),
					redirect: request.redirect,
				});
				return jsonResponse(chatgptMetadata, {
					"content-type": "application/json; charset=utf-8",
				});
			},
		);
		const auth = createAuth(authEnv(), {
			cimdFetch: resolverFetch(makeResolver(fetchMetadata)),
		});

		const response = await authorizeWithCimd(
			auth,
			CHATGPT_CLIENT_ID,
			"state-chatgpt-ok",
			CHATGPT_CALLBACK,
		);
		expect(response.status).toBe(302);
		const location = response.headers.get("location");
		expect(new URL(location ?? "", BASE_URL).pathname).toBe("/login");
		expect(seen).toHaveLength(1);
		expect(seen[0]?.url).toBe(CHATGPT_CLIENT_ID);
		expect(seen[0]?.accept).toBe("application/json");
		expect(seen[0]?.redirect).toBe("manual");

		const client = await env.AUTH_DB.prepare(
			'select clientId, name, redirectUris, tokenEndpointAuthMethod, jwksUri, grantTypes from "oauthClient" where clientId = ?',
		)
			.bind(CHATGPT_CLIENT_ID)
			.first<{
				clientId: string;
				name: string;
				redirectUris: string;
				tokenEndpointAuthMethod: string;
				jwksUri: string;
				grantTypes: string;
			}>();
		expect(client).toBeTruthy();
		expect(client?.clientId).toBe(CHATGPT_CLIENT_ID);
		expect(client?.name).toBe("ChatGPT");
		expect(client?.redirectUris).toContain(CHATGPT_CALLBACK);
		expect(client?.tokenEndpointAuthMethod).toBe("private_key_jwt");
		expect(client?.jwksUri).toBe("https://chatgpt.com/oauth/jwks.json");
		expect(client?.grantTypes).toContain("authorization_code");
	});

	it("advertises CIMD discovery while leaving dynamic registration off", async () => {
		const reply = await worker.fetch(
			new Request(`${BASE_URL}/.well-known/oauth-authorization-server/api/auth`),
			workerEnv(),
			createExecutionContext(),
		);
		expect(reply.status).toBe(200);
		const metadata = (await reply.json()) as {
			client_id_metadata_document_supported?: boolean;
			registration_endpoint?: string;
		};
		expect(metadata.client_id_metadata_document_supported).toBe(true);
		expect(metadata.registration_endpoint).toBeUndefined();
	});

	it("rejects a client_id that points at a private address without fetching", async () => {
		const fetchMetadata = vi.fn(async () => jsonResponse(metadataDocument()));
		const auth = createAuth(authEnv(), {
			cimdFetch: resolverFetch(makeResolver(fetchMetadata)),
		});
		for (const clientId of [
			"https://127.0.0.1/oauth/client.json",
			"https://169.254.169.254/latest/meta-data.json",
			"https://[::1]/oauth/client.json",
		]) {
			const response = await authorizeWithCimd(auth, clientId, "state-private");
			expect(response.status).toBe(400);
			expect(await response.text()).toContain("invalid_client");
		}
		expect(fetchMetadata).not.toHaveBeenCalled();
	});

	it("rejects malformed metadata documents without creating a client", async () => {
		const cases: Array<{
			name: string;
			path: string;
			response: () => Response;
			expectText: RegExp;
		}> = [
			{
				name: "invalid JSON",
				path: "invalid-json.json",
				response: () =>
					new Response("{not json", {
						status: 200,
						headers: { "content-type": "application/json" },
					}),
				expectText: /not valid JSON/,
			},
			{
				name: "wrong content type",
				path: "wrong-type.json",
				response: () =>
					new Response(JSON.stringify(metadataDocument(CLIENT_ID)), {
						status: 200,
						headers: { "content-type": "text/html" },
					}),
				expectText: /must be JSON/,
			},
			{
				name: "missing client_name in the 2026-07-28 profile",
				path: "missing-name.json",
				response: () =>
					jsonResponse(
						metadataDocument("https://client.example/oauth/missing-name.json", {
							client_name: undefined,
						}),
					),
				expectText: /client_name/,
			},
			{
				name: "an origin-bound field on another origin",
				path: "foreign-origin.json",
				response: () =>
					jsonResponse(
						metadataDocument("https://client.example/oauth/foreign-origin.json", {
							post_logout_redirect_uris: ["https://evil.example/logout"],
						}),
					),
				expectText: /same origin/,
			},
			{
				name: "a forbidden metadata field",
				path: "forbidden-field.json",
				response: () =>
					jsonResponse(
						metadataDocument("https://client.example/oauth/forbidden-field.json", {
							client_secret: "not-allowed",
						}),
					),
				expectText: /client_secret|MUST NOT/,
			},
			{
				name: "a redirect response",
				path: "redirect.json",
				response: () =>
					new Response("moved", {
						status: 302,
						headers: { location: "https://client.example/oauth/elsewhere.json" },
					}),
				expectText: /invalid_client/,
			},
		];

		for (const testCase of cases) {
			const clientId = `https://client.example/oauth/${testCase.path}`;
			const fetchMetadata = vi.fn(async (input: RequestInfo | URL) => {
				expect(String(input)).toBe(clientId);
				return testCase.response();
			});
			const auth = createAuth(authEnv(), {
				cimdFetch: resolverFetch(makeResolver(fetchMetadata)),
			});
			const response = await authorizeWithCimd(auth, clientId, "state-bad-doc");
			const text = await response.text();

			expect(response.status, testCase.name).toBe(400);
			expect(text, testCase.name).toMatch(testCase.expectText);
			const row = await env.AUTH_DB.prepare(
				"select clientId from oauthClient where clientId = ?",
			)
				.bind(clientId)
				.first<{ clientId: string }>();
			expect(row, testCase.name).toBeNull();
			expect(fetchMetadata, testCase.name).toHaveBeenCalledTimes(1);
		}
	});

	it("keeps the signed resolver input deterministic", async () => {
		// Guard for the protocol helper: the signature covers timestamp, nonce and body.
		const body = resolverPayload();
		const first = await signCimdResolverRequest(CIMD_SECRET, 1700000000, "nonce-0123456789abcdef", body);
		const second = await signCimdResolverRequest(CIMD_SECRET, 1700000000, "nonce-0123456789abcdef", body);
		expect(first).toBe(second);
		expect(first).not.toBe(
			await signCimdResolverRequest(CIMD_SECRET, 1700000000, "nonce-0123456789abcdee", body),
		);
		expect(cimdResolverSignatureInput(1, "n", "b")).toBe("1.n.b");
	});
});
