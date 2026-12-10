# Tool design comparison: a bad notes tool vs. the four Stockroom tools

This file is the before/after review for Step 02. The bad example lives in
[`examples/bad-note-tool.ts`](examples/bad-note-tool.ts). It is deliberately
kept outside `src/`, is never imported, and is therefore never bundled into the
deployed Worker. The production server is
[`src/index.ts`](src/index.ts).

The model never reads this code. It only sees each tool's **name**,
**description** and **input schema** in `tools/list`, plus the result of each
call. So every flaw below is really a flaw in the interface the model works
against.

## The bad design

```ts
// examples/bad-note-tool.ts (abridged)
server.registerTool(
  "notes",
  {
    // no description
    inputSchema: z.object({
      action: z.string().optional(),
      id: z.string().optional(),
      data: z.record(z.string(), z.unknown()).optional(),
    }),
    // no outputSchema, no annotations
  },
  async (args) => {
    if (args.action === "save") {
      notes.set(args.id ?? "note", args.data ?? {});
      return { content: [{ type: "text", text: "ok" }] };
    }
    // ...delete and get, then dump every note as the default...
  },
);
```

It looks shorter than the real server, and that is the trap: almost all of the
length in the good version is information the model and the host need.

## Why it is bad

| Flaw | What goes wrong in practice |
| --- | --- |
| **One vague name, `notes`** | The model cannot tell list, get, create and delete apart. On claude.ai, where tools are searched by the words in the user's request, "notes" may match nothing the user said ("show my saved notes", "delete the Karachi note"). |
| **No description** | The model guesses when to use the tool, so it calls `notes` for unrelated requests or never calls it at all. |
| **Everything optional** | An empty `{}` is a valid call. Nothing tells the model that `get` and `delete` need an `id`, or that `save` needs data, so wrong calls fail late. |
| **Free-form `action` string** | `"Save"`, `"saved"` or `"create"` are all accepted by the schema and all fall through to the dump-everything branch. An `enum` would have failed the call early with a clear message. |
| **Loose `data` object** | No title, no length limits and no types, so empty notes and 10 MB notes are equally valid. |
| **No `outputSchema`** | Neither the model nor a widget can rely on the result's shape. `"ok"` is not an answer to "what did you save?". |
| **No annotations** | The host cannot tell that `delete` is destructive, so it has no reason to ask the user first. A read-only action and a delete look identical. |
| **`throw new Error("ERR_404")`** | The model learns nothing it can act on, and users are told the server is broken. |
| **Module-level `Map`** | Notes disappear when the isolate is recycled and are invisible to every other copy of the Worker. It works locally and fails in production. |
| **Dumps every note by default** | Full text for every note fills the model's context, slows the conversation and buries the user's instructions. |

## The good design: four tools, one job each

| | `list_notes` | `get_note` | `create_note` | `delete_note` |
| --- | --- | --- | --- | --- |
| **Purpose** | Page through note summaries | Read one full note | Save a new note | Remove one note |
| **Input** | `limit` (1–50, default 20), optional `cursor` | `id` (UUID) | `title` (1–200), `content` (1–10,000) | `id` (UUID) |
| **Output schema** | `{ notes, count, nextCursor? }` | `{ note }` | `{ note }` | `{ deleted, id, title }` |
| **Text summary** | `3 notes on this page…` | `Note "…" (created …).` | `Created note "…" (ID …).` | `Deleted note "…" (ID …).` |
| **Annotations** | `readOnlyHint: true` | `readOnlyHint: true` | `readOnlyHint: false`, `destructiveHint: false` | `readOnlyHint: false`, `destructiveHint: true` |
| **Missing record** | Clear error if the cursor is stale | `isError` with "no note has that ID" + `list_notes` hint | — | `isError` with "nothing was deleted" + `list_notes` hint |
| **State** | Workers KV, read through `NOTES` | Workers KV | Workers KV, value + `{ title, createdAt }` metadata | Workers KV |

### 1. Names are search keys

The four names use the words users actually say: **list**, **get**, **create**,
**delete**, and **note**. A request like "show me the notes for Karachi Foods"
matches `list_notes`; "delete the price-list note" matches `delete_note`. The
bad tool's single name, `notes`, matches too broadly and cannot distinguish the
jobs.

### 2. Descriptions are prompts

Each description says *when* to use the tool, not just what it does:
`list_notes` is for finding a note or an ID, `get_note` is for reading one,
`create_note` is for saving something, `delete_note` is only for an explicit
delete request. The description also states what the tool returns, so the model
knows it will get a cursor or a note ID back.

### 3. Schemas are guardrails

The bad tool accepts anything. The good tools require exactly what each job
needs: a UUID for `get_note` and `delete_note`, a bounded title and content for
`create_note`, and a bounded page size and opaque cursor for `list_notes`. A
malformed call never reaches KV; the MCP SDK rejects it and returns the reason
as a tool error, which the model can correct on the next attempt.

### 4. Structured output and a short summary

Every successful call returns both:

- `structuredContent` that matches its `outputSchema`, so the model, and later a
  widget, can read IDs, titles and dates without parsing prose;
- one short text line for people, so the conversation stays readable.

`list_notes` returns summaries only. The full text is fetched by `get_note`, so
a long list never fills the model's context.

### 5. Annotations tell the host what is safe

`list_notes` and `get_note` are read-only, so the host may call them without
asking. `delete_note` is marked destructive, so hosts that support confirmation
prompts can ask the user before the call, and `create_note` is explicitly
non-destructive so it is not treated like a delete.

### 6. Errors say what to do next

The bad tool throws `ERR_404`. The good tools return `isError: true` with a
sentence the model can act on: which ID was missing and that `list_notes` will
find the right one. The SDK also turns unexpected exceptions and schema
failures into the same recoverable result shape, so a bad call never becomes an
opaque transport failure.

### 7. Stateless by design

The notes live in Workers KV, not in a module-level `Map`. Any copy of the
Worker can read them after a request, and a recycled isolate loses nothing.
`list_notes` stores `{ title, createdAt }` as KV metadata so a page of summaries
is one cheap `list` call, and it wraps KV's cursor in a versioned `nextCursor`
token instead of returning every note at once. KV is eventually consistent,
which is acceptable for notes; real business data moves to Postgres in Step 5.

## What makes a well-designed MCP tool

Use this as a checklist for later steps:

- **One job per tool**, with a name built from the words users use.
- **A description that says when to use it**, what it returns and what it does
  not do.
- **A tight input schema**: required fields, enums, formats and length limits.
- **An output schema plus `structuredContent`**, and a short text summary.
- **Correct annotations** (`readOnlyHint`, `destructiveHint`, `idempotentHint`,
  `openWorldHint`) so the host can make safe permission decisions.
- **Recoverable errors** that name the problem and the next call to try.
- **State in a shared store**, never in module memory.
- **Small, paged responses**, so the model keeps room for the conversation.

## Known limits of this step

- KV returns keys in **lexicographic order**, not newest-first, so `list_notes`
  pages through notes by key rather than by date. Ordering by `createdAt` is a
  job for the relational database in Step 5.
- KV is eventually consistent: a note created in one region may take up to a
  minute to appear in another. That is acceptable for notes and is not a bug.
- Notes are **global**, not per user, until authentication arrives in Step 4.
- A missing-note error is a normal `isError` result. Malformed input is rejected
  by the SDK against the same schema the model was shown, and the SDK returns
  that rejection as an `isError` result too, so neither case is an opaque
  exception.

## Try it

After deploying, ask Claude or ChatGPT these without naming a tool:

1. "What notes do we have for Karachi Foods?"
2. "Read me the note about the Friday price list."
3. "Save a note that Ali wants the new price list by Friday."
4. "Delete the note I just created about Ali."
5. "Show me everything we have written down about this account."

If a request picks the wrong tool, the fix is almost always in the name or the
first sentence of the description, not in the handler code.
