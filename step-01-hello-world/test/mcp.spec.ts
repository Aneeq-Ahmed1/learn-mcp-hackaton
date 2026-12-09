import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// The MCP endpoint the Worker exposes. `exports.default.fetch()` calls the real
// default export from src/index.ts, so the module-level handler, the per-request
// McpServer factory and the `/mcp` route all run exactly as they do in
// production.
const MCP_URL = "https://example.workers.dev/mcp";
const ACCEPT = "application/json, text/event-stream";

// Miniflare's test dispatch does not synthesise a Host header, and the handler
// correctly rejects a request without one, so the test supplies the host the
// URL implies. Real clients always send it.
const HOST = "example.workers.dev";

type JsonRpcReply = {
  jsonrpc: "2.0";
  id: number;
  result?: {
    content?: Array<{ type: string; text: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    tools?: Array<{ name: string }>;
  };
  error?: { code: number; message: string };
};

type Reply = { status: number; body: JsonRpcReply };

/** Sends one JSON-RPC request to the Worker and unwraps the response body. */
async function rpc(
  method: string,
  params: Record<string, unknown>,
  id: number,
): Promise<Reply> {
  const response = await exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: ACCEPT,
      host: HOST,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });

  const text = await response.text();
  const contentType = response.headers.get("content-type") ?? "";

  // The handler answers either as Server-Sent Events ("event: message" then one
  // "data: {...}" line) or as a plain JSON body, depending on what the client
  // accepts, so handle both shapes here.
  const payload = contentType.includes("text/event-stream")
    ? text
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.replace(/^data:\s?/, ""))
        .join("\n")
    : text;

  if (payload.trim() === "") {
    throw new Error(
      `Empty JSON-RPC body (status ${response.status}, content-type "${contentType}")`,
    );
  }

  return { status: response.status, body: JSON.parse(payload) as JsonRpcReply };
}

describe("learn-mcp-step-01 over the real Worker", () => {
  it("lists exactly the greet and get_time tools", async () => {
    const { status, body } = await rpc("tools/list", {}, 1);

    expect(status).toBe(200);
    expect(body.result?.tools?.map((tool) => tool.name).sort()).toEqual([
      "get_time",
      "greet",
    ]);
  });

  it("answers 20 concurrent greet calls without mixing names up", async () => {
    const names = Array.from(
      { length: 20 },
      (_, index) => `User-${String(index + 1).padStart(2, "0")}`,
    );

    // Fire all 20 calls at once, before awaiting any of them. If any request
    // data lived in module scope, these would overwrite each other.
    const replies = await Promise.all(
      names.map((name, index) =>
        rpc("tools/call", { name: "greet", arguments: { name } }, index + 1),
      ),
    );

    expect(replies).toHaveLength(20);

    const seen = new Set<string>();
    replies.forEach(({ status, body }, index) => {
      const expectedGreeting = `Hello, ${names[index]}!`;

      expect(status).toBe(200);
      expect(body.error).toBeUndefined();
      expect(body.result?.isError).toBeUndefined();
      expect(body.result?.content).toEqual([
        { type: "text", text: expectedGreeting },
      ]);
      expect(body.result?.structuredContent).toEqual({
        greeting: expectedGreeting,
        name: names[index],
      });

      seen.add(String(body.result?.structuredContent?.name));
    });

    // Every caller got its own name back exactly once, and nobody was dropped.
    expect(seen.size).toBe(20);
    expect([...seen].sort()).toEqual([...names].sort());
  });

  it("returns a text summary and structured content for greet", async () => {
    const { body } = await rpc(
      "tools/call",
      { name: "greet", arguments: { name: "Aneeq" } },
      30,
    );

    expect(body.result?.content).toEqual([
      { type: "text", text: "Hello, Aneeq!" },
    ]);
    expect(body.result?.structuredContent).toEqual({
      greeting: "Hello, Aneeq!",
      name: "Aneeq",
    });
  });

  it("defaults get_time to Asia/Karachi", async () => {
    const { status, body } = await rpc(
      "tools/call",
      { name: "get_time", arguments: {} },
      40,
    );

    expect(status).toBe(200);
    const structured = body.result?.structuredContent ?? {};
    expect(structured.timezone).toBe("Asia/Karachi");

    const iso = String(structured.iso);
    const local = String(structured.local);
    expect(Number.isNaN(Date.parse(iso))).toBe(false);

    // The local string must be the same instant rendered in Karachi time.
    const expectedLocal = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Karachi",
      dateStyle: "medium",
      timeStyle: "medium",
    }).format(new Date(iso));
    expect(local).toBe(expectedLocal);
    expect(body.result?.content?.[0]?.text).toContain("Asia/Karachi");
  });

  it("honours an explicit timezone (Europe/London)", async () => {
    const { body } = await rpc(
      "tools/call",
      { name: "get_time", arguments: { timezone: "Europe/London" } },
      50,
    );

    const structured = body.result?.structuredContent ?? {};
    expect(structured.timezone).toBe("Europe/London");

    const expectedLocal = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/London",
      dateStyle: "medium",
      timeStyle: "medium",
    }).format(new Date(String(structured.iso)));
    expect(String(structured.local)).toBe(expectedLocal);
  });

  it("turns an unknown timezone into a recoverable tool error", async () => {
    const { status, body } = await rpc(
      "tools/call",
      { name: "get_time", arguments: { timezone: "Mars/Olympus" } },
      60,
    );

    // A recoverable error is a successful JSON-RPC response flagged isError,
    // not a crash or a transport failure.
    expect(status).toBe(200);
    expect(body.error).toBeUndefined();
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content?.[0]?.text).toContain(
      'Unknown timezone "Mars/Olympus"',
    );
    expect(body.result?.structuredContent).toBeUndefined();
  });
});
