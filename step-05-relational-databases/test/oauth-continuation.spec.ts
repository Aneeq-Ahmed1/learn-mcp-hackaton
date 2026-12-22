// Gate 7c: the Worker's own OAuth pages and the continuation they drive.
//
// The flow under test is the one a real MCP client starts:
//
//   authorize -> /login -> sign in -> /select-company -> create a company ->
//   /consent -> allow -> redirect back to the client with a code -> token
//
// Tests 5 to 9 cover the pages themselves (rendering, query verification,
// same-origin checks, HTML escaping, the deny path). Test 9b proves consent
// cannot be recorded without a session or a current membership. Test 15
// completes the whole flow through code redemption and the access token's
// audience, and test 17 runs two authorization requests at once to show their
// state never mixes. Test 7b proves repeated sign-in attempts are rate-limited.
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { makeSignature } from "better-auth/crypto";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import migrationSql from "../migrations/0001_better-auth.sql?raw";
import rateLimitSql from "../migrations/0002_rate-limit.sql?raw";
import worker from "../src/index";

const BASE_URL = "https://example.workers.dev";
const SECRET = "test-only-secret-with-at-least-32-chars";
const CIMD_SECRET = "test-only-cimd-resolver-secret-32-chars";
const CIMD_URL = "https://resolver.example/resolve";
const CALLBACK = "https://client.example/callback";
const CLIENT_NAME = "Stockroom test client";
const PASSWORD = "correct-horse-battery-staple";
const PAGE_CSP =
	"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
const CONSENT_CSP =
	"default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://client.example; base-uri 'none'; frame-ancestors 'none'";

function testEnv(): Env {
	return {
		AUTH_DB: env.AUTH_DB,
		DATABASE_URL: env.DATABASE_URL,
		BETTER_AUTH_URL: BASE_URL,
		BETTER_AUTH_SECRET: SECRET,
		CIMD_RESOLVER_URL: CIMD_URL,
		CIMD_RESOLVER_SECRET: CIMD_SECRET,
	};
}

async function call(
	path: string,
	init: RequestInit<IncomingRequestCfProperties> = {},
) {
	return worker.fetch(
		new Request(`${BASE_URL}${path}`, init),
		testEnv(),
		createExecutionContext(),
	);
}

function postForm(
	path: string,
	fields: Record<string, string>,
	cookie?: string,
	extraHeaders: Record<string, string> = {},
) {
	const headers: Record<string, string> = {
		"content-type": "application/x-www-form-urlencoded",
		accept: "text/html",
		origin: BASE_URL,
		...extraHeaders,
	};
	if (cookie) headers.cookie = cookie;
	return call(path, {
		method: "POST",
		headers,
		body: new URLSearchParams(fields).toString(),
	});
}

function getPage(path: string, cookie?: string) {
	const headers: Record<string, string> = { accept: "text/html" };
	if (cookie) headers.cookie = cookie;
	return call(path, { headers });
}

function jsonPost(path: string, body: unknown, cookie?: string) {
	const headers: Record<string, string> = {
		"content-type": "application/json",
		accept: "application/json",
		origin: BASE_URL,
	};
	if (cookie) headers.cookie = cookie;
	return call(path, {
		method: "POST",
		headers,
		body: JSON.stringify(body),
	});
}

function locationOf(response: Response): URL {
	const value = response.headers.get("location");
	if (!value) throw new Error("expected a Location header");
	return new URL(value, BASE_URL);
}

function sessionCookieOf(response: Response): string | undefined {
	return response.headers
		.getSetCookie()
		.find((cookie) => cookie.includes(".session_token="));
}

function cookieOf(response: Response): string {
	const cookie = sessionCookieOf(response)?.split(";")[0];
	if (!cookie) throw new Error("expected a session cookie");
	return cookie;
}

function base64url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeJwtPayload(token: string): Record<string, unknown> {
	const part = token.split(".")[1];
	if (!part) throw new Error("expected a JWT");
	const base64 = part.replace(/-/g, "+").replace(/_/g, "/");
	const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
	return JSON.parse(atob(padded)) as Record<string, unknown>;
}

// A server-side client registration, as a companion app's console would do:
// the create-client endpoint is a signed-in endpoint for managed clients and is
// not the dynamic registration endpoint, which stays disabled.
let clientId: string;

async function newUser(label: string) {
	const email = `${label}@example.com`;
	const signUp = await jsonPost("/api/auth/sign-up/email", {
		name: `${label} learner`,
		email,
		password: PASSWORD,
	});
	expect(signUp.status).toBe(200);
	const signIn = await jsonPost("/api/auth/sign-in/email", {
		email,
		password: PASSWORD,
	});
	expect(signIn.status).toBe(200);
	return { email, password: PASSWORD, cookie: cookieOf(signIn) };
}

beforeAll(async () => {
	await env.AUTH_DB.exec(migrationSql);
	await env.AUTH_DB.exec(rateLimitSql);

	const owner = await newUser("owner");
	const createClient = await call("/api/auth/oauth2/create-client", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json",
			origin: BASE_URL,
			cookie: owner.cookie,
		},
		body: JSON.stringify({
			client_name: CLIENT_NAME,
			redirect_uris: [CALLBACK],
			token_endpoint_auth_method: "none",
		}),
	});
	expect(createClient.status).toBe(201);
	const created = (await createClient.json()) as { client_id: string };
	clientId = created.client_id;
});

// The limiter's counters live in D1 so they are shared by every isolate. The
// tests run far faster than its 10-second windows, so every test starts from a
// clean table; the limiter itself is exercised explicitly in test 7b.
async function clearRateLimits(): Promise<void> {
	await env.AUTH_DB.prepare("DELETE FROM rateLimit").run();
}

beforeEach(clearRateLimits);

// Starts the authorization request the way an MCP client does: no session, PKCE
// S256, and the MCP resource it wants a token for. The provider answers with a
// redirect to the sign-in page carrying the signed query.
async function authorizeFor(state: string) {
	const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(verifier),
	);
	const params = new URLSearchParams({
		client_id: clientId,
		redirect_uri: CALLBACK,
		response_type: "code",
		code_challenge: base64url(new Uint8Array(digest)),
		code_challenge_method: "S256",
		state,
		resource: `${BASE_URL}/mcp`,
	});
	const response = await call(`/api/auth/oauth2/authorize?${params}`, {
		headers: { accept: "text/html" },
	});
	const loginUrl = locationOf(response);
	expect(loginUrl.pathname).toBe("/login");
	return { signedQuery: loginUrl.search.slice(1), verifier };
}

// Re-signs a provider query after a test changes one parameter, so a test can
// prove the page's own validation even when the signature verifies.
async function resignOAuthQuery(
	query: string,
	override: (params: URLSearchParams) => void,
): Promise<string> {
	const params = new URLSearchParams(query);
	params.delete("sig");
	override(params);
	const entries = [...params.entries()].sort(
		([keyA, valueA], [keyB, valueB]) => {
			if (keyA < keyB) return -1;
			if (keyA > keyB) return 1;
			if (valueA < valueB) return -1;
			if (valueA > valueB) return 1;
			return 0;
		},
	);
	const canonical = new URLSearchParams();
	for (const [key, value] of entries) canonical.append(key, value);
	params.set("sig", await makeSignature(canonical.toString(), SECRET));
	return params.toString();
}

// Redeems an authorization code with its PKCE verifier, exactly as the MCP
// client will after the browser returns to it.
function redeemCode(code: string, verifier: string) {
	return call("/api/auth/oauth2/token", {
		method: "POST",
		headers: {
			"content-type": "application/x-www-form-urlencoded",
			accept: "application/json",
			origin: BASE_URL,
		},
		body: new URLSearchParams({
			grant_type: "authorization_code",
			code,
			redirect_uri: CALLBACK,
			client_id: clientId,
			code_verifier: verifier,
		}).toString(),
	});
}

describe("OAuth pages", () => {
	it("renders the sign-in page from a signed query (test 5)", async () => {
		const { signedQuery } = await authorizeFor("state-5");

		const page = await getPage(`/login?${signedQuery}`);

		expect(page.status).toBe(200);
		expect(page.headers.get("content-type")).toContain("text/html");
		expect(page.headers.get("cache-control")).toBe("no-store");
		expect(page.headers.get("x-content-type-options")).toBe("nosniff");
		expect(page.headers.get("x-frame-options")).toBe("DENY");
		expect(page.headers.get("content-security-policy")).toBe(PAGE_CSP);

		const html = await page.text();
		// The hidden field carries the provider's signed query back unchanged.
		// Its `&` separators must be entity-escaped in the attribute.
		expect(html).toContain(
			`value="${signedQuery.replaceAll("&", "&amp;")}"`,
		);
		expect(html).toContain('action="/login"');
		expect(html).toContain('name="password"');
		expect(html).toContain('href="/sign-up?');
	});

	it("rejects a missing or tampered signed query (test 6)", async () => {
		expect((await getPage("/login")).status).toBe(400);

		const { signedQuery } = await authorizeFor("state-6");
		const tampered = await getPage(`/login?${signedQuery}&tampered=1`);

		expect(tampered.status).toBe(400);
		expect(await tampered.text()).not.toContain('name="password"');
	});

	it("refuses cross-origin form posts (test 7)", async () => {
		const { signedQuery } = await authorizeFor("state-7");
		const body = new URLSearchParams({
			email: "cross@example.com",
			password: PASSWORD,
			oauth_query: signedQuery,
		}).toString();

		const crossSite = await call("/login", {
			method: "POST",
			headers: {
				"content-type": "application/x-www-form-urlencoded",
				accept: "text/html",
				origin: "https://evil.example",
			},
			body,
		});
		expect(crossSite.status).toBe(403);
		expect(sessionCookieOf(crossSite)).toBeUndefined();

		const noOrigin = await call("/login", {
			method: "POST",
			headers: {
				"content-type": "application/x-www-form-urlencoded",
				accept: "text/html",
			},
			body,
		});
		expect(noOrigin.status).toBe(403);
		expect(sessionCookieOf(noOrigin)).toBeUndefined();

		// The same guard protects the other state-changing pages. A foreign
		// origin is refused before the body is read, so no signed query is
		// needed to prove it.
		for (const path of ["/select-company", "/consent"]) {
			const response = await call(path, {
				method: "POST",
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					accept: "text/html",
					origin: "https://evil.example",
				},
				body: "oauth_query=anything&decision=allow&name=Evil",
			});
			expect(response.status).toBe(403);
		}
	});

	it("rate-limits repeated sign-in attempts (test 7b)", async () => {
		const user = await newUser("limited");

		// newUser already used one sign-in. The next two are allowed, and the
		// fourth crosses Better Auth's 3-per-10-seconds rule for /sign-in. The
		// page must call the endpoint through auth.handler for this to happen:
		// auth.api calls bypass the router that owns the limiter.
		const attempt = () =>
			postForm("/login", { email: user.email, password: user.password });

		expect((await attempt()).status).toBe(200);
		expect((await attempt()).status).toBe(200);

		const limited = await attempt();
		expect(limited.status).toBe(429);
		expect(await limited.text()).toContain("Too many requests");
		expect(sessionCookieOf(limited)).toBeUndefined();
		// The endpoint's retry delay must reach the browser through the page.
		expect(limited.headers.get("x-retry-after")).toMatch(/^\d+$/);

		// The bucket belongs to the client, not to the whole server. A second
		// address still has its own attempts, and then its own limit. This only
		// works because the page forwards cf-connecting-ip to the handler: if
		// it dropped the header, everyone would share the one bucket that was
		// just exhausted.
		const fromOtherIp = () =>
			postForm(
				"/login",
				{ email: user.email, password: user.password },
				undefined,
				{ "cf-connecting-ip": "203.0.113.9" },
			);
		for (let i = 0; i < 3; i += 1) {
			expect((await fromOtherIp()).status).toBe(200);
		}
		expect((await fromOtherIp()).status).toBe(429);
	});

	it("requires a session and creates a company for the first authorization (test 8)", async () => {
		const user = await newUser("select");
		const { signedQuery } = await authorizeFor("state-8");

		// Without the session cookie the page sends the browser back to login,
		// keeping the signed query.
		const anonymous = await getPage(`/select-company?${signedQuery}`);
		expect(anonymous.status).toBe(302);
		const login = locationOf(anonymous);
		expect(login.pathname).toBe("/login");
		expect(login.search.slice(1)).toBe(signedQuery);

		const page = await getPage(`/select-company?${signedQuery}`, user.cookie);
		expect(page.status).toBe(200);
		expect(page.headers.get("content-security-policy")).toBe(PAGE_CSP);
		const html = await page.text();
		expect(html).toContain("Create a company");
		expect(html).toContain(`value="select&#39;s company"`);

		// A company name is user input, so it must be escaped when the next
		// page shows it. This is the only place the test trusts HTML text.
		const created = await postForm(
			"/select-company",
			{ oauth_query: signedQuery, name: "<b>Bright</b> Trading" },
			user.cookie,
		);
		expect(created.status).toBe(302);
		const consentUrl = locationOf(created);
		expect(consentUrl.pathname).toBe("/consent");

		const consent = await getPage(
			`/consent?${consentUrl.search.slice(1)}`,
			user.cookie,
		);
		expect(consent.status).toBe(200);
		const consentHtml = await consent.text();
		expect(consentHtml).toContain("&lt;b&gt;Bright&lt;/b&gt; Trading");
		expect(consentHtml).not.toContain("<b>Bright</b> Trading");
	});

	it("continues with an existing company the user belongs to (test 8b)", async () => {
		const user = await newUser("picker");
		const first = await authorizeFor("state-8b-first");

		// First authorization: create the company.
		const login = await postForm(
			"/login",
			{ email: user.email, password: user.password, oauth_query: first.signedQuery },
			user.cookie,
		);
		expect(login.status).toBe(302);
		const firstCookie = cookieOf(login);
		const created = await postForm(
			"/select-company",
			{ oauth_query: locationOf(login).search.slice(1), name: "Picker Trading" },
			firstCookie,
		);
		expect(created.status).toBe(302);

		// A second session starts with no active company, so the provider sends
		// it back to /select-company. The page must offer the company the user
		// already belongs to.
		const secondSignIn = await jsonPost("/api/auth/sign-in/email", {
			email: user.email,
			password: user.password,
		});
		expect(secondSignIn.status).toBe(200);
		const secondCookie = cookieOf(secondSignIn);

		const second = await authorizeFor("state-8b-second");
		const page = await getPage(
			`/select-company?${second.signedQuery}`,
			secondCookie,
		);
		expect(page.status).toBe(200);
		const html = await page.text();
		expect(html).toContain("Picker Trading");
		const organizationId = html.match(
			/name="organization_id" value="([^"]+)"/,
		)?.[1];
		if (!organizationId) throw new Error("no company to choose");

		const chosen = await postForm(
			"/select-company",
			{
				oauth_query: second.signedQuery,
				organization_id: organizationId,
			},
			secondCookie,
		);
		expect(chosen.status).toBe(302);
		const consentUrl = locationOf(chosen);
		expect(consentUrl.pathname).toBe("/consent");

		const consent = await getPage(
			`/consent?${consentUrl.search.slice(1)}`,
			secondCookie,
		);
		expect(consent.status).toBe(200);
		expect(await consent.text()).toContain("Picker Trading");
	});

	it("shows what consent is for and supports deny (test 9)", async () => {
		const user = await newUser("consent");
		const { signedQuery } = await authorizeFor("state-9");

		const login = await postForm(
			"/login",
			{ email: user.email, password: user.password, oauth_query: signedQuery },
			user.cookie,
		);
		expect(login.status).toBe(302);
		const sessionCookie = cookieOf(login);

		const select = await postForm(
			"/select-company",
			{ oauth_query: locationOf(login).search.slice(1), name: "Consent Co" },
			sessionCookie,
		);
		expect(select.status).toBe(302);

		const consentQuery = locationOf(select).search.slice(1);
		const page = await getPage(`/consent?${consentQuery}`, sessionCookie);
		expect(page.status).toBe(200);
		expect(page.headers.get("content-security-policy")).toBe(CONSENT_CSP);
		const html = await page.text();
		expect(html).toContain(CLIENT_NAME);
		expect(html).toContain("client.example");
		expect(html).toContain("openid");
		expect(html).toContain("offline_access");
		expect(html).toContain("Consent Co");
		// The person approving sees which account they are signed in as.
		expect(html).toContain("Signed in as");
		expect(html).toContain("consent learner");
		expect(html).toContain("consent@example.com");
		expect(html).toContain('value="allow"');
		expect(html).toContain('value="deny"');

		const denied = await postForm(
			"/consent",
			{ oauth_query: consentQuery, decision: "deny" },
			sessionCookie,
		);
		expect(denied.status).toBe(302);
		const callback = locationOf(denied);
		expect(`${callback.origin}${callback.pathname}`).toBe(CALLBACK);
		expect(callback.searchParams.get("error")).toBe("access_denied");
		expect(callback.searchParams.get("state")).toBe("state-9");
		expect(callback.searchParams.get("code")).toBeNull();
	});

	it("refuses invalid callback URLs without widening consent CSP (test 9d)", async () => {
		const user = await newUser("bad-callback");
		const { signedQuery } = await authorizeFor("state-9d");

		const login = await postForm(
			"/login",
			{ email: user.email, password: user.password, oauth_query: signedQuery },
			user.cookie,
		);
		expect(login.status).toBe(302);
		const sessionCookie = cookieOf(login);
		const select = await postForm(
			"/select-company",
			{ oauth_query: locationOf(login).search.slice(1), name: "Callback Co" },
			sessionCookie,
		);
		expect(select.status).toBe(302);
		const consentQuery = locationOf(select).search.slice(1);

		// Changing redirect_uri without a new provider signature is refused.
		const tampered = new URLSearchParams(consentQuery);
		tampered.set("redirect_uri", "https://evil.example/callback");
		const tamperedPage = await getPage(
			`/consent?${tampered.toString()}`,
			sessionCookie,
		);
		expect(tamperedPage.status).toBe(400);
		expect(tamperedPage.headers.get("content-security-policy")).toBe(PAGE_CSP);
		expect(await tamperedPage.text()).not.toContain("evil.example");

		// Even a correctly signed query cannot add a missing, malformed, or
		// non-HTTP(S) callback to the consent page's form-action list.
		const invalidRedirects: (string | null)[] = [
			null,
			"not a url",
			"javascript:alert(1)",
			"data:text/html,<script>alert(1)</script>",
			"ftp://client.example/callback",
		];
		for (const redirectUri of invalidRedirects) {
			const signed = await resignOAuthQuery(consentQuery, (params) => {
				if (redirectUri === null) params.delete("redirect_uri");
				else params.set("redirect_uri", redirectUri);
			});
			const response = await getPage(`/consent?${signed}`, sessionCookie);
			expect(response.status).toBe(400);
			expect(response.headers.get("content-security-policy")).toBe(PAGE_CSP);
			const html = await response.text();
			expect(html).not.toContain("Allow access?");
			if (redirectUri) {
				expect(response.headers.get("content-security-policy")).not.toContain(
					redirectUri,
				);
			}
		}

		// HTTP loopback callbacks are valid OAuth callbacks and keep only their
		// normalized origin in form-action.
		const httpSigned = await resignOAuthQuery(consentQuery, (params) => {
			params.set("redirect_uri", "http://localhost:3000/callback");
		});
		const httpPage = await getPage(`/consent?${httpSigned}`, sessionCookie);
		expect(httpPage.status).toBe(200);
		expect(httpPage.headers.get("content-security-policy")).toBe(
			"default-src 'none'; style-src 'unsafe-inline'; form-action 'self' http://localhost:3000; base-uri 'none'; frame-ancestors 'none'",
		);
	});

	it("keeps sign-in and sign-up errors generic so emails cannot be enumerated (test 9c)", async () => {
		const user = await newUser("enumerate");
		const { signedQuery } = await authorizeFor("state-9c");
		const signInHeaders = { "cf-connecting-ip": "203.0.113.50" };

		// Wrong password for a real account and an unknown email must produce
		// the same status and the same visible message.
		const wrongPassword = await postForm(
			"/login",
			{ email: user.email, password: "not-the-password" },
			undefined,
			signInHeaders,
		);
		const unknownEmail = await postForm(
			"/login",
			{ email: "nobody-here@example.com", password: "not-the-password" },
			undefined,
			signInHeaders,
		);
		expect(wrongPassword.status).toBe(401);
		expect(unknownEmail.status).toBe(401);
		const visibleMessage = (text: string) =>
			text.match(/<p class="error" role="alert">([^<]+)<\/p>/)?.[1];
		const wrongText = await wrongPassword.text();
		const unknownText = await unknownEmail.text();
		expect(visibleMessage(wrongText)).toBe("Email or password is incorrect.");
		expect(visibleMessage(unknownText)).toBe(visibleMessage(wrongText));
		expect(wrongText).not.toMatch(/no account|not found|user does not exist/i);
		expect(unknownText).not.toMatch(/no account|not found|user does not exist/i);

		// Signing up with an email that already has an account must not reveal
		// that it exists either.
		const duplicate = await postForm("/sign-up", {
			name: "Duplicate Learner",
			email: user.email,
			password: PASSWORD,
			oauth_query: signedQuery,
		});
		expect(duplicate.status).toBeGreaterThanOrEqual(400);
		expect(duplicate.status).toBeLessThan(500);
		expect(sessionCookieOf(duplicate)).toBeUndefined();
		const duplicateText = await duplicate.text();
		expect(duplicateText).toContain("We could not create that account.");
		expect(duplicateText).not.toMatch(/already exists|user exists|already registered/i);
	});

	it("re-checks session and membership before recording consent (test 9b)", async () => {
		const user = await newUser("consent-guard");
		const { signedQuery } = await authorizeFor("state-9b");

		// Reach a real consent query the same way a browser does.
		const login = await postForm(
			"/login",
			{ email: user.email, password: user.password, oauth_query: signedQuery },
			user.cookie,
		);
		expect(login.status).toBe(302);
		const sessionCookie = cookieOf(login);
		const select = await postForm(
			"/select-company",
			{ oauth_query: locationOf(login).search.slice(1), name: "Guard Co" },
			sessionCookie,
		);
		expect(select.status).toBe(302);
		const consentQuery = locationOf(select).search.slice(1);

		// No session: the POST must send the browser to sign in, not record a
		// consent or return a 500 from dereferencing a missing session.
		const anonymous = await postForm("/consent", {
			oauth_query: consentQuery,
			decision: "allow",
		});
		expect(anonymous.status).toBe(302);
		expect(locationOf(anonymous).pathname).toBe("/login");

		// A session whose membership was removed since the page rendered must
		// be sent back to choose a company, never have consent recorded.
		await env.AUTH_DB.prepare(
			"delete from member where userId = (select id from user where email = ?)",
		)
			.bind(user.email)
			.run();
		const removed = await postForm(
			"/consent",
			{ oauth_query: consentQuery, decision: "allow" },
			sessionCookie,
		);
		expect(removed.status).toBe(302);
		expect(locationOf(removed).pathname).toBe("/select-company");

		const consents = await env.AUTH_DB.prepare(
			"select count(*) as count from oauthConsent where userId = (select id from user where email = ?)",
		)
			.bind(user.email)
			.first<{ count: number }>();
		expect(consents?.count).toBe(0);
	});
});

describe("OAuth continuation", () => {
	it("completes the flow through a token with the MCP audience (test 15)", async () => {
		const user = await newUser("fifteen");
		const { signedQuery, verifier } = await authorizeFor("state-15");

		// U1: the page's hidden field is the provider's raw signed query, and it
		// verifies with the public helper, so the page never rebuilds it.
		await expect(verifyOAuthQueryParams(signedQuery, SECRET)).resolves.toBe(
			true,
		);

		const login = await postForm("/login", {
			email: user.email,
			password: user.password,
			oauth_query: signedQuery,
		});
		expect(login.status).toBe(302);
		const sessionCookie = cookieOf(login);

		// The provider continued the request to the post-login page, not to a
		// bare home page, and re-signed the query for that page.
		const selectUrl = locationOf(login);
		expect(selectUrl.pathname).toBe("/select-company");
		const selectQuery = selectUrl.search.slice(1);
		await expect(verifyOAuthQueryParams(selectQuery, SECRET)).resolves.toBe(
			true,
		);

		const selectPage = await getPage(
			`/select-company?${selectQuery}`,
			sessionCookie,
		);
		expect(selectPage.status).toBe(200);

		// Creating the first company sets it active and continues to consent.
		const select = await postForm(
			"/select-company",
			{ oauth_query: selectQuery, name: "Fifteen Trading" },
			sessionCookie,
		);
		expect(select.status).toBe(302);
		const consentUrl = locationOf(select);
		expect(consentUrl.pathname).toBe("/consent");
		const consentQuery = consentUrl.search.slice(1);

		const consentPage = await getPage(
			`/consent?${consentQuery}`,
			sessionCookie,
		);
		expect(consentPage.status).toBe(200);
		expect(consentPage.headers.get("content-security-policy")).toBe(
			CONSENT_CSP,
		);
		const consentHtml = await consentPage.text();
		expect(consentHtml).toContain(CLIENT_NAME);
		expect(consentHtml).toContain("Fifteen Trading");

		const consent = await postForm(
			"/consent",
			{ oauth_query: consentQuery, decision: "allow" },
			sessionCookie,
		);
		expect(consent.status).toBe(302);
		const callback = locationOf(consent);
		expect(`${callback.origin}${callback.pathname}`).toBe(CALLBACK);
		const code = callback.searchParams.get("code");
		expect(code).toBeTruthy();
		expect(callback.searchParams.get("state")).toBe("state-15");
		if (!code) throw new Error("no authorization code");

		// A code is bound to the PKCE verifier that started the request, so a
		// different verifier must not be able to redeem it. The failed attempt
		// must also leave the code usable by its rightful client.
		const wrongVerifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
		const wrong = await redeemCode(code, wrongVerifier);
		expect(wrong.status).toBe(400);
		expect(await wrong.text()).toContain("invalid_grant");

		// Redeem the code with the real PKCE verifier. The access token is a
		// JWT and must be for this server's /mcp resource, never another
		// service.
		const token = await redeemCode(code, verifier);
		expect(token.status).toBe(200);
		const tokens = (await token.json()) as { access_token: string };
		const payload = decodeJwtPayload(tokens.access_token);
		const audience = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
		expect(audience).toContain(`${BASE_URL}/mcp`);

		// The token carries the company chosen at consent time, so the resource
		// server never has to trust a company supplied by a caller, and it
		// carries no role: the membership table is read on every request.
		const organization = await env.AUTH_DB.prepare(
			"select id from organization where name = ?",
		)
			.bind("Fifteen Trading")
			.first<{ id: string }>();
		expect(organization?.id).toBeTruthy();
		expect(payload.org_id).toBe(organization?.id);
		expect(payload).not.toHaveProperty("role");
		expect(payload.iss).toBe(`${BASE_URL}/api/auth`);

		// An authorization code is single-use, so the same code cannot mint a
		// second token.
		const reused = await redeemCode(code, verifier);
		expect(reused.status).toBe(400);
		expect(await reused.text()).toContain("invalid_grant");
	});

	it("sets no cookie and does not continue when the password is wrong (15a)", async () => {
		const user = await newUser("wrong-password");
		const { signedQuery } = await authorizeFor("state-15a");

		const login = await postForm("/login", {
			email: user.email,
			password: "not-the-password",
			oauth_query: signedQuery,
		});

		expect(login.status).toBe(401);
		expect(sessionCookieOf(login)).toBeUndefined();
		expect(login.headers.get("location")).toBeNull();
	});

	it("stays an ordinary sign-in without an OAuth query (15b)", async () => {
		const user = await newUser("plain");

		const login = await postForm("/login", {
			email: user.email,
			password: user.password,
		});

		expect(login.status).toBe(200);
		expect(sessionCookieOf(login)).toBeDefined();
		expect(login.headers.get("location")).toBeNull();
	});

	it("rejects a tampered OAuth query before signing in (15c)", async () => {
		const user = await newUser("tampered");
		const { signedQuery } = await authorizeFor("state-15c");

		const login = await postForm("/login", {
			email: user.email,
			password: user.password,
			oauth_query: `${signedQuery}&tampered=1`,
		});

		expect(login.status).toBe(400);
		expect(await login.text()).toContain("invalid or has expired");
		expect(sessionCookieOf(login)).toBeUndefined();
	});

	it("continues to company selection after sign-up (test 16)", async () => {
		const { signedQuery } = await authorizeFor("state-16");
		const email = "sixteen@example.com";

		const page = await getPage(`/sign-up?${signedQuery}`);
		expect(page.status).toBe(200);
		expect(page.headers.get("content-security-policy")).toBe(PAGE_CSP);
		const html = await page.text();
		expect(html).toContain('action="/sign-up"');
		expect(html).toContain('name="name"');
		expect(html).toContain(
			`value="${signedQuery.replaceAll("&", "&amp;")}"`,
		);

		const signUp = await postForm("/sign-up", {
			name: "Sixteen Learner",
			email,
			password: PASSWORD,
			oauth_query: signedQuery,
		});

		expect(signUp.status).toBe(302);
		expect(sessionCookieOf(signUp)).toBeDefined();
		const next = locationOf(signUp);
		expect(next.pathname).toBe("/select-company");
		await expect(
			verifyOAuthQueryParams(next.search.slice(1), SECRET),
		).resolves.toBe(true);
	});

	it("keeps two concurrent authorization requests apart (test 17)", async () => {
		const user = await newUser("concurrent");

		// Two MCP clients start at the same time. Each signed query must carry
		// only its own state, or one flow could complete the other's request.
		const [first, second] = await Promise.all([
			authorizeFor("state-17-a"),
			authorizeFor("state-17-b"),
		]);
		expect(first.signedQuery).not.toBe(second.signedQuery);
		expect(new URLSearchParams(first.signedQuery).get("state")).toBe(
			"state-17-a",
		);
		expect(new URLSearchParams(second.signedQuery).get("state")).toBe(
			"state-17-b",
		);
		await expect(
			verifyOAuthQueryParams(first.signedQuery, SECRET),
		).resolves.toBe(true);
		await expect(
			verifyOAuthQueryParams(second.signedQuery, SECRET),
		).resolves.toBe(true);

		// Finish the first flow and keep its session.
		const login = await postForm("/login", {
			email: user.email,
			password: user.password,
			oauth_query: first.signedQuery,
		});
		expect(login.status).toBe(302);
		const sessionCookie = cookieOf(login);
		const select = await postForm(
			"/select-company",
			{
				oauth_query: locationOf(login).search.slice(1),
				name: "Concurrent Co",
			},
			sessionCookie,
		);
		expect(select.status).toBe(302);
		const consentA = locationOf(select).search.slice(1);
		expect(new URLSearchParams(consentA).get("state")).toBe("state-17-a");
		const consentAResponse = await postForm(
			"/consent",
			{ oauth_query: consentA, decision: "allow" },
			sessionCookie,
		);
		expect(consentAResponse.status).toBe(302);
		const callbackA = locationOf(consentAResponse);
		expect(callbackA.searchParams.get("state")).toBe("state-17-a");
		const codeA = callbackA.searchParams.get("code");
		if (!codeA) throw new Error("no code for the first flow");

		// A second session picks a different company, so consent is asked again
		// for the second request. Its state must still be the one it started
		// with, even though the first flow finished in between.
		const loginB = await postForm("/login", {
			email: user.email,
			password: user.password,
			oauth_query: second.signedQuery,
		});
		expect(loginB.status).toBe(302);
		const sessionCookieB = cookieOf(loginB);
		const selectUrlB = locationOf(loginB);
		expect(selectUrlB.pathname).toBe("/select-company");

		const selectB = await postForm(
			"/select-company",
			{
				oauth_query: selectUrlB.search.slice(1),
				name: "Concurrent Co B",
			},
			sessionCookieB,
		);
		expect(selectB.status).toBe(302);
		const consentBUrl = locationOf(selectB);
		expect(consentBUrl.pathname).toBe("/consent");
		const consentB = consentBUrl.search.slice(1);
		expect(new URLSearchParams(consentB).get("state")).toBe("state-17-b");
		const consentBResponse = await postForm(
			"/consent",
			{ oauth_query: consentB, decision: "allow" },
			sessionCookieB,
		);
		expect(consentBResponse.status).toBe(302);
		const callbackB = locationOf(consentBResponse);
		expect(callbackB.searchParams.get("state")).toBe("state-17-b");
		const codeB = callbackB.searchParams.get("code");
		if (!codeB) throw new Error("no code for the second flow");

		// Each code redeems with its own flow's PKCE verifier and yields a
		// token for this server's resource.
		for (const [code, verifier] of [
			[codeA, first.verifier],
			[codeB, second.verifier],
		] as const) {
			const token = await redeemCode(code, verifier);
			expect(token.status).toBe(200);
			const { access_token } = (await token.json()) as {
				access_token: string;
			};
			const audience = decodeJwtPayload(access_token).aud;
			expect(Array.isArray(audience) ? audience : [audience]).toContain(
				`${BASE_URL}/mcp`,
			);
		}
	});
});
