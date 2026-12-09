# Step 01 — Hello World: My Notes

- **Live `/mcp` URL:** https://learn-mcp-step-01.dabros031.workers.dev/mcp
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
| Worker name | `learn-mcp-step-01` |
| Cloudflare account | `Dabros031@gmail.com's Account` (`e5a0d4953ff93761549d8ebb5ed339f1`) |
| workers.dev subdomain | `dabros031` |
| MCP endpoint | `https://learn-mcp-step-01.dabros031.workers.dev/mcp` |
| Version ID | `3805a633-e6eb-4045-ae1b-2ad5203b5e52` (100% of traffic) |
| Deployed | 2026-12-09 17:59:56 UTC, from `step-01-hello-world/` with `npm run deploy` |
| Upload | 1234.28 KiB, gzip 213.26 KiB; Worker startup 60 ms |
| `compatibility_date` | `2026-12-08` (the UTC day the step was created) |
| Bindings, secrets | none needed in this step; no `.dev.vars` used or committed |

## How the server is built

`src/index.ts` follows the stateless handler pattern from the Cloudflare docs, not the
deprecated `McpAgent` class:

- **One handler at module level:** `const handler = createMcpHandler(createServer, { route: "/mcp" })`.
  It is built once because it holds no request data.
- **One `McpServer` per request:** `createServer()` returns `new McpServer(...)` and registers
  the tools on it. Every request gets its own instance, so one caller's data cannot reach
  another. Nothing about a request is kept at module scope.
- **Default export:** an object with `fetch(request, env, ctx)` that calls the handler, typed
  with `satisfies ExportedHandler<Env>`. The handler itself is not the default export,
  because Wrangler would treat it as a `WorkerEntrypoint` class.
- **Transport:** Streamable HTTP at `/mcp`, served by the stateless handler. `GET /mcp`
  answers 405, which is correct for this endpoint.

## Tool contracts

| Tool | Input | Output | Annotations |
| --- | --- | --- | --- |
| `greet` | `name`: string, trimmed, 1–80 characters, required | text `Hello, <name>!` plus `structuredContent { greeting, name }` | `readOnlyHint: true`, `openWorldHint: false` |
| `get_time` | `timezone`: optional IANA name, 1–64 characters, default `Asia/Karachi` | text `<local> (<timezone>)` plus `structuredContent { timezone, iso, local }` | `readOnlyHint: true`, `openWorldHint: false` |

Both use Zod 4 `z.object(...)` schemas for input **and** output. An unknown timezone (for
example `Mars/Olympus`) is caught from `Intl.DateTimeFormat` and returned as
`{ isError: true, content: [text explaining the IANA format] }` — a recoverable tool error,
not a crash.

## Tests (run once, on 2026-12-09)

`npm.cmd test` — Vitest 5.1.2 with `@cloudflare/vitest-plugin` 1.11.1, running in the
Workers runtime (workerd), against the real handler:

```
Test Files  1 passed (1)
     Tests  6 passed (6)
EXITCODE=0
```

The six tests:

1. `tools/list` returns exactly `greet` and `get_time`.
2. **20 concurrent `greet` calls** (`User-01`…`User-20`) each get their own exact greeting and
   `structuredContent`; 20 unique names, none mixed or dropped.
3. `greet` returns a text summary and matching structured content.
4. `get_time` defaults to `Asia/Karachi`, with `local` re-checked against `Intl` for the
   returned `iso`.
5. `get_time` honours `Europe/London`, re-checked the same way.
6. `get_time` turns `Mars/Olympus` into a recoverable `isError`.

`npm.cmd run typecheck` (`wrangler types && tsc`) — exit 0.
`wrangler deploy --dry-run` before deploying — exit 0, "No bindings found".

## Live verification (after deploy)

| Request to `/mcp` | Live response |
| --- | --- |
| `tools/list` | exactly `greet` and `get_time`, same schemas and annotations |
| `greet { "name": "Aneeq" }` | `Hello, Aneeq!` + `{ "greeting": "Hello, Aneeq!", "name": "Aneeq" }` |
| `get_time {}` | `9 Dec 2026, 23:00:09 (Asia/Karachi)`, `iso 2026-12-09T18:00:09.918Z` (+5h, correct) |
| `get_time { "timezone": "Europe/London" }` | `9 Dec 2026, 18:00:10 (Europe/London)`, `iso 2026-12-09T18:00:10.084Z` (GMT, correct) |
| `get_time { "timezone": "Mars/Olympus" }` | `isError: true` with the IANA hint |

## Client results

Both screenshots are in this folder and were taken after the deploy (2026-12-09, about
18:23–18:24 UTC).

- **`claude.png` — claude.ai / Claude Desktop.** Connected as the connector `Dabros031 MCP`.
  Asking it to call `greet` with `Aneeq` returned exactly `Hello, Aneeq!`, and `get_time`
  with the default timezone returned `9 Dec 2026, 23:12:01 (Asia/Karachi)`. Claude shows the
  "Greet a person" and "Current local time" tool titles, which are this server's titles.
- **`chatgpt.png` — ChatGPT (custom MCP server).** Connected as `Learn MCP Step 01`. The
  `greet` call returned `{ "greeting": "Hello, Aneeq!", "name": "Aneeq" }`, and `get_time`
  with `Asia/Karachi` returned `{ "timezone": "Asia/Karachi",
  "iso": "2026-12-09T18:21:52.150Z", "local": "9 Dec 2026, 23:21:52" }` — the +5h offset is
  consistent.

**One honest limitation:** neither screenshot shows the connector's URL field, so the
pictures prove the behaviour and the tool titles, not the URL itself. The values match the
deployed server exactly (only this server returns `{ timezone, iso, local }` with those
titles), and the deployed URL above is the one I registered in both clients.

## Commands I used

```powershell
cd step-01-hello-world
npm.cmd install                 # once
npm.cmd run dev -- --port 8787 --ip 127.0.0.1   # local server + Inspector on 6274
npm.cmd test                    # 6 tests
npm.cmd run typecheck           # wrangler types && tsc
npm.cmd run deploy              # from this folder, never the repo root
```

PowerShell refuses `npm.ps1` on this machine (execution policy left unchanged), so every
command uses `npm.cmd` / `npx.cmd`.

## Notes and limitations

- **No auth yet.** The endpoint is public on the internet and anyone with the URL can call
  both tools. Both are read-only (a greeting and the time) and no client data is stored, so
  this is acceptable for step 01; authentication arrives in step 4.
- **No module-scope request data.** The only module-level values are the server name/version
  and the default timezone, both constants.
- **Wrangler 4.172.0** is pinned in this step; 4.172.1 was available but not installed,
  because changing a pin was not part of this step.

## Reflection — written by me, not by the AI

> To be completed in my own words before tagging `step-01-done`.

- **What I learned:*I learned how to build an MCP server with two tools, expose it through Streamable HTTP, deploy it on Cloudflare Workers, and connect it to Claude and ChatGPT.* 
- **What was hard, and how I got past it:*Setting up the environment and resolving configuration and deployment issues was challenging. I overcame these issues by troubleshooting step by step and verifying the server with automated tests and MCP clients.*
- **What I will learn next on my own:*I will learn how MCP authentication works and explore more advanced MCP features while moving towards the next bootcamp steps.*
