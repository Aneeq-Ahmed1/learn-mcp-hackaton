import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

// The MCP endpoint the Worker exposes. `exports.default.fetch()` calls the real
// default export from src/index.ts, so the module-level handler, the per-request
// McpServer factory, the `/mcp` route and the `cloudflare:workers` env binding
// all run exactly as they do in production.
const MCP_URL = "https://example.workers.dev/mcp";
const ACCEPT = "application/json, text/event-stream";

// Miniflare's test dispatch does not synthesise a Host header, and the handler
// correctly rejects a request without one, so the test supplies the host the
// URL implies. Real clients always send it.
const HOST = "example.workers.dev";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type Note = {
  id: string;
  title: string;
  content: string;
  createdAt: string;
};

type NoteSummary = {
  id: string;
  title: string;
  createdAt: string;
};

type JsonSchema = {
  type?: string;
  properties?: Record<string, Record<string, unknown>>;
  required?: string[];
};

type Tool = {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: JsonSchema;
  outputSchema?: JsonSchema;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
};

// Every tool result shares this shape; each tool fills the fields it returns.
type Structured = {
  note?: Note;
  notes?: NoteSummary[];
  count?: number;
  nextCursor?: string;
  deleted?: boolean;
  id?: string;
  title?: string;
};

type JsonRpcResult = {
  content?: Array<{ type: string; text: string }>;
  structuredContent?: Structured;
  isError?: boolean;
  tools?: Tool[];
};

type JsonRpcReply = {
  jsonrpc: "2.0";
  id: number;
  result?: JsonRpcResult;
  error?: { code: number; message: string };
};

type Reply = { status: number; body: JsonRpcReply };

let nextRequestId = 1;

/** Sends one JSON-RPC request to the Worker and unwraps the response body. */
async function rpc(
  method: string,
  params: Record<string, unknown>,
  id = nextRequestId++,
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

function callTool(
  name: string,
  args: Record<string, unknown> = {},
): Promise<Reply> {
  return rpc("tools/call", { name, arguments: args });
}

async function listTools(): Promise<Tool[]> {
  const { body } = await rpc("tools/list", {});
  const tools = body.result?.tools;
  if (!tools) {
    throw new Error("tools/list returned no tools");
  }
  return tools;
}

function toolMap(tools: Tool[]): Record<string, Tool> {
  return Object.fromEntries(tools.map((tool) => [tool.name, tool]));
}

function noteOf(reply: Reply): Note {
  const note = reply.body.result?.structuredContent?.note;
  if (!note) {
    throw new Error("expected structuredContent.note in the tool result");
  }
  return note;
}

function textOf(reply: Reply): string {
  return reply.body.result?.content?.[0]?.text ?? "";
}

/**
 * Removes every key between tests. Miniflare gives the test Worker its own
 * local KV namespace (from the `NOTES` binding in wrangler.jsonc), never the
 * live Cloudflare namespace, and clearing keeps each test independent.
 */
async function clearNotes(): Promise<void> {
  const page = await env.NOTES.list({ limit: 1000 });
  await Promise.all(page.keys.map((key) => env.NOTES.delete(key.name)));
}

/** Seeds notes through the real create_note tool, not by writing KV by hand. */
async function createNote(title: string, content: string): Promise<Note> {
  const reply = await callTool("create_note", { title, content });
  expect(reply.status).toBe(200);
  expect(reply.body.error).toBeUndefined();
  expect(reply.body.result?.isError).toBeUndefined();
  return noteOf(reply);
}

/** Seeds many notes for pagination tests in one pass, through the same format. */
async function seedNotes(count: number): Promise<Note[]> {
  const seeded: Note[] = [];
  for (let index = 0; index < count; index += 1) {
    const note: Note = {
      id: crypto.randomUUID(),
      title: `Seeded note ${index + 1}`,
      content: `Seeded content ${index + 1}`,
      createdAt: new Date(Date.now() + index).toISOString(),
    };
    await env.NOTES.put(`note:${note.id}`, JSON.stringify(note), {
      metadata: { title: note.title, createdAt: note.createdAt },
    });
    seeded.push(note);
  }
  return seeded;
}

beforeEach(async () => {
  await clearNotes();
});

describe("protocol surface", () => {
  it("exposes exactly the four notes tools", async () => {
    const tools = await listTools();

    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_notes",
    ]);
  });

  it("no longer exposes the Step 01 greet or get_time tools", async () => {
    const names = (await listTools()).map((tool) => tool.name);

    expect(names).not.toContain("greet");
    expect(names).not.toContain("get_time");
  });

  it("advertises an object input and output schema for every tool", async () => {
    for (const tool of await listTools()) {
      expect(tool.description?.trim().length ?? 0).toBeGreaterThan(20);
      expect(tool.inputSchema?.type).toBe("object");
      expect(tool.outputSchema?.type).toBe("object");
      expect(Object.keys(tool.inputSchema?.properties ?? {}).length).toBeGreaterThan(
        0,
      );
      expect(
        Object.keys(tool.outputSchema?.properties ?? {}).length,
      ).toBeGreaterThan(0);
    }
  });

  it("advertises the expected input fields and limits", async () => {
    const tools = toolMap(await listTools());

    const listInput = tools.list_notes.inputSchema;
    // limit has a default, so it is optional on the input side; cursor too.
    expect(listInput?.required ?? []).toEqual([]);
    const listProps = listInput?.properties ?? {};
    expect(listProps.limit).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 50,
      default: 20,
    });
    expect(listProps.cursor).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: 2048,
    });

    const createInput = tools.create_note.inputSchema;
    expect([...(createInput?.required ?? [])].sort()).toEqual([
      "content",
      "title",
    ]);
    const createProps = createInput?.properties ?? {};
    expect(createProps.title).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: 200,
    });
    expect(createProps.content).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: 10_000,
    });

    for (const name of ["get_note", "delete_note"]) {
      const input = tools[name].inputSchema;
      expect(input?.required).toEqual(["id"]);
      expect((input?.properties ?? {}).id).toMatchObject({
        type: "string",
        format: "uuid",
      });
    }
  });

  it("advertises the expected output fields", async () => {
    const tools = toolMap(await listTools());

    const listOutput = tools.list_notes.outputSchema;
    expect([...(listOutput?.required ?? [])].sort()).toEqual([
      "count",
      "notes",
    ]);
    expect(Object.keys(listOutput?.properties ?? {}).sort()).toEqual([
      "count",
      "nextCursor",
      "notes",
    ]);

    expect(tools.get_note.outputSchema?.required).toEqual(["note"]);
    expect(tools.create_note.outputSchema?.required).toEqual(["note"]);
    expect([...(tools.delete_note.outputSchema?.required ?? [])].sort()).toEqual([
      "deleted",
      "id",
      "title",
    ]);
  });

  it("marks the read tools read-only and delete destructive", async () => {
    const tools = toolMap(await listTools());

    expect(tools.list_notes.annotations?.readOnlyHint).toBe(true);
    expect(tools.get_note.annotations?.readOnlyHint).toBe(true);
    expect(tools.create_note.annotations?.destructiveHint).toBe(false);
    expect(tools.delete_note.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
    });
  });

  it("returns schema-validation failures as recoverable tool errors", async () => {
    // This goes through the real tools/call path, so the SDK validates the
    // arguments exactly as it does for a client. A validation failure must be
    // a successful JSON-RPC response flagged isError, not a protocol failure.
    const reply = await callTool("create_note", { title: "Missing content" });

    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();
    expect(reply.body.result?.isError).toBe(true);
    expect(reply.body.result?.structuredContent).toBeUndefined();
    expect(textOf(reply)).toContain("Input validation error");
    expect(textOf(reply)).toContain("create_note");
  });
});

describe("list_notes", () => {
  it("returns an empty page when the namespace is empty", async () => {
    const reply = await callTool("list_notes", {});

    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();
    expect(reply.body.result?.isError).toBeUndefined();
    expect(reply.body.result?.structuredContent).toEqual({
      notes: [],
      count: 0,
    });
    expect(textOf(reply)).toContain("No notes");
  });

  it("returns summaries and metadata without the full note text", async () => {
    const first = await createNote(
      "Karachi Foods",
      "Ali wants a price list by Friday.",
    );
    const second = await createNote(
      "Lahore Retail",
      "Ask about the December order.",
    );

    const reply = await callTool("list_notes", {});
    const notes = reply.body.result?.structuredContent?.notes ?? [];

    expect(notes).toHaveLength(2);
    const byId = new Map(notes.map((note) => [note.id, note]));
    expect(byId.get(first.id)).toEqual({
      id: first.id,
      title: first.title,
      createdAt: first.createdAt,
    });
    expect(byId.get(second.id)).toEqual({
      id: second.id,
      title: second.title,
      createdAt: second.createdAt,
    });
    for (const note of notes) {
      expect(Object.keys(note).sort()).toEqual(["createdAt", "id", "title"]);
    }
    // The page must not carry any of the note bodies.
    expect(JSON.stringify(notes)).not.toContain("price list by Friday");
    expect(JSON.stringify(notes)).not.toContain("December order");
    expect(reply.body.result?.structuredContent?.count).toBe(2);
    expect(textOf(reply)).toContain("2 notes");
  });

  it("uses a default page size of 20", async () => {
    await seedNotes(25);

    const reply = await callTool("list_notes", {});
    const structured = reply.body.result?.structuredContent;

    expect(structured?.notes).toHaveLength(20);
    expect(structured?.count).toBe(20);
    expect(structured?.nextCursor).toBeTypeOf("string");
    expect(textOf(reply)).toContain("nextCursor");
  });

  it("accepts limit 1 and the maximum limit of 50", async () => {
    await seedNotes(3);

    const smallest = await callTool("list_notes", { limit: 1 });
    expect(smallest.body.result?.isError).toBeUndefined();
    expect(smallest.body.result?.structuredContent?.notes).toHaveLength(1);

    const largest = await callTool("list_notes", { limit: 50 });
    expect(largest.body.result?.isError).toBeUndefined();
    expect(largest.body.result?.structuredContent?.notes).toHaveLength(3);
  });

  it.each([
    { label: "zero", limit: 0 },
    { label: "above the maximum", limit: 51 },
    { label: "fractional", limit: 2.5 },
    { label: "a string", limit: "ten" },
  ])("rejects a limit that is $label", async ({ limit }) => {
    const reply = await callTool("list_notes", { limit });

    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();
    expect(reply.body.result?.isError).toBe(true);
    expect(reply.body.result?.structuredContent).toBeUndefined();
    expect(textOf(reply)).toContain("list_notes");
  });

  it("pages with the cursor without duplicates", async () => {
    const seeded = await seedNotes(5);
    const seen: string[] = [];
    let cursor: string | undefined;

    // Five pages of two would be enough; stop as soon as the server says there
    // is no next page, and fail if it keeps paging forever.
    for (let page = 0; page < 5; page += 1) {
      const reply = await callTool(
        "list_notes",
        cursor ? { limit: 2, cursor } : { limit: 2 },
      );
      const notes = reply.body.result?.structuredContent?.notes ?? [];
      seen.push(...notes.map((note) => note.id));
      cursor = reply.body.result?.structuredContent?.nextCursor;
      if (!cursor) {
        break;
      }
    }

    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
    expect(seen.sort()).toEqual(seeded.map((note) => note.id).sort());
  });

  it("turns an unrecognised or empty cursor into a recoverable error", async () => {
    for (const cursor of ["not-a-real-cursor", "v1:"]) {
      const reply = await callTool("list_notes", { cursor });

      expect(reply.status).toBe(200);
      expect(reply.body.error).toBeUndefined();
      expect(reply.body.result?.isError).toBe(true);
      expect(reply.body.result?.structuredContent).toBeUndefined();
      expect(textOf(reply)).toMatch(/cursor/i);
      expect(textOf(reply)).toContain("without a cursor");
    }
  });
});

describe("create_note", () => {
  it("creates a note and returns structured output plus a text summary", async () => {
    const reply = await callTool("create_note", {
      title: "Karachi Foods",
      content: "Ali wants a price list by Friday.",
    });

    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();
    expect(reply.body.result?.isError).toBeUndefined();

    const note = noteOf(reply);
    expect(note.id).toMatch(UUID_PATTERN);
    expect(note.title).toBe("Karachi Foods");
    expect(note.content).toBe("Ali wants a price list by Friday.");
    expect(Number.isNaN(Date.parse(note.createdAt))).toBe(false);
    expect(textOf(reply)).toContain("Karachi Foods");
    expect(textOf(reply)).toContain(note.id);
  });

  it("stores the full note and only title/createdAt as KV metadata", async () => {
    const note = await createNote(
      "Karachi Foods",
      "Ali wants a price list by Friday.",
    );

    const raw = await env.NOTES.get(`note:${note.id}`);
    if (raw === null) {
      throw new Error("the created note was not stored in KV");
    }
    expect(JSON.parse(raw)).toEqual(note);

    const stored = await env.NOTES.getWithMetadata(`note:${note.id}`);
    expect(stored.metadata).toEqual({
      title: note.title,
      createdAt: note.createdAt,
    });
    // Metadata is what list_notes reads; the body must not live there.
    expect(JSON.stringify(stored.metadata)).not.toContain("price list");
  });

  it("trims the title and content before storing them", async () => {
    const note = await createNote("  Karachi Foods  ", "  Ali wants a price list.  ");

    expect(note.title).toBe("Karachi Foods");
    expect(note.content).toBe("Ali wants a price list.");

    const raw = await env.NOTES.get(`note:${note.id}`);
    if (raw === null) {
      throw new Error("the created note was not stored in KV");
    }
    expect(JSON.parse(raw)).toMatchObject({
      title: "Karachi Foods",
      content: "Ali wants a price list.",
    });
  });

  it.each([
    { label: "an empty title", args: { title: "", content: "body" } },
    {
      label: "a whitespace-only title",
      args: { title: "   ", content: "body" },
    },
    { label: "an empty content", args: { title: "Title", content: "" } },
    {
      label: "a whitespace-only content",
      args: { title: "Title", content: "   " },
    },
    {
      label: "an oversized title",
      args: { title: "x".repeat(201), content: "body" },
    },
    {
      label: "oversized content",
      args: { title: "Title", content: "x".repeat(10_001) },
    },
    { label: "a missing title", args: { content: "body" } },
    { label: "a missing content", args: { title: "Title" } },
    { label: "a numeric title", args: { title: 123, content: "body" } },
    {
      label: "an extra field",
      args: { title: "Title", content: "body", secret: true },
    },
  ])("rejects $label", async ({ args }) => {
    const reply = await callTool("create_note", args);

    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();
    expect(reply.body.result?.isError).toBe(true);
    expect(reply.body.result?.structuredContent).toBeUndefined();
    expect(textOf(reply)).toContain("create_note");
    // A rejected call must not leave anything in the namespace.
    expect((await env.NOTES.list({ prefix: "note:" })).keys).toHaveLength(0);
  });

  it("creates ten notes in parallel with ten unique IDs", async () => {
    const replies = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        callTool("create_note", {
          title: `Parallel note ${index + 1}`,
          content: `Body ${index + 1}`,
        }),
      ),
    );

    const notes = replies.map((reply) => noteOf(reply));
    const ids = notes.map((note) => note.id);

    expect(notes).toHaveLength(10);
    expect(new Set(ids).size).toBe(10);
    for (const note of notes) {
      expect(note.id).toMatch(UUID_PATTERN);
      expect(note.title).toMatch(/^Parallel note \d+$/);
    }

    const stored = await env.NOTES.list({ prefix: "note:" });
    expect(stored.keys).toHaveLength(10);
  });
});

describe("get_note", () => {
  it("returns the full note that was created", async () => {
    const created = await createNote(
      "Karachi Foods",
      "Ali wants a price list by Friday.",
    );

    const reply = await callTool("get_note", { id: created.id });

    expect(reply.status).toBe(200);
    expect(reply.body.result?.isError).toBeUndefined();
    expect(noteOf(reply)).toEqual(created);
    expect(textOf(reply)).toContain(created.title);
  });

  it("returns a recoverable error for a missing note", async () => {
    const missing = crypto.randomUUID();

    const reply = await callTool("get_note", { id: missing });

    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();
    expect(reply.body.result?.isError).toBe(true);
    expect(reply.body.result?.structuredContent).toBeUndefined();
    expect(textOf(reply)).toContain(`No note has ID "${missing}"`);
    expect(textOf(reply)).toContain("list_notes");
  });

  it("rejects an ID that is not a UUID as a recoverable error", async () => {
    const reply = await callTool("get_note", { id: "not-a-uuid" });

    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();
    expect(reply.body.result?.isError).toBe(true);
    expect(reply.body.result?.structuredContent).toBeUndefined();
    expect(textOf(reply)).toContain("Input validation error");
    expect(textOf(reply)).toContain("get_note");
  });
});

describe("delete_note", () => {
  it("deletes a note and reports what was removed", async () => {
    const note = await createNote(
      "Karachi Foods",
      "Ali wants a price list by Friday.",
    );

    const reply = await callTool("delete_note", { id: note.id });

    expect(reply.status).toBe(200);
    expect(reply.body.result?.isError).toBeUndefined();
    expect(reply.body.result?.structuredContent).toEqual({
      deleted: true,
      id: note.id,
      title: note.title,
    });
    expect(textOf(reply)).toContain(note.title);
    expect(await env.NOTES.get(`note:${note.id}`)).toBeNull();
  });

  it("makes a deleted note impossible to retrieve or list", async () => {
    const note = await createNote(
      "Karachi Foods",
      "Ali wants a price list by Friday.",
    );
    await callTool("delete_note", { id: note.id });

    const get = await callTool("get_note", { id: note.id });
    expect(get.body.result?.isError).toBe(true);
    expect(textOf(get)).toContain("No note has ID");

    const list = await callTool("list_notes", {});
    const ids = (list.body.result?.structuredContent?.notes ?? []).map(
      (item) => item.id,
    );
    expect(ids).not.toContain(note.id);
  });

  it("returns a recoverable error when the note was never there", async () => {
    const reply = await callTool("delete_note", { id: crypto.randomUUID() });

    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();
    expect(reply.body.result?.isError).toBe(true);
    expect(reply.body.result?.structuredContent).toBeUndefined();
    expect(textOf(reply)).toContain("nothing was deleted");
    expect(textOf(reply)).toContain("list_notes");
  });

  it("returns a recoverable error when the note was already deleted", async () => {
    const note = await createNote(
      "Karachi Foods",
      "Ali wants a price list by Friday.",
    );
    await callTool("delete_note", { id: note.id });

    const second = await callTool("delete_note", { id: note.id });

    expect(second.body.result?.isError).toBe(true);
    expect(textOf(second)).toContain("nothing was deleted");
  });

  it("rejects an ID that is not a UUID as a recoverable error", async () => {
    const reply = await callTool("delete_note", { id: "123" });

    expect(reply.body.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("Input validation error");
    expect(textOf(reply)).toContain("delete_note");
  });
});
