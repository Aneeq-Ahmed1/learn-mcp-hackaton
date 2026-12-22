// Gate 7d: the Node-only CIMD transport guarantees.
//
// These tests run in Node (see vitest.node.config.ts) because
// @better-auth/cimd/node and the resolver service use node:dns, node:https and
// node:http, which workerd does not have. The DNS resolver and HTTPS connection
// are wrapped only enough to let a real TLS server on 127.0.0.1 stand in for a
// public metadata host: the transport still resolves DNS itself, validates every
// answer as public, pins the validated address through its own lookup callback,
// keeps SNI/Host/certificate identity on metadata.test, and refuses redirects.
import { readFileSync } from "node:fs";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { RequestListener } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import tls from "node:tls";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import { createCimdTransport } from "../../src/cimd";
import { createCimdResolveHandler } from "../handler";
import {
	CIMD_RESOLVER_PATH,
	CIMD_RESOLVER_SIGNATURE_HEADERS,
	signCimdResolverRequest,
} from "../protocol";
import { createCimdResolverServer } from "../server";

type HttpsRequestFn = typeof import("node:https").request;
type DnsLookupResult = Array<{ address: string; family: number }>;

const state = vi.hoisted(() => ({
	dns: vi.fn(),
	request: null as HttpsRequestFn | null,
	realRequest: null as HttpsRequestFn | null,
}));

vi.mock("node:dns/promises", () => ({ lookup: state.dns }));
vi.mock("node:https", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:https")>();
	state.realRequest = actual.request;
	return {
		...actual,
		request: (...args: Parameters<HttpsRequestFn>) => {
			if (state.request) return state.request(...args);
			return actual.request(...args);
		},
	};
});

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const SECRET = "test-only-cimd-resolver-secret-32-chars";
const CLIENT_ID = "https://metadata.test/oauth/client.json";
const PUBLIC_IP = "93.184.216.34";

function fixture(name: string): string {
	return readFileSync(join(fixtures, name), "utf8");
}

let originalCAs: string[];

beforeAll(() => {
	originalCAs = tls.getCACertificates("default");
	tls.setDefaultCACertificates([...originalCAs, fixture("ca-cert.pem")]);
});

afterAll(() => {
	tls.setDefaultCACertificates(originalCAs);
});

beforeEach(() => {
	state.dns.mockReset();
	state.request = null;
});

const servers: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
	while (servers.length > 0) {
		const server = servers.pop();
		await server?.close();
	}
});

async function startTlsServer(
	certFile: string,
	keyFile: string,
	listener: RequestListener,
): Promise<{ port: number; close: () => Promise<void>; server: HttpsServer }> {
	const server = createHttpsServer(
		{ cert: fixture(certFile), key: fixture(keyFile) },
		listener,
	);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("expected a TCP address");
	}
	const close = () =>
		new Promise<void>((resolve) => {
			server.closeAllConnections();
			server.close(() => resolve());
		});
	servers.push({ close });
	return { port: address.port, close, server };
}

async function startResolver(
	options: Parameters<typeof createCimdResolverServer>[0] = {
		secret: SECRET,
		fetchMetadata: fetchClientMetadataResource,
	},
): Promise<string> {
	const server = createCimdResolverServer(options);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("expected a TCP address");
	}
	const close = () =>
		new Promise<void>((resolve) => {
			server.closeAllConnections();
			server.close(() => resolve());
		});
	servers.push({ close });
	return `http://127.0.0.1:${address.port}${CIMD_RESOLVER_PATH}`;
}

// Routes the transport's HTTPS connection to our local TLS server while leaving
// servername, Host header and certificate verification on metadata.test. The
// captured options let tests inspect what the transport asked for.
function routeToLoopback(port: number) {
	const captured: Array<{
		url: unknown;
		options: Record<string, unknown>;
	}> = [];
	state.request = ((url: unknown, options: unknown, callback?: unknown) => {
		const opts = options as Record<string, unknown>;
		captured.push({ url, options: opts });
		const localLookup = (
			_hostname: string,
			lookupOptions: { all?: boolean },
			cb: (...args: unknown[]) => void,
		) => {
			if (lookupOptions?.all) cb(null, [{ address: "127.0.0.1", family: 4 }]);
			else cb(null, "127.0.0.1", 4);
		};
		// Change only the TCP destination port; hostname, Host header, SNI and
		// certificate identity stay on metadata.test and are verified for real.
		const redirected = { ...opts, port, lookup: localLookup };
		return state.realRequest!(
			url as Parameters<HttpsRequestFn>[0],
			redirected as Parameters<HttpsRequestFn>[1],
			callback as Parameters<HttpsRequestFn>[2],
		);
	}) as HttpsRequestFn;
	return captured;
}

function mockDns(addresses: DnsLookupResult) {
	state.dns.mockResolvedValue(addresses);
}

function metadataDocument(clientId: string) {
	return JSON.stringify({
		client_id: clientId,
		client_name: "Node test client",
		redirect_uris: ["https://metadata.test/callback"],
		token_endpoint_auth_method: "none",
	});
}

function metadataListener(
	requests: Array<{
		url: string;
		host: string | undefined;
		servername: string | undefined;
	}>,
): RequestListener {
	return (req, res) => {
		requests.push({
			url: req.url ?? "",
			host: req.headers.host,
			servername: (req.socket as { servername?: string }).servername,
		});
		if (req.url !== "/oauth/client.json") {
			res.writeHead(404).end("not found");
			return;
		}
		res.writeHead(200, {
			"content-type": "application/json",
			etag: '"v1"',
		});
		res.end(metadataDocument(CLIENT_ID));
	};
}

describe("CIMD Node transport: SSRF and DNS rebinding", () => {
	it("refuses private, loopback, link-local and reserved hosts before connecting", async () => {
		state.request = vi.fn(() => {
			throw new Error("no connection may be attempted");
		}) as unknown as HttpsRequestFn;
		mockDns([{ address: "127.0.0.1", family: 4 }]);

		for (const url of [
			"https://127.0.0.1/oauth/client.json",
			"https://10.0.0.5/oauth/client.json",
			"https://172.16.0.5/oauth/client.json",
			"https://192.168.1.5/oauth/client.json",
			"https://169.254.169.254/latest/meta-data",
			"https://100.64.0.1/oauth/client.json",
			"https://[::1]/oauth/client.json",
			"https://[fc00::1]/oauth/client.json",
			"https://[fe80::1]/oauth/client.json",
			"https://localhost/oauth/client.json",
		]) {
			await expect(
				fetchClientMetadataResource(url, { method: "GET" }),
				url,
			).rejects.toThrow(/public-routable/);
		}
		expect(state.request).not.toHaveBeenCalled();
	});

	it("refuses a hostname when any DNS answer is private", async () => {
		state.request = vi.fn(() => {
			throw new Error("no connection may be attempted");
		}) as unknown as HttpsRequestFn;
		mockDns([
			{ address: PUBLIC_IP, family: 4 },
			{ address: "10.0.0.5", family: 4 },
		]);

		await expect(
			fetchClientMetadataResource(CLIENT_ID, { method: "GET" }),
		).rejects.toThrow(/public-routable/);
		expect(state.request).not.toHaveBeenCalled();
	});

	it("requires HTTPS and GET/HEAD before touching DNS or the network", async () => {
		state.request = vi.fn(() => {
			throw new Error("no connection may be attempted");
		}) as unknown as HttpsRequestFn;

		await expect(
			fetchClientMetadataResource("http://metadata.test/oauth/client.json", {
				method: "GET",
			}),
		).rejects.toThrow(/HTTPS/);
		await expect(
			fetchClientMetadataResource(CLIENT_ID, { method: "POST" }),
		).rejects.toThrow(/GET and HEAD/);
		expect(state.dns).not.toHaveBeenCalled();
		expect(state.request).not.toHaveBeenCalled();
	});

	it("resolves once, pins the validated address and keeps hostname TLS identity", async () => {
		const requests: Array<{
			url: string;
			host: string | undefined;
			servername: string | undefined;
		}> = [];
		const tlsServer = await startTlsServer(
			"server-cert.pem",
			"server-key.pem",
			metadataListener(requests),
		);
		mockDns([{ address: PUBLIC_IP, family: 4 }]);
		const captured = routeToLoopback(tlsServer.port);

		const response = await fetchClientMetadataResource(CLIENT_ID, {
			method: "GET",
			headers: { accept: "application/json" },
		});

		expect(response.status).toBe(200);
		expect(await response.text()).toContain("Node test client");
		expect(state.dns).toHaveBeenCalledTimes(1);
		expect(state.dns).toHaveBeenCalledWith("metadata.test", {
			all: true,
			verbatim: true,
		});
		expect(requests).toEqual([
			{
				url: "/oauth/client.json",
				host: "metadata.test",
				servername: "metadata.test",
			},
		]);

		// The transport asked Node for the original hostname and identities,
		// did not disable certificate checks, and pinned the validated address.
		const options = captured[0]?.options;
		expect(options?.servername).toBe("metadata.test");
		expect((options?.headers as Record<string, string>).host).toBe("metadata.test");
		expect(options?.agent).toBe(false);
		expect(options?.rejectUnauthorized).not.toBe(false);
		expect(typeof options?.lookup).toBe("function");

		// Even if the DNS answer changes after the first lookup (rebinding), the
		// pinned lookup callback keeps returning the validated address and makes
		// no second DNS query.
		mockDns([{ address: "10.0.0.5", family: 4 }]);
		const pinned = await new Promise<unknown[]>((resolve, reject) => {
			(options?.lookup as (
				hostname: string,
				opts: { all: boolean },
				cb: (error: Error | null, addresses: unknown[]) => void,
			) => void)("metadata.test", { all: true }, (error, addresses) => {
				if (error) reject(error);
				else resolve(addresses);
			});
		});
		expect(pinned).toEqual([{ address: PUBLIC_IP, family: 4 }]);
		expect(state.dns).toHaveBeenCalledTimes(1);
	});

	it("verifies the TLS certificate against the original hostname", async () => {
		const tlsServer = await startTlsServer(
			"wrong-cert.pem",
			"wrong-key.pem",
			metadataListener([]),
		);
		mockDns([{ address: PUBLIC_IP, family: 4 }]);
		routeToLoopback(tlsServer.port);

		await expect(
			fetchClientMetadataResource(CLIENT_ID, { method: "GET" }),
		).rejects.toThrow(/altname|does not match|certificate/i);
	});
});

describe("CIMD resolver service with the real Node transport", () => {
	it("fetches a metadata document end to end through the signed HTTP service", async () => {
		const requests: Array<{
			url: string;
			host: string | undefined;
			servername: string | undefined;
		}> = [];
		const tlsServer = await startTlsServer(
			"server-cert.pem",
			"server-key.pem",
			metadataListener(requests),
		);
		mockDns([{ address: PUBLIC_IP, family: 4 }]);
		routeToLoopback(tlsServer.port);
		const resolverUrl = await startResolver();

		const transport = createCimdTransport({
			CIMD_RESOLVER_URL: resolverUrl,
			CIMD_RESOLVER_SECRET: SECRET,
		});
		const response = await transport(CLIENT_ID, {
			method: "GET",
			headers: { accept: "application/json" },
			redirect: "manual",
		});

		expect(response.status).toBe(200);
		expect(response.headers.get("etag")).toBe('"v1"');
		expect(await response.text()).toContain("Node test client");
		expect(requests).toHaveLength(1);
	});

	it("authenticates resolver requests and rejects unauthenticated or oversized calls", async () => {
		const resolverUrl = await startResolver();
		const payload = JSON.stringify({
			url: CLIENT_ID,
			method: "GET",
			headers: { accept: "application/json" },
		});

		const unauth = await fetch(resolverUrl, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: payload,
		});
		expect(unauth.status).toBe(401);
		expect(await unauth.text()).toContain("unauthorized");

		const wrongPath = await fetch(resolverUrl.replace("/resolve", "/other"), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: payload,
		});
		expect(wrongPath.status).toBe(404);

		// A signed request with an oversized body is refused by size before fetch.
		const timestamp = Math.floor(Date.now() / 1000);
		const nonce = "oversized-request-nonce-0123456789";
		const hugeBody = JSON.stringify({ padding: "x".repeat(5000) });
		const signature = await signCimdResolverRequest(
			SECRET,
			timestamp,
			nonce,
			hugeBody,
		);
		const tooLarge = await fetch(resolverUrl, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				[CIMD_RESOLVER_SIGNATURE_HEADERS.timestamp]: String(timestamp),
				[CIMD_RESOLVER_SIGNATURE_HEADERS.nonce]: nonce,
				[CIMD_RESOLVER_SIGNATURE_HEADERS.signature]: signature,
			},
			body: hugeBody,
		});
		expect(tooLarge.status).toBe(413);
		expect(await tooLarge.text()).toContain("request_too_large");
	});

	it.each([301, 302, 303, 307, 308])(
		"refuses redirect status %i without following it",
		async (status) => {
			const hits: string[] = [];
			const tlsServer = await startTlsServer(
				"server-cert.pem",
				"server-key.pem",
				(req, res) => {
					hits.push(req.url ?? "");
					res.writeHead(status, {
						location: "https://metadata.test/oauth/redirected.json",
					});
					res.end("moved");
				},
			);
			mockDns([{ address: PUBLIC_IP, family: 4 }]);
			routeToLoopback(tlsServer.port);
			const resolverUrl = await startResolver();
			const transport = createCimdTransport({
				CIMD_RESOLVER_URL: resolverUrl,
				CIMD_RESOLVER_SECRET: SECRET,
			});

			await expect(
				transport(CLIENT_ID, { method: "GET", redirect: "manual" }),
			).rejects.toThrow(/redirect_refused/);
			expect(hits).toEqual(["/oauth/client.json"]);
		},
	);

	it("lets 304 Not Modified through for conditional revalidation", async () => {
		const hits: Array<string | undefined> = [];
		const tlsServer = await startTlsServer(
			"server-cert.pem",
			"server-key.pem",
			(req, res) => {
				hits.push(req.headers["if-none-match"] as string | undefined);
				if (req.headers["if-none-match"] === '"v1"') {
					res.writeHead(304, { etag: '"v1"', "cache-control": "max-age=60" });
					res.end();
					return;
				}
				res.writeHead(200, {
					"content-type": "application/json",
					etag: '"v1"',
				});
				res.end(metadataDocument(CLIENT_ID));
			},
		);
		mockDns([{ address: PUBLIC_IP, family: 4 }]);
		routeToLoopback(tlsServer.port);
		const resolverUrl = await startResolver();
		const transport = createCimdTransport({
			CIMD_RESOLVER_URL: resolverUrl,
			CIMD_RESOLVER_SECRET: SECRET,
		});

		const response = await transport(CLIENT_ID, {
			method: "GET",
			headers: { "if-none-match": '"v1"' },
			redirect: "manual",
		});

		expect(response.status).toBe(304);
		expect(response.headers.get("etag")).toBe('"v1"');
		expect(await response.text()).toBe("");
		expect(hits).toEqual(['"v1"']);
	});

	it("enforces response size limits before returning metadata", async () => {
		const tlsServer = await startTlsServer(
			"server-cert.pem",
			"server-key.pem",
			(_req, res) => {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						client_id: CLIENT_ID,
						client_name: "x".repeat(1000),
						redirect_uris: ["https://metadata.test/callback"],
					}),
				);
			},
		);
		mockDns([{ address: PUBLIC_IP, family: 4 }]);
		routeToLoopback(tlsServer.port);
		const resolverUrl = await startResolver({
			secret: SECRET,
			fetchMetadata: fetchClientMetadataResource,
			maxResponseBytes: 200,
		});
		const transport = createCimdTransport({
			CIMD_RESOLVER_URL: resolverUrl,
			CIMD_RESOLVER_SECRET: SECRET,
		});

		await expect(
			transport(CLIENT_ID, { method: "GET", redirect: "manual" }),
		).rejects.toThrow(/metadata_too_large/);
	});

	it("enforces the resolver timeout and reports a transient 504", async () => {
		const tlsServer = await startTlsServer(
			"server-cert.pem",
			"server-key.pem",
			(_req, res) => {
				setTimeout(() => {
					if (!res.destroyed) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(metadataDocument(CLIENT_ID));
					}
				}, 400);
			},
		);
		mockDns([{ address: PUBLIC_IP, family: 4 }]);
		routeToLoopback(tlsServer.port);
		const resolverUrl = await startResolver({
			secret: SECRET,
			fetchMetadata: fetchClientMetadataResource,
			timeoutMs: 40,
		});
		const transport = createCimdTransport({
			CIMD_RESOLVER_URL: resolverUrl,
			CIMD_RESOLVER_SECRET: SECRET,
		});

		const started = Date.now();
		const response = await transport(CLIENT_ID, {
			method: "GET",
			redirect: "manual",
		});
		const elapsed = Date.now() - started;

		expect(response.status).toBe(504);
		expect(elapsed).toBeLessThan(350);
	});

	it("keeps the resolver handler's redirect refusal in-process as well", async () => {
		const handler = createCimdResolveHandler({
			secret: SECRET,
			fetchMetadata: async () =>
				new Response(null, {
					status: 302,
					headers: { location: "https://private.example/" },
				}),
		});
		const timestamp = Math.floor(Date.now() / 1000);
		const nonce = "in-process-nonce-0123456789abcdef";
		const body = JSON.stringify({
			url: CLIENT_ID,
			method: "GET",
			headers: {},
		});
		const signature = await signCimdResolverRequest(
			SECRET,
			timestamp,
			nonce,
			body,
		);
		const reply = await handler(
			new Request("http://localhost/resolve", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					[CIMD_RESOLVER_SIGNATURE_HEADERS.timestamp]: String(timestamp),
					[CIMD_RESOLVER_SIGNATURE_HEADERS.nonce]: nonce,
					[CIMD_RESOLVER_SIGNATURE_HEADERS.signature]: signature,
				},
				body,
			}),
		);
		expect(reply.status).toBe(502);
		expect(await reply.text()).toContain("redirect_refused");
	});
});
