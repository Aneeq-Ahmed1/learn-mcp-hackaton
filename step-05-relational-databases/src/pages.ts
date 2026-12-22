// The Worker's own OAuth pages: sign in, sign up, choose a company, and consent.
//
// The OAuth provider sends the browser here with a *signed* query string. Every
// page verifies that signature before it renders or acts, and posts it back
// unchanged in a hidden field. The provider's before-hook verifies it again and
// resumes the authorization request, so a page can never invent or widen the
// request it is continuing.
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import type { Auth, AuthEnv } from "./auth";

export const LOGIN_PATH = "/login";
export const SIGN_UP_PATH = "/sign-up";
export const SELECT_COMPANY_PATH = "/select-company";
export const CONSENT_PATH = "/consent";

// Headers worth forwarding from the browser to Better Auth. The cookie lets a
// returning user's session be reused, the origin feeds Better Auth's
// same-origin check, the Sec-Fetch and Accept values let the provider tell
// a browser navigation (302) from an API caller (JSON), and the client IP lets
// the rate limiter give each browser its own bucket instead of lumping every
// caller into one shared bucket. Cloudflare sets cf-connecting-ip at the edge
// and overwrites any value a client sends, so it cannot be spoofed in
// production.
const FORWARDED_HEADERS = [
	"accept",
	"cf-connecting-ip",
	"cookie",
	"origin",
	"sec-fetch-mode",
	"sec-fetch-site",
	"user-agent",
] as const;

// Every page is private, must not be framed, and may only post back to itself.
// There is no JavaScript, so the policy needs no script source. Browsers also
// apply form-action to redirects after a form submission, so the consent page
// adds the client's exact callback origin to form-action; every other page
// keeps the default below.
const PAGE_CSP_DIRECTIVES = [
	"default-src 'none'",
	"style-src 'unsafe-inline'",
	"form-action 'self'",
	"base-uri 'none'",
	"frame-ancestors 'none'",
] as const;

function cspWithFormAction(formAction: string): string {
	return PAGE_CSP_DIRECTIVES.map((directive) =>
		directive.startsWith("form-action ")
			? `form-action ${formAction}`
			: directive,
	).join("; ");
}

const PAGE_HEADERS: HeadersInit = {
	"content-type": "text/html; charset=utf-8",
	"cache-control": "no-store",
	"x-content-type-options": "nosniff",
	"x-frame-options": "DENY",
	"referrer-policy": "strict-origin",
	"content-security-policy": cspWithFormAction("'self'"),
};

const STYLE = `
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
body {
	margin: 0;
	min-height: 100vh;
	display: grid;
	place-items: center;
	padding: 1.5rem;
	font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
	background: Canvas;
	color: CanvasText;
}
main { width: 100%; max-width: 26rem; }
.card {
	border: 1px solid color-mix(in srgb, CanvasText 20%, transparent);
	border-radius: 0.75rem;
	padding: 1.5rem;
}
h1 { margin: 0 0 0.5rem; font-size: 1.5rem; }
p { margin: 0.5rem 0; }
label { display: block; margin: 0.9rem 0 0.25rem; font-weight: 600; }
input {
	width: 100%;
	padding: 0.55rem 0.65rem;
	font: inherit;
	border: 1px solid color-mix(in srgb, CanvasText 30%, transparent);
	border-radius: 0.4rem;
	background: Canvas;
	color: CanvasText;
}
button {
	margin-top: 1.1rem;
	width: 100%;
	padding: 0.6rem 0.75rem;
	font: inherit;
	font-weight: 600;
	border: 0;
	border-radius: 0.4rem;
	background: #2563eb;
	color: #fff;
	cursor: pointer;
}
button.secondary { background: transparent; color: CanvasText; border: 1px solid color-mix(in srgb, CanvasText 30%, transparent); }
ul { padding-left: 1.1rem; margin: 0.5rem 0; }
li { margin: 0.35rem 0; }
li form { display: flex; gap: 0.75rem; align-items: center; justify-content: space-between; }
li form span { font-weight: 600; }
li button { width: auto; margin: 0; padding: 0.35rem 0.7rem; }
.error { color: #b91c1c; }
.muted { color: color-mix(in srgb, CanvasText 65%, transparent); font-size: 0.95rem; }
code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
`;

function escapeHtml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

function layout(title: string, body: string): string {
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main class="card">
${body}
</main>
</body>
</html>`;
}

function htmlResponse(
	html: string,
	status = 200,
	setCookies: string[] = [],
	extraHeaders: HeadersInit = {},
): Response {
	const headers = new Headers(PAGE_HEADERS);
	const extra = new Headers(extraHeaders);
	for (const [key, value] of extra) headers.set(key, value);
	for (const cookie of setCookies) headers.append("set-cookie", cookie);
	return new Response(html, { status, headers });
}

function errorPage(message: string, status: number): Response {
	return htmlResponse(
		layout(
			"Something went wrong",
			`<h1>Something went wrong</h1>
<p>${escapeHtml(message)}</p>`,
		),
		status,
	);
}

function redirectTo(location: string): Response {
	return new Response(null, {
		status: 302,
		headers: { location, "cache-control": "no-store" },
	});
}

function forwardedHeaders(request: Request): Headers {
	const headers = new Headers();
	for (const name of FORWARDED_HEADERS) {
		const value = request.headers.get(name);
		if (value !== null) headers.set(name, value);
	}
	return headers;
}

// A POST from another site must never drive these pages. Browsers send Origin
// on form posts, so requiring an exact match also blocks a missing header.
function isSameOrigin(request: Request, baseURL: string): boolean {
	const origin = request.headers.get("origin");
	if (!origin) return false;
	try {
		return new URL(origin).origin === baseURL;
	} catch {
		return false;
	}
}

// The provider signs the query it hands to the page. A page reads it, checks
// the signature, and uses the same raw string in the hidden field, so the
// provider can verify that the browser did not change the request.
async function readOAuthQuery(
	request: Request,
	secret: string,
): Promise<{ raw: string; params: URLSearchParams } | null> {
	const raw = new URL(request.url).search.slice(1);
	if (!raw) return null;
	if (!(await verifyOAuthQueryParams(raw, secret))) return null;
	return { raw, params: new URLSearchParams(raw) };
}

// A redirect from Better Auth keeps every Set-Cookie header (it may set or
// refresh the session) and is never cached.
function redirectHeaders(response: Response): Headers {
	const headers = new Headers();
	for (const [key, value] of response.headers) {
		if (
			key === "set-cookie" ||
			key === "content-type" ||
			key === "content-length"
		) {
			continue;
		}
		headers.set(key, value);
	}
	for (const cookie of response.headers.getSetCookie()) {
		headers.append("set-cookie", cookie);
	}
	headers.set("cache-control", "no-store");
	return headers;
}

// A direct auth.api call has no ctx.request, so the provider's continuation
// hook answers with JSON (`{ redirect: true, url }`) rather than a 302, because
// it cannot tell that a browser is waiting. A form POST must navigate, so turn
// that one shape into a real redirect, keeping every Set-Cookie header. A 302
// from auth.handler passes through with the same guarantees.
async function asNavigation(response: Response): Promise<Response> {
	const location = response.headers.get("location");
	if (response.status >= 300 && response.status < 400 && location) {
		return new Response(null, { status: 302, headers: redirectHeaders(response) });
	}
	if (response.status !== 200) return response;
	const contentType = response.headers.get("content-type") ?? "";
	if (!contentType.includes("application/json")) return response;

	let data: unknown;
	try {
		data = await response.clone().json();
	} catch {
		return response;
	}
	if (typeof data !== "object" || data === null) return response;
	const { redirect, url } = data as { redirect?: unknown; url?: unknown };
	if (redirect !== true || typeof url !== "string") return response;

	const headers = new Headers({
		location: url,
		"cache-control": "no-store",
	});
	for (const cookie of response.headers.getSetCookie()) {
		headers.append("set-cookie", cookie);
	}
	return new Response(null, { status: 302, headers });
}

// The sign-in and sign-up endpoints must run through auth.handler, not
// auth.api. Only the handler's router applies Better Auth's rate limiter and
// origin middleware; auth.api calls skip both. The pages have already checked
// the form and the origin, so this only wraps the values in the JSON request
// the endpoint expects, keeping the browser's Accept header so the provider
// still knows to answer with a navigation.
async function postAuthJson(
	auth: Auth,
	env: AuthEnv,
	request: Request,
	path: string,
	body: unknown,
): Promise<Response> {
	const headers = forwardedHeaders(request);
	headers.set("content-type", "application/json");
	return auth.handler(
		new Request(`${env.BETTER_AUTH_URL}${path}`, {
			method: "POST",
			headers,
			body: JSON.stringify(body),
		}),
	);
}

// A rate-limited response explains that the caller should wait, and keeps the
// endpoint's retry delay headers so a client or proxy can honour them. Only the
// two delay headers are copied: everything else on the endpoint response is
// either an internal header or a cookie that must not leak onto an error page.
const RATE_LIMIT_MESSAGE = "Too many requests. Please wait a moment and try again.";
function retryAfterHeaders(response: Response): Headers {
	const headers = new Headers();
	for (const name of ["retry-after", "x-retry-after"] as const) {
		const value = response.headers.get(name);
		if (value !== null) headers.set(name, value);
	}
	return headers;
}

// --- Sign in -------------------------------------------------------------

function loginPage(oauthQuery: string, email = "", error = ""): string {
	const signUpUrl = `${SIGN_UP_PATH}?${oauthQuery}`;
	return layout(
		"Sign in",
		`<h1>Sign in</h1>
<p class="muted">Use your Stockroom account to continue.</p>
${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
<form method="post" action="${LOGIN_PATH}">
<input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}">
<label for="email">Email</label>
<input id="email" name="email" type="email" autocomplete="email" required value="${escapeHtml(email)}">
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required>
<button type="submit">Sign in</button>
</form>
<p class="muted">New to Stockroom? <a href="${escapeHtml(signUpUrl)}">Create an account</a></p>`,
	);
}

async function getLogin(request: Request, env: AuthEnv): Promise<Response> {
	const query = await readOAuthQuery(request, env.BETTER_AUTH_SECRET);
	if (!query) {
		return errorPage(
			"This sign-in link is invalid or has expired. Start again from your MCP client.",
			400,
		);
	}
	return htmlResponse(loginPage(query.raw));
}

async function postLogin(
	request: Request,
	auth: Auth,
	env: AuthEnv,
): Promise<Response> {
	if (!isSameOrigin(request, env.BETTER_AUTH_URL)) {
		return errorPage("Cross-origin form submissions are not allowed.", 403);
	}

	let form: FormData;
	try {
		form = await request.formData();
	} catch {
		return errorPage("Send the form from the sign-in page.", 400);
	}

	const email = form.get("email");
	const password = form.get("password");
	const oauthQuery = form.get("oauth_query");

	if (typeof email !== "string" || typeof password !== "string") {
		return errorPage("Email and password are required.", 400);
	}
	if (email.length === 0 || password.length === 0) {
		return errorPage("Email and password are required.", 400);
	}
	if (oauthQuery !== null && typeof oauthQuery !== "string") {
		return errorPage("This sign-in link is invalid or has expired.", 400);
	}
	if (oauthQuery) {
		if (!(await verifyOAuthQueryParams(oauthQuery, env.BETTER_AUTH_SECRET))) {
			return errorPage("This sign-in link is invalid or has expired.", 400);
		}
	}

	// `oauth_query` is not part of the sign-in endpoint's schema: the provider's
	// before-hook reads it from the body before validation runs. Because that
	// hook is what continues the OAuth flow after the session cookie is set,
	// this call goes through the handler rather than the bare endpoint, so the
	// same request also passes Better Auth's rate limiter and origin check.
	const body = { email, password, oauth_query: oauthQuery || undefined };
	const response = await postAuthJson(
		auth,
		env,
		request,
		"/api/auth/sign-in/email",
		body,
	);

	const navigated = await asNavigation(response);
	if (navigated !== response) return navigated;

	// No OAuth query: this was an ordinary sign-in, so show a plain success
	// page and keep the session cookie the endpoint set.
	if (response.ok) {
		return htmlResponse(
			layout(
				"Signed in",
				`<h1>You're signed in</h1>
<p>You can close this window.</p>`,
			),
			200,
			response.headers.getSetCookie(),
		);
	}

	if (response.status === 429) {
		return htmlResponse(
			loginPage(oauthQuery ?? "", email, RATE_LIMIT_MESSAGE),
			429,
			[],
			retryAfterHeaders(response),
		);
	}

	// The endpoint distinguishes an unknown email from a wrong password. That
	// difference tells an attacker which email addresses have accounts, so the
	// page always shows the same message for every 4xx sign-in failure.
	const message =
		response.status >= 500
			? "Something went wrong. Try again."
			: "Email or password is incorrect.";
	return htmlResponse(
		loginPage(oauthQuery ?? "", email, message),
		response.status,
	);
}

// --- Sign up -------------------------------------------------------------

function signUpPage(oauthQuery: string, name = "", email = "", error = ""): string {
	const loginUrl = `${LOGIN_PATH}?${oauthQuery}`;
	return layout(
		"Create an account",
		`<h1>Create your account</h1>
<p class="muted">Then choose or create your company.</p>
${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
<form method="post" action="${SIGN_UP_PATH}">
<input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}">
<label for="name">Your name</label>
<input id="name" name="name" autocomplete="name" required maxlength="64" value="${escapeHtml(name)}">
<label for="email">Email</label>
<input id="email" name="email" type="email" autocomplete="email" required value="${escapeHtml(email)}">
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="new-password" minlength="8" required>
<p class="muted">At least 8 characters.</p>
<button type="submit">Create account</button>
</form>
<p class="muted">Already have an account? <a href="${escapeHtml(loginUrl)}">Sign in</a></p>`,
	);
}

async function getSignUp(request: Request, env: AuthEnv): Promise<Response> {
	const query = await readOAuthQuery(request, env.BETTER_AUTH_SECRET);
	if (!query) {
		return errorPage(
			"This sign-up link is invalid or has expired. Start again from your MCP client.",
			400,
		);
	}
	return htmlResponse(signUpPage(query.raw));
}

async function postSignUp(
	request: Request,
	auth: Auth,
	env: AuthEnv,
): Promise<Response> {
	if (!isSameOrigin(request, env.BETTER_AUTH_URL)) {
		return errorPage("Cross-origin form submissions are not allowed.", 403);
	}

	let form: FormData;
	try {
		form = await request.formData();
	} catch {
		return errorPage("Send the form from the sign-up page.", 400);
	}

	const name = form.get("name");
	const email = form.get("email");
	const password = form.get("password");
	const oauthQuery = form.get("oauth_query");

	if (
		typeof name !== "string" ||
		typeof email !== "string" ||
		typeof password !== "string" ||
		typeof oauthQuery !== "string"
	) {
		return errorPage("Name, email and password are required.", 400);
	}
	const trimmedName = name.trim();
	if (trimmedName.length === 0 || trimmedName.length > 64) {
		return errorPage("Enter a name of 64 characters or fewer.", 400);
	}
	if (email.length === 0 || password.length < 8) {
		return errorPage("Enter an email and a password of at least 8 characters.", 400);
	}
	if (!(await verifyOAuthQueryParams(oauthQuery, env.BETTER_AUTH_SECRET))) {
		return errorPage("This sign-up link is invalid or has expired.", 400);
	}

	const body = {
		name: trimmedName,
		email,
		password,
		oauth_query: oauthQuery,
	};
	const response = await postAuthJson(
		auth,
		env,
		request,
		"/api/auth/sign-up/email",
		body,
	);

	const navigated = await asNavigation(response);
	if (navigated !== response) return navigated;

	if (response.ok) {
		return htmlResponse(
			layout(
				"Account created",
				`<h1>Account created</h1>
<p>You can close this window.</p>`,
			),
			200,
			response.headers.getSetCookie(),
		);
	}

	if (response.status === 429) {
		return htmlResponse(
			signUpPage(oauthQuery, trimmedName, email, RATE_LIMIT_MESSAGE),
			429,
			[],
			retryAfterHeaders(response),
		);
	}

	// As with sign-in, a provider message such as "user already exists" would
	// reveal which emails have accounts, so every non-rate-limit failure shows
	// the same generic message.
	const message =
		response.status >= 500
			? "Something went wrong. Try again."
			: "We could not create that account. Check your details and try again.";
	return htmlResponse(
		signUpPage(oauthQuery, trimmedName, email, message),
		response.status,
	);
}

// --- Choose a company ----------------------------------------------------

function selectCompanyPage(
	oauthQuery: string,
	userName: string,
	organizations: { id: string; name: string }[],
): string {
	const escapedQuery = escapeHtml(oauthQuery);
	const suggestedName = `${userName.split(" ")[0] || "Your"}'s company`;
	const existing = organizations
		.map(
			(organization) => `<li>
<form method="post" action="${SELECT_COMPANY_PATH}">
<input type="hidden" name="oauth_query" value="${escapedQuery}">
<input type="hidden" name="organization_id" value="${escapeHtml(organization.id)}">
<span>${escapeHtml(organization.name)}</span>
<button type="submit">Continue</button>
</form>
</li>`,
		)
		.join("");

	return layout(
		"Choose a company",
		`<h1>Choose a company</h1>
<p class="muted">The MCP client will see the data of the company you choose.</p>
${existing ? `<p>Your companies:</p><ul>${existing}</ul>` : ""}
<form method="post" action="${SELECT_COMPANY_PATH}">
<input type="hidden" name="oauth_query" value="${escapedQuery}">
<label for="name">Create a company</label>
<input id="name" name="name" required maxlength="64" value="${escapeHtml(suggestedName)}">
<button type="submit">Create company and continue</button>
</form>`,
	);
}

async function getSelectCompany(
	request: Request,
	auth: Auth,
	env: AuthEnv,
): Promise<Response> {
	const query = await readOAuthQuery(request, env.BETTER_AUTH_SECRET);
	if (!query) {
		return errorPage(
			"This link is invalid or has expired. Start again from your MCP client.",
			400,
		);
	}

	const headers = forwardedHeaders(request);
	const session = await auth.api.getSession({ headers });
	if (!session) return redirectTo(`${LOGIN_PATH}?${query.raw}`);

	const organizations = await auth.api.listOrganizations({ headers });
	return htmlResponse(
		selectCompanyPage(
			query.raw,
			session.user.name,
			Array.isArray(organizations) ? organizations : [],
		),
	);
}

// A readable, unique slug. The random suffix keeps two companies with the same
// name from colliding, which would otherwise make the second create fail.
function slugFor(name: string): string {
	const base =
		name
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 32) || "company";
	const suffix = Array.from(crypto.getRandomValues(new Uint8Array(3)))
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	return `${base}-${suffix}`;
}

// The company is now chosen, so resume the authorization request. The provider
// treats this as the post-login page: postLogin.shouldRedirect runs again with
// isContinuation: true, sees the active company, and moves on to consent.
async function continueAfterLogin(
	auth: Auth,
	env: AuthEnv,
	request: Request,
	oauthQuery: string,
): Promise<Response> {
	const headers = forwardedHeaders(request);
	headers.set("content-type", "application/json");
	const response = await auth.handler(
		new Request(`${env.BETTER_AUTH_URL}/api/auth/oauth2/continue`, {
			method: "POST",
			headers,
			body: JSON.stringify({ postLogin: true, oauth_query: oauthQuery }),
		}),
	);
	return asNavigation(response);
}

async function postSelectCompany(
	request: Request,
	auth: Auth,
	env: AuthEnv,
): Promise<Response> {
	if (!isSameOrigin(request, env.BETTER_AUTH_URL)) {
		return errorPage("Cross-origin form submissions are not allowed.", 403);
	}

	let form: FormData;
	try {
		form = await request.formData();
	} catch {
		return errorPage("Send the form from the company page.", 400);
	}

	const oauthQuery = form.get("oauth_query");
	if (
		typeof oauthQuery !== "string" ||
		!(await verifyOAuthQueryParams(oauthQuery, env.BETTER_AUTH_SECRET))
	) {
		return errorPage("This link is invalid or has expired.", 400);
	}

	const headers = forwardedHeaders(request);
	const session = await auth.api.getSession({ headers });
	if (!session) return redirectTo(`${LOGIN_PATH}?${oauthQuery}`);

	const organizationId = form.get("organization_id");
	if (typeof organizationId === "string" && organizationId.length > 0) {
		// Never trust a posted company ID: only a company the user belongs to
		// may become active.
		const organizations = await auth.api.listOrganizations({ headers });
		const memberOf = Array.isArray(organizations)
			? organizations.some((organization) => organization.id === organizationId)
			: false;
		if (!memberOf) {
			return errorPage("You are not a member of that company.", 400);
		}
		await auth.api.setActiveOrganization({
			body: { organizationId },
			headers,
		});
	} else {
		const name = form.get("name");
		if (typeof name !== "string") {
			return errorPage("Enter a company name.", 400);
		}
		const trimmed = name.trim();
		if (trimmed.length === 0 || trimmed.length > 64) {
			return errorPage("Enter a company name of 64 characters or fewer.", 400);
		}
		try {
			await auth.api.createOrganization({
				body: { name: trimmed, slug: slugFor(trimmed) },
				headers,
			});
		} catch {
			// A duplicate slug or a rejected name is recoverable: show the form
			// again rather than an opaque crash.
			return errorPage(
				"We could not create that company. Try a different name.",
				400,
			);
		}
	}

	return continueAfterLogin(auth, env, request, oauthQuery);
}

// --- Consent -------------------------------------------------------------

function consentPage(
	oauthQuery: string,
	clientName: string,
	redirectHost: string,
	scopes: string[],
	companyName: string,
	signedIn: { name: string; email: string },
): string {
	const escapedQuery = escapeHtml(oauthQuery);
	const scopeItems = scopes
		.map((scope) => `<li><code>${escapeHtml(scope)}</code></li>`)
		.join("");
	return layout(
		"Allow access",
		`<h1>Allow access?</h1>
<p><strong>${escapeHtml(clientName)}</strong> wants to connect to your company's data.</p>
<p>It will return you to <strong>${escapeHtml(redirectHost)}</strong>.</p>
<p>Connected company: <strong>${escapeHtml(companyName)}</strong></p>
<p class="muted">Signed in as <strong>${escapeHtml(signedIn.name)}</strong> (${escapeHtml(signedIn.email)})</p>
<p>It is asking for:</p>
<ul>${scopeItems}</ul>
<form method="post" action="${CONSENT_PATH}">
<input type="hidden" name="oauth_query" value="${escapedQuery}">
<button type="submit" name="decision" value="allow">Allow</button>
<button type="submit" name="decision" value="deny" class="secondary">Deny</button>
</form>`,
	);
}

// Turns the signed redirect_uri into the exact origin allowed for the consent
// form's post-submit redirect. Only HTTP(S) URLs are valid OAuth callbacks;
// anything else is refused rather than ever written into a CSP source list.
function validatedCallback(
	redirectUri: string | null,
): { origin: string; host: string } | null {
	if (!redirectUri) return null;
	let url: URL;
	try {
		url = new URL(redirectUri);
	} catch {
		return null;
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return null;
	return { origin: url.origin, host: url.host };
}

type CompanyCheck =
	| {
			ok: true;
			organization: { name: string };
			user: { name: string; email: string };
	  }
	| { ok: false; reason: "anonymous" | "no-company" };

// Consent is recorded per company, so both showing and submitting the consent
// page need a signed-in user with an active company. getFullOrganization checks
// membership against the database on every call, so a user removed since the
// page was rendered is sent back to choose another company instead of having
// consent recorded for a company they no longer belong to.
async function checkActiveCompany(
	auth: Auth,
	headers: Headers,
): Promise<CompanyCheck> {
	const session = await auth.api.getSession({ headers });
	if (!session) return { ok: false, reason: "anonymous" };

	try {
		const organization = await auth.api.getFullOrganization({ headers });
		if (organization) {
			return {
				ok: true,
				organization: { name: organization.name },
				user: { name: session.user.name, email: session.user.email },
			};
		}
	} catch {
		// No active company, or no longer a member: both mean "choose one".
	}
	return { ok: false, reason: "no-company" };
}

async function getConsent(
	request: Request,
	auth: Auth,
	env: AuthEnv,
): Promise<Response> {
	const query = await readOAuthQuery(request, env.BETTER_AUTH_SECRET);
	if (!query) {
		return errorPage(
			"This consent link is invalid or has expired. Start again from your MCP client.",
			400,
		);
	}

	const headers = forwardedHeaders(request);
	const company = await checkActiveCompany(auth, headers);
	if (!company.ok) {
		return redirectTo(
			`${company.reason === "anonymous" ? LOGIN_PATH : SELECT_COMPANY_PATH}?${query.raw}`,
		);
	}

	const clientId = query.params.get("client_id");
	if (!clientId) return errorPage("This consent link is incomplete.", 400);

	const callback = validatedCallback(query.params.get("redirect_uri"));
	if (!callback) {
		return errorPage("This consent link is incomplete.", 400);
	}

	// Only public client fields are needed here. The endpoint needs the user's
	// session, and the consent page is only reached after sign-in.
	const clientHeaders = forwardedHeaders(request);
	clientHeaders.set("accept", "application/json");
	const clientResponse = await auth.handler(
		new Request(
			`${env.BETTER_AUTH_URL}/api/auth/oauth2/public-client?client_id=${encodeURIComponent(clientId)}`,
			{ headers: clientHeaders },
		),
	);
	if (!clientResponse.ok) {
		return errorPage("This application is not available.", 400);
	}
	const client = (await clientResponse.json()) as { client_name?: string };

	const scopes = (query.params.get("scope") ?? "")
		.split(" ")
		.filter((scope) => scope.length > 0);

	return htmlResponse(
		consentPage(
			query.raw,
			client.client_name ?? "This application",
			callback.host,
			scopes,
			company.organization.name,
			company.user,
		),
		200,
		[],
		{
			"content-security-policy": cspWithFormAction(
				`'self' ${callback.origin}`,
			),
		},
	);
}

async function postConsent(
	request: Request,
	auth: Auth,
	env: AuthEnv,
): Promise<Response> {
	if (!isSameOrigin(request, env.BETTER_AUTH_URL)) {
		return errorPage("Cross-origin form submissions are not allowed.", 403);
	}

	let form: FormData;
	try {
		form = await request.formData();
	} catch {
		return errorPage("Send the form from the consent page.", 400);
	}

	const decision = form.get("decision");
	const oauthQuery = form.get("oauth_query");
	if (
		typeof oauthQuery !== "string" ||
		!(await verifyOAuthQueryParams(oauthQuery, env.BETTER_AUTH_SECRET))
	) {
		return errorPage("This consent link is invalid or has expired.", 400);
	}
	if (decision !== "allow" && decision !== "deny") {
		return errorPage("Choose Allow or Deny.", 400);
	}

	// Re-check what GET /consent checked: a session may have expired, and a
	// member may have been removed between rendering the page and submitting
	// it. Consent must never be recorded for an anonymous caller or for a
	// company the user no longer belongs to.
	const headers = forwardedHeaders(request);
	const company = await checkActiveCompany(auth, headers);
	if (!company.ok) {
		return redirectTo(
			`${company.reason === "anonymous" ? LOGIN_PATH : SELECT_COMPANY_PATH}?${oauthQuery}`,
		);
	}

	headers.set("content-type", "application/json");
	const response = await auth.handler(
		new Request(`${env.BETTER_AUTH_URL}/api/auth/oauth2/consent`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				accept: decision === "allow",
				oauth_query: oauthQuery,
			}),
		}),
	);
	return asNavigation(response);
}

// --- Router --------------------------------------------------------------

/**
 * Serves the Worker's own pages. Returns null when the request is not one of
 * them, so the caller can hand it to Better Auth.
 */
export async function handlePage(
	request: Request,
	auth: Auth,
	env: AuthEnv,
): Promise<Response | null> {
	const { pathname } = new URL(request.url);

	switch (pathname) {
		case LOGIN_PATH:
			return request.method === "GET"
				? getLogin(request, env)
				: request.method === "POST"
					? postLogin(request, auth, env)
					: errorPage("Method not allowed.", 405);
		case SIGN_UP_PATH:
			return request.method === "GET"
				? getSignUp(request, env)
				: request.method === "POST"
					? postSignUp(request, auth, env)
					: errorPage("Method not allowed.", 405);
		case SELECT_COMPANY_PATH:
			return request.method === "GET"
				? getSelectCompany(request, auth, env)
				: request.method === "POST"
					? postSelectCompany(request, auth, env)
					: errorPage("Method not allowed.", 405);
		case CONSENT_PATH:
			return request.method === "GET"
				? getConsent(request, auth, env)
				: request.method === "POST"
					? postConsent(request, auth, env)
					: errorPage("Method not allowed.", 405);
		default:
			return null;
	}
}
