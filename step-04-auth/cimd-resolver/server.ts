// Minimal Node.js resolver service for Client ID Metadata Documents.
//
// Why this service exists: Cloudflare Workers cannot fetch an arbitrary HTTPS
// URL while doing all three of these together:
//   1. resolve the hostname exactly once,
//   2. reject every RFC 6890 special-use / private address, and
//   3. connect to the validated IP while still verifying TLS against the
//      original hostname (SNI + certificate identity).
// workerd's startTls() rejects `expectedServerHostname`, and a plain fetch
// resolves the hostname itself. Node can do all three, so the Worker calls this
// authenticated endpoint instead.
//
// The actual HTTPS fetch is @better-auth/cimd/node's fetchClientMetadataResource:
//   - resolves every address once and rejects if any answer is not public,
//   - pins those addresses through a custom `lookup` (no second DNS query),
//   - keeps Host, TLS SNI and certificate verification on the original hostname,
//   - never follows redirects,
//   - bounds aborted/outstanding DNS lookups.
// The handler in handler.ts adds request authentication, stricter payload
// validation, response size and time limits, and refusal of redirect statuses
// (except 304).
//
// Run with Node.js 22.18+ (type stripping is on by default; tested on Node 26):
//   CIMD_RESOLVER_SECRET=<32+ chars> node server.ts
// Environment:
//   CIMD_RESOLVER_SECRET  required shared HMAC secret (same value as the Worker)
//   CIMD_RESOLVER_HOST    optional, default 127.0.0.1
//   CIMD_RESOLVER_PORT    optional, default 8790
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import {
	createCimdResolveHandler,
	type CimdResolverOptions,
} from "./handler.ts";
import {
	CIMD_MAX_REQUEST_BODY_BYTES,
	CIMD_RESOLVER_PATH,
} from "./protocol.ts";

export type { CimdResolverOptions };

function coerceBodyChunk(chunk: unknown): Uint8Array {
	if (chunk instanceof Uint8Array) return chunk;
	if (typeof chunk === "string") return new TextEncoder().encode(chunk);
	return new Uint8Array(chunk as ArrayBuffer);
}

async function readIncomingBody(
	req: IncomingMessage,
	limit: number,
): Promise<Uint8Array | null> {
	const chunks: Uint8Array[] = [];
	let total = 0;
	for await (const raw of req) {
		const chunk = coerceBodyChunk(raw);
		total += chunk.byteLength;
		if (total > limit) return null;
		chunks.push(chunk);
	}
	const body = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return body;
}

export function createCimdResolverListener(options: CimdResolverOptions) {
	const handle = createCimdResolveHandler(options);
	const maxRequestBytes = options.maxRequestBytes ?? CIMD_MAX_REQUEST_BODY_BYTES;

	return (req: IncomingMessage, res: ServerResponse): void => {
		void (async () => {
			try {
				const pathname = new URL(
					req.url ?? "/",
					"http://localhost",
				).pathname;
				if (req.method !== "POST" || pathname !== CIMD_RESOLVER_PATH) {
					res.writeHead(404, {
						"content-type": "application/json; charset=utf-8",
						"cache-control": "no-store",
					});
					res.end(JSON.stringify({ ok: false, error: "not_found" }));
					return;
				}

				const body = await readIncomingBody(req, maxRequestBytes);
				if (body === null) {
					res.writeHead(413, {
						"content-type": "application/json; charset=utf-8",
						"cache-control": "no-store",
					});
					res.end(JSON.stringify({ ok: false, error: "request_too_large" }));
					return;
				}

				const headers = new Headers();
				for (const [name, value] of Object.entries(req.headers)) {
					if (typeof value === "string") headers.set(name, value);
					else if (Array.isArray(value)) {
						for (const item of value) headers.append(name, item);
					}
				}

				const controller = new AbortController();
				res.on("close", () => {
					if (!res.writableEnded) controller.abort();
				});
				const request = new Request(`http://localhost${CIMD_RESOLVER_PATH}`, {
					method: "POST",
					headers,
					body: body.byteLength === 0 ? undefined : body,
					signal: controller.signal,
				});
				const response = await handle(request);
				const text = await response.text();
				res.writeHead(response.status, {
					"content-type": "application/json; charset=utf-8",
					"cache-control": "no-store",
					"x-content-type-options": "nosniff",
				});
				res.end(text);
			} catch {
				if (!res.headersSent) {
					res.writeHead(500, {
						"content-type": "application/json; charset=utf-8",
						"cache-control": "no-store",
					});
				}
				if (!res.writableEnded) {
					res.end(JSON.stringify({ ok: false, error: "internal_error" }));
				}
			}
		})();
	};
}

export function createCimdResolverServer(options: CimdResolverOptions): Server {
	return createServer(createCimdResolverListener(options));
}

// Production entry point: the resolver uses the real Node transport.
export function resolveFromEnvironment(options: Partial<CimdResolverOptions> = {}): Server {
	const secret = process.env.CIMD_RESOLVER_SECRET ?? "";
	if (secret.length < 32) {
		throw new Error(
			"CIMD_RESOLVER_SECRET must be set to at least 32 characters (same value as the Worker secret).",
		);
	}
	return createCimdResolverServer({
		secret,
		fetchMetadata: fetchClientMetadataResource,
		...options,
	});
}

function runFromEnvironment(): void {
	const host = process.env.CIMD_RESOLVER_HOST ?? "127.0.0.1";
	const portText = process.env.CIMD_RESOLVER_PORT ?? "8790";
	if (!/^\d{1,5}$/.test(portText)) {
		console.error("CIMD_RESOLVER_PORT must be a port number between 1 and 65535.");
		process.exitCode = 1;
		return;
	}
	const port = Number(portText);
	if (port < 1 || port > 65535) {
		console.error("CIMD_RESOLVER_PORT must be a port number between 1 and 65535.");
		process.exitCode = 1;
		return;
	}

	let server: Server;
	try {
		server = resolveFromEnvironment();
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
		return;
	}
	server.on("error", (error) => {
		console.error(`CIMD resolver failed: ${error.message}`);
		process.exitCode = 1;
	});
	server.listen(port, host, () => {
		// Never log the secret or any request signature.
		console.log(
			`CIMD resolver listening on http://${host}:${port}${CIMD_RESOLVER_PATH} (put an HTTPS reverse proxy in front of it for a deployed Worker)`,
		);
	});
	const shutdown = () => {
		server.close(() => process.exit(0));
	};
	process.once("SIGINT", shutdown);
	process.once("SIGTERM", shutdown);
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
	runFromEnvironment();
}
