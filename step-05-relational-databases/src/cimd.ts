// The Worker side of Client ID Metadata Document fetching.
//
// A Worker cannot both pin a DNS-resolved IP and keep TLS hostname verification:
// workerd rejects `expectedServerHostname` in startTls, and a plain fetch would
// resolve the hostname itself (the DNS-rebinding window). So the Worker asks a
// small Node.js resolver service to make the request. That service uses
// @better-auth/cimd/node's fetchClientMetadataResource (resolve-once DNS
// validation, pinned lookup, SNI and certificate checked against the original
// hostname, no redirect following). This file signs the resolver request,
// validates the resolver's reply, and rebuilds the Response the CIMD plugin
// expects.
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import {
	base64urlEncode,
	CIMD_FETCH_TIMEOUT_MS,
	CIMD_MAX_METADATA_BYTES,
	CIMD_MAX_REQUEST_BODY_BYTES,
	CIMD_MAX_RESOLVER_RESPONSE_BYTES,
	CIMD_MAX_URL_LENGTH,
	CIMD_REQUEST_HEADER_ALLOWLIST,
	CIMD_RESOLVER_SIGNATURE_HEADERS,
	CIMD_RESPONSE_HEADER_ALLOWLIST,
	type CimdRequestHeaderName,
	type CimdResolverRequestPayload,
	type CimdResolverResponsePayload,
	type CimdResponseHeaderName,
	isRefusedCimdRedirectStatus,
	signCimdResolverRequest,
} from "../cimd-resolver/protocol";

export interface CimdResolverEnv {
	// HTTPS URL of the Node resolver's /resolve endpoint.
	CIMD_RESOLVER_URL: string;
	// Shared secret (at least 32 characters) used to sign resolver requests.
	CIMD_RESOLVER_SECRET: string;
}

function isLoopbackHostname(hostname: string): boolean {
	return (
		hostname === "localhost" ||
		hostname === "127.0.0.1" ||
		hostname === "[::1]"
	);
}

// Checks the resolver configuration. Messages name the variable to fix and
// never include a secret value.
export function assertCimdResolverEnv(
	env: CimdResolverEnv,
): { url: string; secret: string } {
	const raw = env.CIMD_RESOLVER_URL;
	if (!raw) {
		throw new Error(
			"CIMD_RESOLVER_URL is not set. Set it to the HTTPS URL of the CIMD resolver service, for example https://cimd-resolver.example.com/resolve.",
		);
	}

	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		// Do not echo the raw value: a misconfigured URL could carry a token.
		throw new Error(
			"CIMD_RESOLVER_URL is not a valid absolute URL. Use the resolver's /resolve endpoint.",
		);
	}
	if (url.username || url.password || url.hash) {
		throw new Error(
			"CIMD_RESOLVER_URL must not contain credentials or a fragment.",
		);
	}
	if (
		url.protocol !== "https:" &&
		!(url.protocol === "http:" && isLoopbackHostname(url.hostname))
	) {
		throw new Error(
			"CIMD_RESOLVER_URL must use https (or http on loopback while developing).",
		);
	}

	if (!env.CIMD_RESOLVER_SECRET || env.CIMD_RESOLVER_SECRET.length < 32) {
		throw new Error(
			"CIMD_RESOLVER_SECRET must be set to at least 32 characters. Generate one with `openssl rand -base64 32` and store it with `cf workers secrets update CIMD_RESOLVER_SECRET` (and in the resolver service's environment).",
		);
	}

	return { url: url.href, secret: env.CIMD_RESOLVER_SECRET };
}

class CimdTransportError extends TypeError {
	constructor(message: string) {
		super(message);
		this.name = "CimdTransportError";
	}
}

// Reads at most `limit` bytes from a response body and decodes them as UTF-8.
async function readLimitedText(
	response: Response,
	limit: number,
): Promise<string> {
	const reader = response.body?.getReader();
	if (!reader) {
		const text = await response.text();
		if (new TextEncoder().encode(text).byteLength > limit) {
			throw new CimdTransportError("response exceeded its size limit");
		}
		return text;
	}
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > limit) {
				await reader.cancel().catch(() => {});
				throw new CimdTransportError("response exceeded its size limit");
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(bytes);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAllowedResponseHeader(
	name: string,
): name is CimdResponseHeaderName {
	return (CIMD_RESPONSE_HEADER_ALLOWLIST as readonly string[]).includes(name);
}

function parseResolverPayload(text: string): CimdResolverResponsePayload {
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		throw new CimdTransportError("CIMD resolver returned invalid JSON");
	}
	if (!isRecord(data) || typeof data.ok !== "boolean") {
		throw new CimdTransportError("CIMD resolver returned a malformed reply");
	}
	if (!data.ok) {
		const error =
			typeof data.error === "string" && /^[a-z0-9_]{1,64}$/.test(data.error)
				? data.error
				: "refused";
		throw new CimdTransportError(`CIMD metadata fetch failed (${error})`);
	}

	const status = data.status;
	if (
		typeof status !== "number" ||
		!Number.isInteger(status) ||
		status < 100 ||
		status > 599
	) {
		throw new CimdTransportError("CIMD resolver returned an invalid status");
	}
	if (!isRecord(data.headers)) {
		throw new CimdTransportError("CIMD resolver returned invalid headers");
	}
	const headers: Partial<Record<CimdResponseHeaderName, string>> = {};
	for (const [name, value] of Object.entries(data.headers)) {
		const lower = name.toLowerCase();
		if (!isAllowedResponseHeader(lower) || typeof value !== "string") continue;
		if (/[\r\n]/.test(value)) {
			throw new CimdTransportError("CIMD resolver returned an unsafe header");
		}
		headers[lower] = value;
	}
	if (
		data.body !== null &&
		data.body !== undefined &&
		typeof data.body !== "string"
	) {
		throw new CimdTransportError("CIMD resolver returned an invalid body");
	}
	return {
		ok: true,
		status,
		headers,
		body: typeof data.body === "string" ? data.body : null,
	};
}

// Builds the fetchClientMetadataResource the cimd() plugin calls. The plugin
// passes the client_id URL plus its own 5 second AbortSignal, Accept and
// conditional request headers. This transport never talks to the metadata
// server directly.
export function createCimdTransport(
	env: CimdResolverEnv,
	fetchImpl: typeof fetch = fetch,
	timeoutMs: number = CIMD_FETCH_TIMEOUT_MS,
): ClientMetadataResourceFetch {
	const config = assertCimdResolverEnv(env);

	return async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		if (url.protocol !== "https:") {
			throw new CimdTransportError("CIMD metadata URLs must use https");
		}
		if (url.username || url.password || url.hash) {
			throw new CimdTransportError(
				"CIMD metadata URLs must not contain credentials or a fragment",
			);
		}
		if (url.href.length > CIMD_MAX_URL_LENGTH) {
			throw new CimdTransportError("CIMD metadata URL is too long");
		}
		if (request.method !== "GET" && request.method !== "HEAD") {
			throw new CimdTransportError(
				"CIMD metadata fetch supports only GET and HEAD",
			);
		}

		const headers: Partial<Record<CimdRequestHeaderName, string>> = {};
		for (const name of CIMD_REQUEST_HEADER_ALLOWLIST) {
			const value = request.headers.get(name);
			if (value !== null) headers[name] = value;
		}
		const payload: CimdResolverRequestPayload = {
			url: url.href,
			method: request.method,
			headers,
		};
		const body = JSON.stringify(payload);
		if (new TextEncoder().encode(body).byteLength > CIMD_MAX_REQUEST_BODY_BYTES) {
			throw new CimdTransportError("CIMD resolver request is too large");
		}

		// One timeout covers the resolver call and reading its reply. The
		// plugin's signal is linked too, so an early abort stops the request.
		const controller = new AbortController();
		const onPluginAbort = () => controller.abort(request.signal.reason);
		if (request.signal.aborted) controller.abort(request.signal.reason);
		else
			request.signal.addEventListener("abort", onPluginAbort, { once: true });
		const timer = setTimeout(() => controller.abort(), timeoutMs);

		try {
			const timestamp = Math.floor(Date.now() / 1000);
			const nonce = base64urlEncode(
				crypto.getRandomValues(new Uint8Array(16)),
			);
			const signature = await signCimdResolverRequest(
				config.secret,
				timestamp,
				nonce,
				body,
			);

			const response = await fetchImpl(config.url, {
				method: "POST",
				headers: {
					accept: "application/json",
					"content-type": "application/json",
					[CIMD_RESOLVER_SIGNATURE_HEADERS.timestamp]: String(timestamp),
					[CIMD_RESOLVER_SIGNATURE_HEADERS.nonce]: nonce,
					[CIMD_RESOLVER_SIGNATURE_HEADERS.signature]: signature,
				},
				body,
				// workerd rejects redirect: "error" unless the
				// fetch_redirect_error compatibility flag is enabled. Ask for
				// the redirect response itself and refuse it below, which keeps
				// the no-redirect guarantee without a compatibility flag.
				redirect: "manual",
				signal: controller.signal,
			});

			if (isRefusedCimdRedirectStatus(response.status)) {
				await response.body?.cancel().catch(() => {});
				throw new CimdTransportError(
					`CIMD resolver returned a redirect (HTTP ${response.status})`,
				);
			}
			if (!response.ok) {
				// The resolver's 504 (upstream timeout) and 502 with
				// upstream_unreachable are transient failures. Returning a
				// Response with that status lets the CIMD plugin apply its own
				// transient handling (for example serving stale metadata); any
				// other resolver error is terminal for this client.
				let errorCode = "";
				try {
					const data = (await response.clone().json()) as {
						error?: unknown;
					};
					if (typeof data.error === "string") errorCode = data.error;
				} catch {
					// The resolver or a proxy answered with something else.
				}
				await response.body?.cancel().catch(() => {});
				if (errorCode === "upstream_unreachable") {
					return new Response(null, { status: 502 });
				}
				if (errorCode === "timeout") {
					return new Response(null, { status: 504 });
				}
				throw new CimdTransportError(
					`CIMD resolver refused the fetch (HTTP ${response.status}, ${errorCode || "unknown"})`,
				);
			}
			const text = await readLimitedText(
				response,
				CIMD_MAX_RESOLVER_RESPONSE_BYTES,
			);
			const parsed = parseResolverPayload(text);
			if (!parsed.ok) throw new CimdTransportError("CIMD fetch refused");

			if (isRefusedCimdRedirectStatus(parsed.status)) {
				throw new CimdTransportError(
					"CIMD metadata fetch refused a redirect response",
				);
			}
			if (parsed.body !== null) {
				if (
					new TextEncoder().encode(parsed.body).byteLength >
					CIMD_MAX_METADATA_BYTES
				) {
					throw new CimdTransportError(
						"CIMD metadata document exceeds its size limit",
					);
				}
			}

			const responseHeaders = new Headers();
			for (const [name, value] of Object.entries(parsed.headers)) {
				if (typeof value === "string") responseHeaders.set(name, value);
			}

			if (
				parsed.status === 304 ||
				parsed.status === 204 ||
				parsed.status === 205 ||
				request.method === "HEAD"
			) {
				return new Response(null, {
					status: parsed.status,
					headers: responseHeaders,
				});
			}
			if (parsed.body === null) {
				throw new CimdTransportError(
					"CIMD resolver reply is missing the document body",
				);
			}
			return new Response(parsed.body, {
				status: parsed.status,
				headers: responseHeaders,
			});
		} finally {
			clearTimeout(timer);
			request.signal.removeEventListener("abort", onPluginAbort);
		}
	};
}
