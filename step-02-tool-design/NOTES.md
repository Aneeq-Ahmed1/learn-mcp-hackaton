- **Live `/mcp` URL:** https://learn-mcp-step-02.dabros031.workers.dev/mcp

# Step 02 — Designing Good Tools: My Notes

- **Date deployed:** 2026-12-09
- **Fork:** https://github.com/Aneeq-Ahmed1/learn-mcp-hackaton
- **Branch:** `main`
- **AI agent:** OpenCode with a free model (DeepSeek V4.1 Flash Free), the free route in
  [The Quratulain Zero-Cost AI Workflow](../docs/quratulain-zero-cost-ai-workflow.md),
  instead of Claude Code in a Claude project. It wrote the code and ran the commands; I
  reviewed each step, approved the Cloudflare login and the deploy, and tested the server
  in Claude and ChatGPT myself.

## What is deployed

| Item | Value |
| --- | --- |
| Worker name | `learn-mcp-step-02` |
| workers.dev subdomain | `dabros031` |
| MCP endpoint | `https://learn-mcp-step-02.dabros031.workers.dev/mcp` |
| Version ID | `ad9be017-1311-4225-ac83-63efa70617c8` (100% of traffic) |
| Deployed | 2026-12-09 22:22:53 UTC, from `step-02-tool-design/` with `npm run deploy` |
| Upload | 1241.36 KiB, gzip 214.81 KiB; Worker startup 85 ms |
| `compatibility_date` | `2026-12-09` (the UTC day the step was created) |
| Bindings, secrets | KV binding `NOTES` → namespace `learn-mcp-step-02-notes`; no secrets and no `.dev.vars` in this step |

## The four tools

Notes live in Workers KV under the key `note:<uuid>`, never in the Worker's memory, because
Cloudflare may answer the next call from a different copy of the Worker (book lesson 17.4).
The key's value is the full note as JSON; its KV metadata holds `title` and `createdAt`, so
`list_notes` can page through titles without loading every note's text.

| Tool | Input | Output | Annotations |
| --- | --- | --- | --- |
| `list_notes` | optional `limit` 1–50 (default 20), optional `cursor` from a previous page | text summary plus `{ notes: [{ id, title, createdAt }], count, nextCursor? }` — no note text | `readOnlyHint: true`, `openWorldHint: false` |
| `get_note` | `id`, a UUID | text with the full note plus `{ note: { id, title, content, createdAt } }` | `readOnlyHint: true`, `openWorldHint: false` |
| `create_note` | `title` 1–200 characters, `content` 1–10,000 characters | text summary plus `{ note: { id, title, content, createdAt } }` | `destructiveHint: false`, `idempotentHint: false`, `openWorldHint: false` |
| `delete_note` | `id`, a UUID | text summary plus `{ deleted: true, id, title }` | `destructiveHint: true`, `idempotentHint: true`, `openWorldHint: false` |

All four input schemas are `z.strictObject(...)` in Zod 4, so an unexpected argument is
rejected instead of silently ignored. Each tool also has an `outputSchema`, so
`structuredContent` is checked against the same contract the model sees.

## The design choices this step teaches

- **Descriptions are prompts.** Each description says when to use the tool and when not to.
  `delete_note` says "only when the user explicitly asks to delete, remove or throw away a
  specific note", so the model does not delete as a side effect of another request.
- **Names are search keys.** claude.ai loads connector tools on demand and matches the user's
  words against tool names and the start of descriptions, so each name uses the words a user
  would say: notes, get, create, list, delete.
- **Granularity: four tools, not one.** A single `manage_notes` tool with an `action`
  parameter would share one schema and one set of annotations between a harmless list and a
  destructive delete, so the host could not ask for confirmation only when it matters.
- **Structured output plus a short text summary.** Code (and later a widget) reads
  `structuredContent`; the text summary keeps the answer readable for people.
- **Annotations tell the host about side effects.** The two read tools are `readOnlyHint`;
  `delete_note` is `destructiveHint` and `idempotentHint`, which is what lets a host offer a
  confirmation before a destructive call.
- **Errors the model can recover from.** A missing note returns `isError: true` with
  "No note has ID \"…\". Use list_notes to see the IDs of the notes you can open." Invalid
  input returns a validation error naming the field. Neither throws an opaque failure.
- **Paged results.** `list_notes` returns short summaries with a `nextCursor`, and `get_note`
  fetches one note's full text, so a long list never fills the model's context.
- **A versioned cursor.** The server wraps KV's cursor in its own `v1:` token and rejects any
  token it did not issue, so a forged or empty cursor returns a recoverable error in every
  runtime (Miniflare and production behave differently with raw KV cursors).

## Bad design vs good design

`examples/bad-note-tool.ts` holds a deliberately bad version of the add-note tool: a vague
name, a loose schema, no description and no annotations. It sits outside `src/` and outside
`tsconfig.json`, is never imported, and is never bundled into the Worker.
`TOOL-DESIGN-COMPARISON.md` explains point by point why the good version gets called
correctly more often.

## Tests

`npm.cmd test` — Vitest 5.1.2 with `@cloudflare/vitest-plugin` 1.11.1, running in the Workers
runtime (workerd) against the real handler, with an isolated Miniflare KV namespace:

```
Test Files  1 passed (1)
     Tests  39 passed (39)
```

They cover the protocol surface, all four tools end to end, the paged `list_notes` contract,
schema validation (empty title, over-long title and content, unknown arguments, non-UUID
IDs), forged and empty cursors, the missing-note error, and the annotations.
`npm.cmd run typecheck` (`wrangler types && tsc`) — exit 0.

## Live checks after deploy

| Check | Live response |
| --- | --- |
| `tools/list` | exactly `list_notes`, `get_note`, `create_note`, `delete_note`, with the schemas and annotations above; no `greet`, no `get_time` |
| `list_notes` (read-only) | `{ "notes": [], "count": 0 }` and "No notes on this page. Use create_note to add one." — the `NOTES` binding answers |
| `GET /mcp` | `405` with `{"jsonrpc":"2.0","error":{"code":-32000,"message":"Method not allowed."},"id":null}` (correct for this stateless endpoint) |

No note was written to the live namespace during the deploy checks.

## Client results

Both screenshots are real client sessions against the live server, taken on 2026-12-09
between 23:00 and 23:19 UTC.

| File | Size | Dimensions | Client | What it shows |
| --- | --- | --- | --- | --- |
| `claude.png` | 106,833 bytes (104.3 KiB) | 1019 × 910 | Claude, connector `Dabros031 MCP` | The model picks the create tool ("Created Dabros031 MCP note") and saves "Step 02 Client Verification", returning its ID `216a8ee6-…` and creation date; then it picks the delete tool ("Deleted Dabros031 MCP note") for that same ID |
| `chatgpt.png` | 65,672 bytes (64.1 KiB) | 776 × 932 | ChatGPT, connector `Dabros031 MCP – Step 02` | The model picks the open tool and names it: "I opened the saved note directly using the connected Dabros031 MCP – Step 02 `get_note` tool", returning the full title, content, ID and creation date of "Step 02 ChatGPT Verification" |

So Claude shows `create_note` and `delete_note` being chosen, and ChatGPT shows `get_note`
being chosen and reports `create_note` as a success earlier in the same conversation.

### Honest limitations of this evidence

- The prompts were mine for this test, not the five prompts I planned earlier, so this proves
  correct tool selection but is **not** a record of that five-prompt run.
- In `chatgpt.png` the visible tool call is `get_note`; its `create_note` call appears only in
  the model's own summary table, not as a tool card.
- In `claude.png` the delete tool card is collapsed, so the call is visible but its response
  body is not.
- Neither image shows the connector URL. The README does not require it, and the note IDs,
  `createdAt` values and tool titles shown match this server's output.
- `chatgpt.png` ends with "The temporary note remains saved. It has not been deleted", but a
  read-only `list_notes` during verification returned `{ "notes": [], "count": 0 }`, so both
  test notes were removed after the screenshots were taken. Production KV is empty.

## Practice questions

Answer line: all fifteen are completed after reviewing the answer key with AI assistance (the fork sync brought the updated fifteen-question set), so they are not a blind attempt.

Practice: 1 B, 2 A, 3 C, 4 D, 5 A, 6 B, 7 D, 8 A, 9 C, 10 D, 11 A, 12 C, 13 D, 14 C, 15 B

## Commands I used

```powershell
cd step-02-tool-design
npm.cmd install                 # once
npm.cmd test                    # 39 tests
npm.cmd run typecheck           # wrangler types && tsc
npm.cmd run dev -- --port 8788 --local --ip 127.0.0.1   # local Worker, local KV only
npm.cmd run deploy              # from this folder, never the repo root
```

PowerShell refuses `npm.ps1` on this machine (execution policy left unchanged), so every
command uses `npm.cmd` / `npx.cmd`.

## Notes and limitations

- **No auth yet.** The endpoint is public, and the notes are shared by everyone who has the
  URL. Per-user notes and sign-in arrive in step 4.
- **KV is eventually consistent.** A note created in one location can take up to a minute to
  appear in another, and `list_notes` returns keys in lexicographic order, not newest first.
  That is acceptable for notes and is replaced by Postgres in step 5.
- **No module-scope request data.** The only module-level values are the server name, version
  and the handler itself, all constants.
- **Wrangler 4.172.0** is pinned in this step; 4.172.1 was available but not installed,
  because changing a pin was not part of this step.

## Reflection — written by me, not by the AI

- **What I learned:** I learned how to design MCP tools, validate inputs with Zod, store notes in Cloudflare KV, and test tools with Claude and ChatGPT.
- **What was hard, and how I got past it:** Integrating the MCP SDK and handling pagination and validation were challenging. I solved these issues through debugging and automated testing.
- **What I will learn next on my own:** I will learn MCP authentication, user-specific data storage, and advanced MCP server development.
