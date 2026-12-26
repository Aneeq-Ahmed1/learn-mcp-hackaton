// Wire protocol between the Worker and the Node.js CIMD resolver service.
//
// The Worker cannot pin a resolved IP while keeping hostname TLS verification
// (workerd does not support `expectedServerHostname` with startTls), so the
// actual metadata request is made by this small Node service. The Worker signs
// every request with HMAC-SHA256 using a shared secret; the service checks the
// signature, timestamp and nonce before fetching an HTTPS URL.
//
// This module uses only Web APIs so both runtimes can import it unchanged.

export const CIMD_RESOLVER_PATH = "/resolve";

export const CIMD_RESOLVER_SIGNATURE_HEADERS = {
	timestamp: "x-cimd-timestamp",
	nonce: "x-cimd-nonce",
	signature: "x-cimd-signature",
} as const;

// Request headers the Worker may forward to the metadata server. Anything else
// (especially Host, Cookie or Authorization) is dropped before signing.
export const CIMD_REQUEST_HEADER_ALLOWLIST = [
	"accept",
	"if-none-match",
	"if-modified-since",
] as const;

// Response headers the resolver may return to the Worker. These are the fields
// the CIMD plugin reads (content type and HTTP cache validators); cookies and
// other headers stay at the resolver boundary.
export const CIMD_RESPONSE_HEADER_ALLOWLIST = [
	"content-type",
	"cache-control",
	"vary",
	"expires",
	"date",
	"age",
	"etag",
	"last-modified",
] as const;

export const CIMD_MAX_URL_LENGTH = 2048;
export const CIMD_MAX_REQUEST_BODY_BYTES = 4096;
// Matches the CIMD plugin's MAX_RESPONSE_BYTES (5 KiB). The resolver enforces
// it before buffering, and the plugin enforces it again on the stream it gets.
export const CIMD_MAX_METADATA_BYTES = 5120;
// The JSON envelope can escape the 5 KiB document to up to 6x its size.
export const CIMD_MAX_RESOLVER_RESPONSE_BYTES = 64 * 1024;
export const CIMD_RESOLVER_TIMESTAMP_WINDOW_SECONDS = 30;
export const CIMD_RESOLVER_NONCE_TTL_SECONDS = 120;
export const CIMD_FETCH_TIMEOUT_MS = 5000;
// The resolver gives up slightly before the CIMD plugin's own 5 second abort so
// it can answer 504 (which the plugin treats as a transient failure) instead of
// racing the plugin's abort.
export const CIMD_RESOLVER_FETCH_TIMEOUT_MS = 4500;

export type CimdRequestHeaderName = (typeof CIMD_REQUEST_HEADER_ALLOWLIST)[number];
export type CimdResponseHeaderName = (typeof CIMD_RESPONSE_HEADER_ALLOWLIST)[number];

export interface CimdResolverRequestPayload {
	url: string;
	method: "GET" | "HEAD";
	headers: Partial<Record<CimdRequestHeaderName, string>>;
}

export interface CimdResolverSuccessPayload {
	ok: true;
	status: number;
	headers: Partial<Record<CimdResponseHeaderName, string>>;
	body: string | null;
}

export interface CimdResolverErrorPayload {
	ok: false;
	error: string;
}

export type CimdResolverResponsePayload =
	| CimdResolverSuccessPayload
	| CimdResolverErrorPayload;

export function cimdResolverSignatureInput(
	timestamp: number,
	nonce: string,
	body: string,
): string {
	return `${timestamp}.${nonce}.${body}`;
}

export function base64urlEncode(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Signs one resolver request. The Worker runs inside workerd, so it uses the
// standard Web Crypto API; the Node service verifies with node:crypto.
export async function signCimdResolverRequest(
	secret: string,
	timestamp: number,
	nonce: string,
	body: string,
): Promise<string> {
	const encoder = new TextEncoder();
	const key = await crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const signature = await crypto.subtle.sign(
		"HMAC",
		key,
		encoder.encode(cimdResolverSignatureInput(timestamp, nonce, body)),
	);
	return base64urlEncode(new Uint8Array(signature));
}

// Every 3xx status is refused because redirects could point at a private
// address. 304 Not Modified is the one exception: the plugin revalidates a
// cached metadata document with If-None-Match / If-Modified-Since.
export function isRefusedCimdRedirectStatus(status: number): boolean {
	return status >= 300 && status < 400 && status !== 304;
}
