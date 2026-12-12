import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handler } from "../src/index";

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
  resources?: ResourceEntry[];
  resourceTemplates?: ResourceTemplateEntry[];
  contents?: ResourceContents[];
  prompts?: PromptEntry[];
  description?: string;
  messages?: PromptMessage[];
};

// What `resources/list` and `resources/templates/list` advertise, and what
// `resources/read` returns, as a client sees them on the wire.
type ResourceEntry = {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
};

type ResourceTemplateEntry = {
  name: string;
  uriTemplate: string;
  title?: string;
  description?: string;
  mimeType?: string;
};

type ResourceContents = {
  uri?: string;
  mimeType?: string;
  text?: string;
};

// What `prompts/list` advertises and `prompts/get` returns, as a client sees it.
type PromptEntry = {
  name: string;
  title?: string;
  description?: string;
  arguments?: Array<{
    name: string;
    description?: string;
    required?: boolean;
  }>;
};

type PromptMessage = {
  role: string;
  content: { type: string; text: string };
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
  // The Worker always exports its default handler; cf's generated loopback
  // types make the export optional, so assert it here.
  const response = await exports.default!.fetch(MCP_URL, {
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

function resourceUri(id: string): string {
  return `note://${id}`;
}

async function listResources(): Promise<ResourceEntry[]> {
  const { body } = await rpc("resources/list", {});
  const resources = body.result?.resources;
  if (!resources) {
    throw new Error("resources/list returned no resources array");
  }
  return resources;
}

async function listResourceTemplates(): Promise<ResourceTemplateEntry[]> {
  const { body } = await rpc("resources/templates/list", {});
  const templates = body.result?.resourceTemplates;
  if (!templates) {
    throw new Error("resources/templates/list returned no templates array");
  }
  return templates;
}

function readResource(uri: string): Promise<Reply> {
  return rpc("resources/read", { uri });
}

async function listPrompts(): Promise<PromptEntry[]> {
  const { body } = await rpc("prompts/list", {});
  const prompts = body.result?.prompts;
  if (!prompts) {
    throw new Error("prompts/list returned no prompts array");
  }
  return prompts;
}

function getPrompt(args: Record<string, unknown> = {}): Promise<Reply> {
  return rpc("prompts/get", { name: "summarize_notes", arguments: args });
}

function messagesOf(reply: Reply): PromptMessage[] {
  const messages = reply.body.result?.messages;
  if (!messages) {
    throw new Error("prompts/get returned no messages");
  }
  return messages;
}

function textOf(reply: Reply): string {
  return reply.body.result?.content?.[0]?.text ?? "";
}

/**
 * Removes every key between tests. Miniflare gives the test Worker its own
 * local KV namespace (from the `NOTES` binding in cloudflare.config.ts), never the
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

describe("resources", () => {
  it("lists no resources when the namespace is empty", async () => {
    const reply = await rpc("resources/list", {});

    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();
    expect(reply.body.result?.resources).toEqual([]);
  });

  it("lists every note as a note:// resource without its text", async () => {
    const first = await createNote(
      "Karachi Foods",
      "Ali wants a price list by Friday.",
    );
    const second = await createNote(
      "Lahore Retail",
      "Ask about the December order.",
    );

    const resources = await listResources();

    expect(resources.map((resource) => resource.uri).sort()).toEqual(
      [resourceUri(first.id), resourceUri(second.id)].sort(),
    );
    const byUri = new Map(
      resources.map((resource) => [resource.uri, resource]),
    );
    expect(byUri.get(resourceUri(first.id))).toMatchObject({
      name: "Karachi Foods",
      mimeType: "text/plain",
    });
    // Listing carries addresses and titles, never the note bodies.
    expect(JSON.stringify(resources)).not.toContain("price list by Friday");
    expect(JSON.stringify(resources)).not.toContain("December order");
  });

  it("enumerates notes stored outside the tools as well", async () => {
    const seeded = await seedNotes(3);

    const resources = await listResources();

    expect(resources.map((resource) => resource.uri).sort()).toEqual(
      seeded.map((note) => resourceUri(note.id)).sort(),
    );
  });

  it("advertises the note://{id} resource template", async () => {
    const templates = await listResourceTemplates();

    expect(templates).toHaveLength(1);
    expect(templates[0]).toMatchObject({
      name: "note",
      uriTemplate: "note://{id}",
    });
  });

  it("reads a note's body through its resource URI", async () => {
    const note = await createNote(
      "Karachi Foods",
      "Ali wants a price list by Friday.",
    );

    const reply = await readResource(resourceUri(note.id));

    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();
    expect(reply.body.result?.contents).toEqual([
      {
        uri: resourceUri(note.id),
        mimeType: "text/plain",
        text: note.content,
      },
    ]);
  });

  it("answers an unknown note with a resource-not-found error", async () => {
    const missing = resourceUri(crypto.randomUUID());

    const reply = await readResource(missing);

    expect(reply.status).toBe(200);
    expect(reply.body.result).toBeUndefined();
    expect(reply.body.error?.code).toBe(-32602);
    expect(reply.body.error?.message).toContain(missing);
  });

  it("answers an ID that is not a UUID with the same not-found error", async () => {
    const reply = await readResource("note://not-a-uuid");

    expect(reply.status).toBe(200);
    expect(reply.body.result).toBeUndefined();
    expect(reply.body.error?.code).toBe(-32602);
    expect(reply.body.error?.message).toContain("note://not-a-uuid");
  });

  it("stops listing and reading a deleted note", async () => {
    const note = await createNote(
      "Karachi Foods",
      "Ali wants a price list by Friday.",
    );
    await callTool("delete_note", { id: note.id });

    expect(
      (await listResources()).map((resource) => resource.uri),
    ).not.toContain(resourceUri(note.id));

    const reply = await readResource(resourceUri(note.id));
    expect(reply.body.error?.code).toBe(-32602);
  });
});

describe("prompts", () => {
  it("lists summarize_notes with one optional tag argument", async () => {
    const prompts = await listPrompts();

    expect(prompts).toHaveLength(1);
    const [prompt] = prompts;
    expect(prompt.name).toBe("summarize_notes");
    expect(prompt.title?.trim().length ?? 0).toBeGreaterThan(0);
    expect(prompt.description?.trim().length ?? 0).toBeGreaterThan(20);

    expect(prompt.arguments).toHaveLength(1);
    expect(prompt.arguments?.[0]).toMatchObject({
      name: "tag",
      required: false,
    });
    expect(prompt.arguments?.[0]?.description?.trim().length ?? 0).toBeGreaterThan(
      0,
    );
  });

  it("builds the instruction without a tag by default", async () => {
    const reply = await getPrompt();

    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();

    const messages = messagesOf(reply);
    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe("user");
    expect(messages[0].content.type).toBe("text");

    const text = messages[0].content.text;
    expect(text).toContain("Summarize");
    expect(text).toContain("list_notes");
    expect(text).toContain("get_note");
    expect(text).toContain("note://{id}");
    expect(text).toContain("nextCursor");
    // No tag means no tag filter is mentioned.
    expect(text).not.toContain("tag \"");
  });

  it("adds the supplied tag to the instruction, quoted as data", async () => {
    const reply = await getPrompt({ tag: "pricing" });

    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();

    const text = messagesOf(reply)[0].content.text;
    expect(text).toContain('tag "pricing"');
    expect(text).toContain("whole word");
    expect(text).toContain("list_notes");
    expect(text).toContain("note://{id}");
  });

  it.each([
    { label: "an empty tag", args: { tag: "" } },
    { label: "a whitespace-only tag", args: { tag: "   " } },
    { label: "a tag over the length limit", args: { tag: "x".repeat(51) } },
    { label: "an extra argument", args: { tag: "pricing", extra: "yes" } },
  ])("rejects $label as invalid arguments", async ({ args }) => {
    const reply = await getPrompt(args);

    expect(reply.status).toBe(200);
    expect(reply.body.result).toBeUndefined();
    expect(reply.body.error?.code).toBe(-32602);
    expect(reply.body.error?.message).toContain(
      "Invalid arguments for prompt summarize_notes",
    );
    // A rejected prompt must not touch the notes.
    expect((await env.NOTES.list({ prefix: "note:" })).keys).toHaveLength(0);
  });

  it.each([
    { label: "a numeric tag", value: 42 },
    { label: "a boolean tag", value: true },
  ])(
    "rejects $label before the prompt runs, because prompt arguments are strings",
    async ({ value }) => {
      const reply = await getPrompt({ tag: value });

      expect(reply.status).toBe(200);
      expect(reply.body.result).toBeUndefined();
      expect(reply.body.error?.code).toBe(-32603);
      expect(reply.body.error?.message).toContain("expected string");
      expect((await env.NOTES.list({ prefix: "note:" })).keys).toHaveLength(0);
    },
  );

  it("has no side effects on the notes namespace", async () => {
    const before = await env.NOTES.list({ prefix: "note:" });
    expect(before.keys).toHaveLength(0);

    await getPrompt({ tag: "pricing" });

    const after = await env.NOTES.list({ prefix: "note:" });
    expect(after.keys).toHaveLength(0);
  });
});

describe("resource list notifications", () => {
  // The tool handlers call `handler.notify.resourcesChanged()`. Spying on that
  // method shows exactly when the server announces a changed note list. The
  // real `subscriptions/listen` stream is not exercised here because the
  // Workers runtime forbids reading one request's response stream from another
  // request's context; the local `curl.exe` demo in NOTIFICATIONS-DEMO.md
  // proves the end-to-end delivery.
  let changed: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    changed = vi
      .spyOn(handler.notify, "resourcesChanged")
      .mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("announces a create only after the note is stored", async () => {
    const note = await createNote(
      "Karachi Foods",
      "Ali wants a price list by Friday.",
    );

    expect(changed).toHaveBeenCalledTimes(1);
    // The announcement describes a real write, which is now listed.
    expect(await env.NOTES.get(`note:${note.id}`)).not.toBeNull();
    expect((await listResources()).map((resource) => resource.uri)).toContain(
      resourceUri(note.id),
    );
  });

  it("announces a delete only after the note is gone", async () => {
    const note = await createNote(
      "Lahore Retail",
      "Ask about the December order.",
    );
    changed.mockClear();

    const reply = await callTool("delete_note", { id: note.id });

    expect(reply.body.result?.isError).toBeUndefined();
    expect(changed).toHaveBeenCalledTimes(1);
    expect(await env.NOTES.get(`note:${note.id}`)).toBeNull();
  });

  it("stays quiet when create_note is rejected before writing", async () => {
    // An empty title fails input validation, so no note is written.
    const reply = await callTool("create_note", {
      title: "",
      content: "Never saved.",
    });

    expect(reply.body.result?.isError).toBe(true);
    expect(changed).not.toHaveBeenCalled();
    expect((await env.NOTES.list({ prefix: "note:" })).keys).toHaveLength(0);
  });

  it("stays quiet when delete_note deletes nothing", async () => {
    const reply = await callTool("delete_note", { id: crypto.randomUUID() });

    expect(reply.body.result?.isError).toBe(true);
    expect(changed).not.toHaveBeenCalled();
  });

  it("stays quiet for lists, reads and the prompt", async () => {
    const note = await createNote(
      "Multan Traders",
      "Quote needed for January.",
    );
    changed.mockClear();

    await callTool("list_notes", {});
    await callTool("get_note", { id: note.id });
    await listResources();
    await readResource(resourceUri(note.id));
    await getPrompt({ tag: "quote" });

    expect(changed).not.toHaveBeenCalled();
  });

  it("keeps tools, resources and the prompt working while announcing changes", async () => {
    const tools = await listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_notes",
    ]);

    const note = await createNote(
      "Quetta Wholesale",
      "Follow up on the delivery date.",
    );
    expect((await listResources()).map((resource) => resource.uri)).toContain(
      resourceUri(note.id),
    );

    const read = await readResource(resourceUri(note.id));
    expect(read.body.result?.contents?.[0]?.text).toBe(note.content);

    const prompt = await getPrompt({ tag: "delivery" });
    expect(prompt.body.error).toBeUndefined();
    expect(messagesOf(prompt)[0].content.text).toContain('tag "delivery"');

    // One create means exactly one announcement, and nothing else.
    expect(changed).toHaveBeenCalledTimes(1);
  });
});
