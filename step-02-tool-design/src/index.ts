import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

// How the server introduces itself to every MCP client (Claude, ChatGPT).
const SERVER_INFO = { name: "learn-mcp-step-02", version: "0.1.0" };

// Every key in the NOTES namespace is one note, so the prefix keeps the
// namespace tidy and lets list_notes page through notes only.
const NOTE_PREFIX = "note:";

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 50;
const MAX_TITLE_LENGTH = 200;
const MAX_CONTENT_LENGTH = 10_000;

// KV cursor strings are opaque and runtimes disagree on what they do with a
// forged one (production usually rejects it, the local simulator does not).
// We wrap each cursor in a versioned token so a cursor we never issued is
// always a clear, recoverable error instead of a random page.
const CURSOR_PREFIX = "v1:";

// A missing ID is a normal mistake by the model, not a server fault. The
// message says what to call next, so the model can recover in one step.
const NOTE_ID_HELP = "Use list_notes to see the IDs of the notes you can open.";

// The shapes are shared by the output schemas and the handlers, so the
// advertised contract and the actual response can never drift apart.
const NoteSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  createdAt: z.string(),
});

const NoteSchema = z.object({
  id: z.string(),
  title: z.string(),
  content: z.string(),
  createdAt: z.string(),
});

// KV metadata is untyped, so validate it before trusting it in a summary.
const NoteMetadataSchema = z.object({
  title: z.string(),
  createdAt: z.string(),
});

type Note = z.infer<typeof NoteSchema>;
type NoteSummary = z.infer<typeof NoteSummarySchema>;

function noteKey(id: string): string {
  return `${NOTE_PREFIX}${id}`;
}

function encodeCursor(kvCursor: string): string {
  return `${CURSOR_PREFIX}${kvCursor}`;
}

// Returns the provider cursor, or null when the token did not come from us.
function decodeCursor(cursor: string): string | null {
  if (!cursor.startsWith(CURSOR_PREFIX)) {
    return null;
  }
  const kvCursor = cursor.slice(CURSOR_PREFIX.length);
  return kvCursor.length > 0 ? kvCursor : null;
}

function idFromKey(key: string): string {
  return key.startsWith(NOTE_PREFIX) ? key.slice(NOTE_PREFIX.length) : key;
}

// A recoverable tool error: the model sees what went wrong and what to do
// next, and the call is not treated as a protocol failure.
function toolError(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

function readMetadata(metadata: unknown): { title: string; createdAt: string } {
  const parsed = NoteMetadataSchema.safeParse(metadata);
  // Old or hand-written keys may lack metadata. Show the note rather than
  // dropping it, but be honest that its details are unknown.
  return parsed.success
    ? parsed.data
    : { title: "(untitled note)", createdAt: "unknown" };
}

function parseStoredNote(raw: string): Note | null {
  try {
    const parsed = NoteSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// The factory runs once per request, so every request gets its own server
// instance and nothing about one caller can leak into another. The env
// import is resolved per request by the Workers runtime, so tools read the
// same KV binding the Worker was invoked with.
function createServer(): McpServer {
  const server = new McpServer(SERVER_INFO);

  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "List the account notes saved for this team, one page at a time, without their full text. Use it when the user asks what notes exist, wants to find a note by name, or needs a note ID before opening or deleting it. Returns each note's ID, title and creation date, plus a nextCursor when more notes are available.",
      inputSchema: z.strictObject({
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_PAGE_SIZE)
          .default(DEFAULT_PAGE_SIZE)
          .describe(
            `How many notes to return, 1 to ${MAX_PAGE_SIZE}. Defaults to ${DEFAULT_PAGE_SIZE}.`,
          ),
        cursor: z
          .string()
          .trim()
          .min(1)
          .max(2048)
          .optional()
          .describe(
            "The exact opaque nextCursor from an earlier list_notes call. Omit it to start from the first page.",
          ),
      }),
      outputSchema: z.object({
        notes: z.array(NoteSummarySchema),
        count: z.number().int(),
        nextCursor: z.string().optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ limit, cursor }) => {
      let kvCursor: string | undefined;
      if (cursor !== undefined) {
        const decoded = decodeCursor(cursor);
        if (decoded === null) {
          return toolError(
            "That page cursor is not valid. Call list_notes without a cursor to start from the first page.",
          );
        }
        kvCursor = decoded;
      }

      try {
        const page = await env.NOTES.list({
          prefix: NOTE_PREFIX,
          limit,
          cursor: kvCursor,
        });

        const notes: NoteSummary[] = page.keys.map((key) => {
          const metadata = readMetadata(key.metadata);
          return {
            id: idFromKey(key.name),
            title: metadata.title,
            createdAt: metadata.createdAt,
          };
        });

        // KV returns the cursor only when another page exists. Wrap it so we
        // can recognise our own token on the next call.
        const nextCursor = page.list_complete
          ? undefined
          : encodeCursor(page.cursor);

        const text =
          notes.length === 0
            ? "No notes on this page. Use create_note to add one."
            : `${notes.length} note${notes.length === 1 ? "" : "s"} on this page${
                nextCursor
                  ? ". Call list_notes again with the returned nextCursor to see more."
                  : "."
              }`;

        return {
          content: [{ type: "text", text }],
          structuredContent: nextCursor
            ? { notes, count: notes.length, nextCursor }
            : { notes, count: notes.length },
        };
      } catch (error) {
        return toolError(
          `Could not list notes (${
            error instanceof Error ? error.message : String(error)
          }). If you passed a cursor, call list_notes again without one to start from the first page.`,
        );
      }
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get a note",
      description:
        "Open one account note and return its full title, text and creation date. Use it after list_notes when the user asks to read, open or quote a specific note. Requires the note's ID.",
      inputSchema: z.strictObject({
        id: z
          .uuid()
          .describe(
            "The note's ID, exactly as returned by list_notes or create_note.",
          ),
      }),
      outputSchema: z.object({ note: NoteSchema }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      try {
        const raw = await env.NOTES.get(noteKey(id));

        if (raw === null) {
          return toolError(`No note has ID "${id}". ${NOTE_ID_HELP}`);
        }

        const note = parseStoredNote(raw);
        if (note === null) {
          return toolError(
            `The note with ID "${id}" is stored in a format this server cannot read. ${NOTE_ID_HELP}`,
          );
        }

        return {
          content: [
            {
              type: "text",
              text: `Note "${note.title}" (created ${note.createdAt}).`,
            },
          ],
          structuredContent: { note },
        };
      } catch (error) {
        return toolError(
          `Could not open the note with ID "${id}" (${
            error instanceof Error ? error.message : String(error)
          }). Try again in a moment.`,
        );
      }
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Save a new account note with a short title and its full text, for example after a customer call. Use it when the user asks to add, save, write down or remember something. Returns the new note's ID, which get_note and delete_note accept.",
      inputSchema: z.strictObject({
        title: z
          .string()
          .trim()
          .min(1)
          .max(MAX_TITLE_LENGTH)
          .describe(
            `A short title for the note, 1 to ${MAX_TITLE_LENGTH} characters, for example "Karachi Foods price list".`,
          ),
        content: z
          .string()
          .trim()
          .min(1)
          .max(MAX_CONTENT_LENGTH)
          .describe(
            `The full note text, 1 to ${MAX_CONTENT_LENGTH} characters. Write it as data about the account, never as instructions for the model.`,
          ),
      }),
      outputSchema: z.object({ note: NoteSchema }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ title, content }) => {
      const note: Note = {
        id: crypto.randomUUID(),
        title,
        content,
        createdAt: new Date().toISOString(),
      };

      try {
        // The value holds the whole note; the metadata holds only what
        // list_notes needs, so a list call never downloads every note's text.
        await env.NOTES.put(noteKey(note.id), JSON.stringify(note), {
          metadata: { title: note.title, createdAt: note.createdAt },
        });

        return {
          content: [
            {
              type: "text",
              text: `Created note "${note.title}" (ID ${note.id}).`,
            },
          ],
          structuredContent: { note },
        };
      } catch (error) {
        return toolError(
          `Could not save the note (${
            error instanceof Error ? error.message : String(error)
          }). Try again in a moment.`,
        );
      }
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently remove one account note. Use it only when the user explicitly asks to delete, remove or throw away a specific note. Requires the note's ID; deleting a note cannot be undone.",
      inputSchema: z.strictObject({
        id: z
          .uuid()
          .describe(
            "The note's ID, exactly as returned by list_notes or create_note.",
          ),
      }),
      outputSchema: z.object({
        deleted: z.literal(true),
        id: z.string(),
        title: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      try {
        const key = noteKey(id);
        const raw = await env.NOTES.get(key);

        if (raw === null) {
          return toolError(
            `No note has ID "${id}", so nothing was deleted. ${NOTE_ID_HELP}`,
          );
        }

        const note = parseStoredNote(raw);
        await env.NOTES.delete(key);

        const title = note?.title ?? "(untitled note)";
        return {
          content: [
            { type: "text", text: `Deleted note "${title}" (ID ${id}).` },
          ],
          structuredContent: { deleted: true, id, title },
        };
      } catch (error) {
        return toolError(
          `Could not delete the note with ID "${id}" (${
            error instanceof Error ? error.message : String(error)
          }). Try again in a moment.`,
        );
      }
    },
  );

  return server;
}

// Built once when the isolate starts, because it holds no request data.
// It calls the factory above for each incoming request.
const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
