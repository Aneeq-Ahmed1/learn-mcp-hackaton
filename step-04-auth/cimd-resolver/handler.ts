// The runtime-neutral core of the CIMD resolver service.
//
// It handles one signed /resolve POST using only Web APIs (Request, Response,
// crypto, AbortController), so the Worker tests can exercise the exact same
// code the Node service runs, and the Node wrapper in server.ts only has to
// bridge IncomingMessage/ServerResponse to Request/Response.
//
// The actual metadata fetch is injected: production passes
// @better-auth/cimd/node's fetchClientMetadataResource, while tests can pass
// a controlled upstream. This module enforces the resolver's own contract:
//   - HMAC-SHA256 authentication with timestamp window and nonce replay checks,
//   - strict request payload validation (HTTPS only, GET/HEAD, header allowlist),
//   - redirects (301/302/303/307/308) are refused while 304 is returned,
//   - response size and time limits, and only allowlisted response headers.
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import {
	CIMD_MAX_METADATA_BYTES,
	CIMD_MAX_REQUEST_BODY_BYTES,
	CIMD_MAX_URL_LENGTH,
	CIMD_REQUEST_HEADER_ALLOWLIST,
	CIMD_RESOLVER_FETCH_TIMEOUT_MS,
	CIMD_RESOLVER_NONCE_TTL_SECONDS,
	CIMD_RESOLVER_SIGNATURE_HEADERS,
	CIMD_RESOLVER_TIMESTAMP_WINDOW_SECONDS,
	CIMD_RESPONSE_HEADER_ALLOWLIST,
	type CimdRequestHeaderName,
	type CimdResolverErrorPayload,
	type CimdResolverRequestPayload,
	type CimdResolverResponsePayload,
	type CimdResolverSuccessPayload,
	type CimdResponseHeaderName,
	cimdResolverSignatureInput,
	isRefusedCimdRedirectStatus,
} from "./protocol.ts";

export interface CimdResolverOptions {
	// Shared HMAC secret; must be at least 32 characters.
	secret: string;
	// Injectable for tests; production uses @better-auth/cimd/node.
	fetchMetadata: ClientMetadataResourceFetch;
	// Injectable clock (milliseconds since epoch) for tests.
	now?: () => number;
	timeoutMs?: number;
	maxRequestBytes?: number;
	maxResponseBytes?: number;
	nonceTtlSeconds?: number;
	maxNonces?: number;
}

interface ResolvedOptions {
	secret: string;
	fetchMetadata: ClientMetadataResourceFetch;
	now: () => number;
	timeoutMs: number;
	maxRequestBytes: number;
	maxResponseBytes: number;
	nonceTtlSeconds: number;
	maxNonces: number;
}

class BodyTooLargeError extends Error {
	constructor() {
		super("response body exceeded its size limit");
		this.name = "BodyTooLargeError";
	}
}

class RequestAbortedError extends Error {
	constructor() {
		super("request aborted");
		this.name = "RequestAbortedError";
	}
}

// Replay protection: a signed request's nonce may be used once inside the
// timestamp window. Entries are kept for the nonce TTL and the table is bounded;
// if it is full, new requests are refused rather than evicting live nonces.
class NonceStore {
	seen = new Map<string, number>();
	ttlMs: number;
	maxEntries: number;
	now: () => number;

	constructor(ttlSeconds: number, maxEntries: number, now: () => number) {
		this.ttlMs = ttlSeconds * 1000;
		this.maxEntries = maxEntries;
		this.now = now;
	}

	consume(nonce: string): boolean {
		const current = this.now();
		for (const [key, expiresAt] of this.seen) {
			if (expiresAt <= current) this.seen.delete(key);
		}
		if (this.seen.has(nonce)) return false;
		if (this.seen.size >= this.maxEntries) return false;
		this.seen.set(nonce, current + this.ttlMs);
		return true;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonResponse(
	status: number,
	payload: CimdResolverResponsePayload,
): Response {
	return new Response(JSON.stringify(payload), {
		status,
		headers: {
			"content-type": "application/json; charset=utf-8",
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
		},
	});
}

function errorResponse(status: number, error: string): Response {
	const payload: CimdResolverErrorPayload = { ok: false, error };
	return jsonResponse(status, payload);
}

async function readRequestText(
	request: Request,
	limit: number,
): Promise<string> {
	const declared = request.headers.get("content-length");
	if (declared) {
		const bytes = Number.parseInt(declared, 10);
		if (Number.isFinite(bytes) && bytes > limit) {
			await request.body?.cancel().catch(() => {});
			throw new BodyTooLargeError();
		}
	}
	const reader = request.body?.getReader();
	if (!reader) return "";
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > limit) {
				await reader.cancel().catch(() => {});
				throw new BodyTooLargeError();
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

async function raceAbort<T>(
	promise: Promise<T>,
	signal: AbortSignal,
): Promise<T> {
	if (signal.aborted) {
		await promise.catch(() => {});
		throw new RequestAbortedError();
	}
	let onAbort: (() => void) | undefined;
	const aborted = new Promise<never>((_resolve, reject) => {
		onAbort = () => reject(new RequestAbortedError());
		signal.addEventListener("abort", onAbort, { once: true });
	});
	// A late rejection from the losing promise is still handled by race().
	void aborted.catch(() => {});
	try {
		return await Promise.race([promise, aborted]);
	} finally {
		if (onAbort) signal.removeEventListener("abort", onAbort);
	}
}

async function verifySignature(
	secret: string,
	timestamp: number,
	nonce: string,
	body: string,
	signature: string,
): Promise<boolean> {
	if (!/^[A-Za-z0-9_-]{43}$/.test(signature)) return false;
	try {
		const key = await crypto.subtle.importKey(
			"raw",
			new TextEncoder().encode(secret),
			{ name: "HMAC", hash: "SHA-256" },
			false,
			["verify"],
		);
		const raw = signature.replace(/-/g, "+").replace(/_/g, "/");
		const padded = raw.padEnd(Math.ceil(raw.length / 4) * 4, "=");
		const binary = atob(padded);
		const provided = new Uint8Array(binary.length);
		for (let index = 0; index < binary.length; index += 1) {
			provided[index] = binary.charCodeAt(index);
		}
		return await crypto.subtle.verify(
			"HMAC",
			key,
			provided,
			new TextEncoder().encode(
				cimdResolverSignatureInput(timestamp, nonce, body),
			),
		);
	} catch {
		return false;
	}
}

function parseRequestPayload(text: string): CimdResolverRequestPayload | null {
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		return null;
	}
	if (!isRecord(data)) return null;
	if (
		!Object.keys(data).every((key) =>
			["url", "method", "headers"].includes(key),
		)
	) {
		return null;
	}
	if (typeof data.url !== "string") return null;
	if (data.url.length === 0 || data.url.length > CIMD_MAX_URL_LENGTH) return null;
	let url: URL;
	try {
		url = new URL(data.url);
	} catch {
		return null;
	}
	if (url.protocol !== "https:") return null;
	if (url.username || url.password || url.hash) return null;

	if (data.method !== "GET" && data.method !== "HEAD") return null;

	if (!isRecord(data.headers)) return null;
	const headers: Partial<Record<CimdRequestHeaderName, string>> = {};
	let headerBytes = 0;
	for (const [name, value] of Object.entries(data.headers)) {
		if (!(CIMD_REQUEST_HEADER_ALLOWLIST as readonly string[]).includes(name)) {
			return null;
		}
		if (typeof value !== "string" || value.length > 1024) return null;
		if (/[\r\n\0]/.test(value)) return null;
		headerBytes += name.length + value.length;
		headers[name as CimdRequestHeaderName] = value;
	}
	if (headerBytes > 2048) return null;

	return { url: url.href, method: data.method, headers };
}

function filterResponseHeaders(
	headers: Headers,
): Partial<Record<CimdResponseHeaderName, string>> {
	const filtered: Partial<Record<CimdResponseHeaderName, string>> = {};
	for (const name of CIMD_RESPONSE_HEADER_ALLOWLIST) {
		const value = headers.get(name);
		if (value !== null && !/[\r\n]/.test(value)) filtered[name] = value;
	}
	return filtered;
}

async function readResponseBytes(
	response: Response,
	limit: number,
	signal: AbortSignal,
): Promise<string> {
	const reader = response.body?.getReader();
	if (!reader) {
		const text = await raceAbort(response.text(), signal);
		if (new TextEncoder().encode(text).byteLength > limit) {
			throw new BodyTooLargeError();
		}
		return text;
	}
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await raceAbort(reader.read(), signal);
			if (done) break;
			total += value.byteLength;
			if (total > limit) {
				await reader.cancel().catch(() => {});
				throw new BodyTooLargeError();
			}
			chunks.push(value);
		}
	} finally {
		try {
			reader.releaseLock();
		} catch {
			// The stream may already be closed after an abort.
		}
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(bytes);
}

function normalizeOptions(options: CimdResolverOptions): ResolvedOptions {
	if (!options.secret || options.secret.length < 32) {
		throw new Error("CIMD_RESOLVER_SECRET must be at least 32 characters");
	}
	const timeoutMs = options.timeoutMs ?? CIMD_RESOLVER_FETCH_TIMEOUT_MS;
	const maxRequestBytes =
		options.maxRequestBytes ?? CIMD_MAX_REQUEST_BODY_BYTES;
	const maxResponseBytes = options.maxResponseBytes ?? CIMD_MAX_METADATA_BYTES;
	const nonceTtlSeconds =
		options.nonceTtlSeconds ?? CIMD_RESOLVER_NONCE_TTL_SECONDS;
	const maxNonces = options.maxNonces ?? 10_000;
	for (const [name, value] of [
		["timeoutMs", timeoutMs],
		["maxRequestBytes", maxRequestBytes],
		["maxResponseBytes", maxResponseBytes],
		["nonceTtlSeconds", nonceTtlSeconds],
		["maxNonces", maxNonces],
	] as const) {
		if (!Number.isInteger(value) || value <= 0) {
			throw new Error(`${name} must be a positive integer`);
		}
	}
	return {
		secret: options.secret,
		fetchMetadata: options.fetchMetadata,
		now: options.now ?? (() => Date.now()),
		timeoutMs,
		maxRequestBytes,
		maxResponseBytes,
		nonceTtlSeconds,
		maxNonces,
	};
}

// Handles one /resolve request. Pure Web Request/Response so it can be tested
// without opening a socket; createCimdResolverListener adapts node:http to it.
export function createCimdResolveHandler(options: CimdResolverOptions) {
	const resolved = normalizeOptions(options);
	const nonces = new NonceStore(
		resolved.nonceTtlSeconds,
		resolved.maxNonces,
		resolved.now,
	);

	return async (request: Request): Promise<Response> => {
		if (request.method !== "POST") {
			return errorResponse(405, "method_not_allowed");
		}
		const contentType = request.headers.get("content-type") ?? "";
		if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
			return errorResponse(415, "unsupported_media_type");
		}

		let body: string;
		try {
			body = await readRequestText(request, resolved.maxRequestBytes);
		} catch (error) {
			if (error instanceof BodyTooLargeError) {
				return errorResponse(413, "request_too_large");
			}
			return errorResponse(400, "invalid_request");
		}

		const timestampHeader = request.headers.get(
			CIMD_RESOLVER_SIGNATURE_HEADERS.timestamp,
		);
		const nonce = request.headers.get(CIMD_RESOLVER_SIGNATURE_HEADERS.nonce);
		const signature = request.headers.get(
			CIMD_RESOLVER_SIGNATURE_HEADERS.signature,
		);
		if (!timestampHeader || !nonce || !signature) {
			return errorResponse(401, "unauthorized");
		}
		if (!/^\d{1,12}$/.test(timestampHeader)) {
			return errorResponse(401, "unauthorized");
		}
		const timestamp = Number(timestampHeader);
		const nowSeconds = Math.floor(resolved.now() / 1000);
		if (
			Math.abs(nowSeconds - timestamp) >
			CIMD_RESOLVER_TIMESTAMP_WINDOW_SECONDS
		) {
			return errorResponse(401, "stale_timestamp");
		}
		if (!/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) {
			return errorResponse(401, "unauthorized");
		}
		if (
			!(await verifySignature(
				resolved.secret,
				timestamp,
				nonce,
				body,
				signature,
			))
		) {
			return errorResponse(401, "unauthorized");
		}
		if (!nonces.consume(nonce)) {
			return errorResponse(401, "replayed_request");
		}

		const payload = parseRequestPayload(body);
		if (!payload) return errorResponse(400, "invalid_request");

		const controller = new AbortController();
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			controller.abort();
		}, resolved.timeoutMs);
		const onClientAbort = () => controller.abort(request.signal.reason);
		if (request.signal.aborted) controller.abort(request.signal.reason);
		else
			request.signal.addEventListener("abort", onClientAbort, { once: true });

		try {
			const upstream = await raceAbort(
				Promise.resolve(
					resolved.fetchMetadata(payload.url, {
						method: payload.method,
						headers: payload.headers,
						redirect: "manual",
						signal: controller.signal,
					}),
				),
				controller.signal,
			);
			const status = upstream.status;
			if (!Number.isInteger(status) || status < 100 || status > 599) {
				await upstream.body?.cancel().catch(() => {});
				return errorResponse(502, "invalid_upstream_status");
			}
			if (isRefusedCimdRedirectStatus(status)) {
				await upstream.body?.cancel().catch(() => {});
				return errorResponse(502, "redirect_refused");
			}
			if (upstream.redirected) {
				await upstream.body?.cancel().catch(() => {});
				return errorResponse(502, "redirect_refused");
			}

			const headers = filterResponseHeaders(upstream.headers);
			if (
				payload.method === "HEAD" ||
				status === 204 ||
				status === 205 ||
				status === 304
			) {
				await upstream.body?.cancel().catch(() => {});
				const success: CimdResolverSuccessPayload = {
					ok: true,
					status,
					headers,
					body: null,
				};
				return jsonResponse(200, success);
			}
			// The plugin only reads the body of a 200 response; for any other
			// status it only needs the status and headers.
			if (status !== 200) {
				await upstream.body?.cancel().catch(() => {});
				const success: CimdResolverSuccessPayload = {
					ok: true,
					status,
					headers,
					body: null,
				};
				return jsonResponse(200, success);
			}

			const text = await readResponseBytes(
				upstream,
				resolved.maxResponseBytes,
				controller.signal,
			);
			const success: CimdResolverSuccessPayload = {
				ok: true,
				status,
				headers,
				body: text,
			};
			return jsonResponse(200, success);
		} catch (error) {
			if (error instanceof BodyTooLargeError) {
				return errorResponse(502, "metadata_too_large");
			}
			if (timedOut) return errorResponse(504, "timeout");
			if (request.signal.aborted) return errorResponse(499, "aborted");
			return errorResponse(502, "upstream_unreachable");
		} finally {
			clearTimeout(timer);
			request.signal.removeEventListener("abort", onClientAbort);
			controller.abort();
		}
	};
}
