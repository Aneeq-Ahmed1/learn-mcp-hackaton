- **Live `/mcp` URL:** https://learn-mcp-step-04.dabros031.workers.dev/mcp — current deployment verified 2026-12-20 UTC (Worker version `77be8086-e33d-49cb-aad9-d6bcd733d509`).

# Step 04 — Adding Authorization with Better Auth and D1: My Notes

- **Fork:** https://github.com/Aneeq-Ahmed1/learn-mcp-hackaton
- **Branch:** `main`
- **AI agent:** OpenCode with a free model (DeepSeek V4.1 Flash Free), the free route in
  [The Quratulain Zero-Cost AI Workflow](../docs/quratulain-zero-cost-ai-workflow.md),
  instead of Claude Code in a Claude project. It wrote the code and ran the commands; the
  learner reviews each change and approves anything that touches their Cloudflare account,
  secrets, deployment or clients.

## What is in place so far

The Step 03 notes server is now protected by OAuth and scoped per company and user. This
step has the Better Auth OAuth server (README prompt 4), the secure Client ID Metadata
Document (CIMD) transport (Gate 7d), the verified-token `/mcp` pipeline (README prompt 5)
and the per-user notes plus admin-only `list_company_members` tool (README prompt 6):

- **Better Auth on D1.** Exact pins: `better-auth@1.7.30`, `@better-auth/mcp@1.7.30`,
  `@better-auth/oauth-provider@1.7.30`, `@better-auth/cimd@1.7.30`. The Worker builds one
  auth instance per request against the `AUTH_DB` D1 database (`learn-mcp-step-04-auth`,
  `3d8264ab-611b-4359-ae9b-bbb8cbafb57b`). Plugins: `jwt({ disableSettingJwtHeader: true })`,
  `organization()`, `mcp({ loginPage: "/login", consentPage: "/consent",
  resource: "<origin>/mcp", postLogin: ... })`, then `cimd(...)`. `oauthProvider()` is not
  added separately; Dynamic Client Registration stays disabled.
- **Discovery and routing.** `/mcp` is matched first and still goes to the MCP handler.
  Everything else goes to the Worker's own pages and then `auth.handler`. The OAuth issuer
  is the default `<origin>/api/auth`; protected-resource metadata is served for `/mcp`.
- **Sign-in pages.** `src/pages.ts` serves `/login`, `/sign-up`, `/select-company` and
  `/consent`. Every page verifies the provider's signed OAuth query, posts it back
  unchanged, checks same-origin on POST, escapes HTML, sends no-store/anti-framing/CSP
  headers, and forwards only an allowlisted set of browser headers (including
  `cf-connecting-ip` for rate limiting). A first authorization creates a personal company
  (`creatorRole: "owner"`) at `/select-company`; later authorizations reuse a company the
  user belongs to.
- **Latest UI/security fixes (2026-12-20 UTC).** Sign-up responses include the
  `Referrer-Policy: strict-origin` fix. The consent page CSP extends `form-action` only
  for the validated callback origin; all non-consent pages keep `form-action 'self'`.
  These changes were tested (189 tests passing) and deployed.
- **Rate limiting and consent fixes (Gate 7c-4).** The limiter is explicitly enabled with
  shared D1 storage and uses the edge-set `cf-connecting-ip` header. Migrations:
  `migrations/0001_better-auth.sql` is the generated schema; `0002_rate-limit.sql` is an
  idempotent follow-up for a database that applied the earlier `0001` before rate limiting
  was added. `0002` was applied to the local D1 database with `--local` (Gate 8 Task 2);
  the test suite replays `0001` then `0002` in its own isolated Miniflare database. Consent
  GET and POST both re-check the session and current company membership, and the consent
  page now shows the signed-in account name and email.
- **Phase A cleanup.** Sign-in failures now always say "Email or password is incorrect."
  and sign-up failures always say "We could not create that account. Check your details
  and try again.", so unknown-email and duplicate-email responses cannot be used to
  enumerate accounts. A 429 from the auth endpoint forwards only `Retry-After` and
  `X-Retry-After` to the rendered page.
- **Secure CIMD (Gate 7d).** Clients identify themselves with an HTTPS `client_id` URL;
  the metadata profile is `mcp-2026-07-28`. The Worker never fetches that URL itself. It
  signs a small request to the Node.js resolver service, which uses
  `@better-auth/cimd/node`'s `fetchClientMetadataResource`.
- **Protected `/mcp` (README prompt 5).** `/mcp` accepts POST only (other methods get
  `405` with `Allow: POST`). `requireMcpAuth` from `@better-auth/mcp` validates the Bearer
  access token (signature from the issuer's JWKS, issuer, `exp`, required `azp`, and
  audience equal to `<origin>/mcp`). A missing token gets `401` with
  `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp"`;
  an invalid, expired or wrong-audience token gets `401` with
  `error="invalid_token"` and the same discovery pointer. A valid token whose `sub` or
  `org_id` claim is missing, or whose user no longer has a `member` row for that company,
  gets `403`; a membership lookup failure gets `500`. The access token carries
  `org_id` (set from the company chosen at consent time through
  `customAccessTokenClaims`) and no `role` claim. On every request the Worker re-reads the
  user's current role from the D1 `member` table (joined to `user`), then passes
  `{ userId, orgId, role }` to handlers in `authInfo.extra.identity`; the server factory
  validates it and fails closed if absent. No tool argument or request metadata can set
  the user, company or role.
- **Per-user notes and `list_company_members` (README prompt 6).** Every KV key is
  `org:<orgId>:user:<userId>:note:<noteId>`; `create_note`, `list_notes`, `get_note`,
  `delete_note`, `resources/list` and `resources/read` all use the verified prefix, so a
  note ID from another user or another company resolves to "not found". The new
  `list_company_members` tool takes no arguments, returns `{ members, count }` from the
  `member` table scoped to the verified `org_id`, and is allowed only when the current D1
  role contains `admin` or `owner`; a member gets a tool error starting `403 Forbidden:`
  and no data.

## Why CIMD needs the Node resolver service

Cloudflare Workers cannot make the CIMD metadata fetch with all three required
guarantees together:

1. resolve the metadata hostname exactly once,
2. reject every private, loopback, link-local or other special-use address, and
3. connect to the validated IP while still verifying TLS against the original hostname
   (SNI, Host and certificate identity).

workerd rejects `expectedServerHostname` in `startTls` (confirmed in Gate 7a with both
"The expectedServerHostname option is not currently supported in startTls." and
"NOSENTRY startTls called with unsupported expectedServerHostname option"), and a plain
`fetch` resolves DNS itself, which reopens the DNS-rebinding window. Passing the IP in the
URL instead would require a certificate naming the IP and turn off hostname verification.
So the Worker uses a signed call to a minimal Node service instead of an unpinned fetch,
resolve-then-fetch, or an insecure TLS workaround.

What the Node side guarantees (from installed source and covered by tests):

- HTTPS only, GET or HEAD only.
- A hostname is resolved once with `lookup(hostname, { all: true, verbatim: true })`;
  if any answer is not public-routable, the request is refused before connecting.
- All validated addresses are pinned through the request's custom `lookup` callback, so a
  second DNS answer cannot redirect the connection.
- `agent: false`, `Host` and TLS `servername` stay on the original hostname, and default
  certificate verification is kept (no `rejectUnauthorized: false`).
- Redirects are not followed. The resolver handler and Worker transport refuse 301, 302,
  303, 307 and 308; 304 Not Modified is allowed and returned so the CIMD plugin can
  revalidate cached metadata with `If-None-Match`.
- Bounds: 5 second plugin/transport timeout (resolver aborts upstream at 4.5 s and returns
  a transient 504), 5 KiB metadata document limit, 64 KiB resolver reply limit, 4 KiB
  signed-request limit, URL length limit and an allowlist of request/response headers.
  Cookies, authorization headers and other non-allowlisted headers cannot cross the
  resolver boundary.

The worker/resolver protocol (`cimd-resolver/protocol.ts`) signs
`timestamp.nonce.body` with HMAC-SHA256 using `CIMD_RESOLVER_SECRET` (at least 32
characters). The resolver checks the signature with constant-time HMAC verification,
accepts timestamps only within 30 seconds, and rejects replayed nonces for 120 seconds
(the nonce table is bounded and fails closed when full). Requests use only Web APIs in
the shared handler, while the thin Node listener (`cimd-resolver/server.ts`) wraps it.

## CIMD resolver runtime and Windows Task Scheduler

The resolver runs locally from `step-04-auth` with the existing Git-ignored `.dev.vars`:

```text
node --env-file=.dev.vars cimd-resolver/server.ts
```

It listens only on `127.0.0.1:8790` (`.dev.vars` has no `CIMD_RESOLVER_HOST` or
`CIMD_RESOLVER_PORT` overrides). Tailscale Funnel exposes the public HTTPS endpoint
`https://desktop-s8sal71.taila0832c.ts.net/resolve` and proxies it to `127.0.0.1:8790`;
port 8790 is not exposed directly.

Persistence uses a Windows Task Scheduler task:

- **Task:** `\LearnMCP-Step04-CIMD-Resolver`
- **Trigger:** at logon for the local Windows user
- **Principal:** that user, Interactive, Limited
- **Action:** `C:\Program Files\nodejs\node.exe --env-file=.dev.vars cimd-resolver/server.ts`
- **Working directory:** `step-04-auth` in this repository
- **Restart policy:** 3 attempts at 1-minute intervals; no execution-time limit; multiple-instance policy `IgnoreNew`
- It runs only while the learner is signed in and restarts at logon; Task Scheduler (`svchost.exe`) launches it, not an OpenCode shell.

At the last verification (2026-12-20 UTC), the task state was `Running`, the resolver PID was
`6188`, the only listener was `127.0.0.1:8790`, and `LastTaskResult` was `267009`
(running). An unsigned local `POST /resolve` returned `401 unauthorized` in about 98 ms;
an unsigned public Tailscale Funnel `POST /resolve` returned `401 unauthorized` in about
51 ms, not `502`. The resolver has no per-request logging.

Safe management commands:

- Stop: `Stop-ScheduledTask -TaskName 'LearnMCP-Step04-CIMD-Resolver'`
- Disable auto-start: `Disable-ScheduledTask -TaskName 'LearnMCP-Step04-CIMD-Resolver'`
- Remove: `Unregister-ScheduledTask -TaskName 'LearnMCP-Step04-CIMD-Resolver' -Confirm:$false`

## Tests and checks

`npm.cmd test` now runs two Vitest projects:

- **Workers runtime (5 files):** routing, schema generation/drift, plugin
  configuration, pages and OAuth continuation (including `org_id` in the access token and
  no `role` claim), CIMD resolver protocol/transport in-process, CIMD registration,
  malformed metadata, SSRF URL rejection at the Worker boundary, redirect statuses
  including 301/302/303/307/308 and 304, size/time limits, and the Step 03 notes surface
  updated to modern authenticated MCP. `test/mcp.spec.ts` (86 tests) now also covers:
  valid tokens, missing tokens with RFC 9728 discovery, non-JWT and tampered tokens,
  expired and wrong-audience tokens, missing `sub`/`org_id`, removed membership, live role
  changes, an ignored forged `role` claim, `405` on non-POST `/mcp`, cross-user and
  cross-organization note isolation (tools and resources, including the same user holding
  tokens for two companies), identity not accepted from arguments or `_meta`, and the
  owner/admin/member/outsider behavior of `list_company_members`.
- **Node (1 file, 16 tests):** real local TLS/HTTP servers with test-only certificate
  fixtures plus DNS/`node:https` routing to loopback, proving:
  - private/loopback/link-local/reserved IPs and mixed DNS answers are refused with no
    connection attempt;
  - DNS is queried once, the validated address is pinned, and later DNS answers cannot
    change the target;
  - a matching certificate for `metadata.test` succeeds with Host/SNI `metadata.test`;
    a certificate for another hostname fails real TLS hostname verification;
  - redirects 301/302/303/307/308 are refused without following; 304 is returned with
    validators;
  - resolver authentication, replay/timestamp checks, request/response size limits,
    timeout, and no redirect following work end to end.

Latest verified test run:

```text
npm.cmd test
  Total: 189 passed (Workers runtime + Node projects)
```

Other checks verified earlier (2026-12-17 UTC):

```text
npm.cmd run typecheck
  cf workers types + tsc: exit 0
npx auth@1.7.30 generate --config scripts/generate-auth-schema.ts --output <temp> --yes
  generated schema hash identical to migrations/0001_better-auth.sql (verified earlier in Gate 7b/7d)
node server.ts (from cimd-resolver/, with test env on 127.0.0.1:8799)
  started; unauthenticated POST /resolve returned HTTP 401 (verified earlier in Gate 7d)
```

Tests supply their own isolated test values and run against an isolated Miniflare
database.

## Security review of the implemented auth/CIMD surface

- Secrets come only from Worker secrets / git-ignored `.dev.vars`; `.dev.vars.example`
  holds placeholders. Config errors name the variable to fix and never echo
  `BETTER_AUTH_SECRET` or `CIMD_RESOLVER_SECRET`. (`CIMD_RESOLVER_URL` errors also avoid
  echoing the raw URL, in case a misconfigured URL carries a token.)
- DCR is off; CIMD is the only client registration path and requires a valid metadata
  document (HTTPS client_id, same-origin redirect URIs, no forbidden fields, JSON content
  type, valid `client_name` in the 2026-07-28 profile).
- The Worker transport refuses non-HTTPS metadata URLs, credentials/fragments, wrong
  methods, oversized requests/replies and unsafe headers, and uses `redirect: "error"`
  for its resolver call.
- The resolver route is unauthenticated only in the sense that it requires the HMAC
  signature, fresh timestamp and unused nonce; unsigned, forged, stale and replayed
  calls are rejected before any DNS or network work.
- Consent is bound to the authenticated user and a company they still belong to, on both
  GET and POST; the posted company ID on `/select-company` is checked against the user's
  organizations.
- `/mcp` validates every access token on every request against the issuer's JWKS, issuer,
  expiry and the exact `<origin>/mcp` audience; missing, invalid, expired and
  wrong-audience tokens get the correct `401` challenge with the protected-resource
  metadata pointer. Only POST is accepted.
- The user and company come only from verified token claims (`sub`, `org_id`); the role
  comes only from the D1 `member` table, read on every request, so a removed member loses
  access immediately and a forged `role` claim is ignored. Client-supplied arguments and
  `_meta` cannot override identity. The membership lookup is a parameterized query scoped
  to user and organization.
- Every note read, list, write, delete and resource access uses the verified
  `org:<orgId>:user:<userId>:note:` prefix; there is no code path that accepts an
  `orgId` or `userId` from a tool call.
- `list_company_members` is checked server-side against the current membership role on
  every call (a hidden tool is never access control), takes no arguments, and its query is
  scoped to the verified `org_id`.
- Auth environment errors returned by `/mcp` name the misconfigured variable but never
  echo secret values or raw URLs (`assertBaseURL` now sanitizes its message); membership
  database failures return a generic `500` without internals.

## Current deployment results (verified 2026-12-20 UTC)

**Prompt 7 (deploy and sign in from each client) status: Partially complete.** The
Worker deployment is complete and ChatGPT is verified, but Claude.ai is not yet fully
verified because of the unresolved CIMD fetch timeout and `get_note` response issue
documented below.

- **Worker:** `learn-mcp-step-04`
- **Live `/mcp` URL:** https://learn-mcp-step-04.dabros031.workers.dev/mcp
- **Current Worker version:** `77be8086-e33d-49cb-aad9-d6bcd733d509`
- **Deployment ID:** `1693d262-500d-42d7-800d-716cc8360770`
- **Traffic:** 100%
- **Latest deployed fixes:** sign-up `Referrer-Policy: strict-origin` fix and the consent-page CSP fix (non-consent pages stay on `form-action 'self'`; only the consent page allows the validated callback origin).
- **Production variables configured:**
  - `BETTER_AUTH_URL` = `https://learn-mcp-step-04.dabros031.workers.dev` (plain text binding)
  - `CIMD_RESOLVER_URL` = `https://desktop-s8sal71.taila0832c.ts.net/resolve` (plain text binding)
  - `BETTER_AUTH_SECRET` = set as a Worker secret (value never logged)
  - `CIMD_RESOLVER_SECRET` = set as a Worker secret (value never logged)
- **All four variables verified:** `cf workers secrets list` shows both secrets; deploy output shows both URL bindings. Secret values were never printed, displayed, or logged.
- **Resolver:** Tailscale Funnel enables `https://desktop-s8sal71.taila0832c.ts.net` proxying `127.0.0.1:8790`; the resolver remains bound to loopback only. See the resolver persistence section above.

**Endpoint checks recorded on the 2026-12-17 deployment:**
- `GET /.well-known/oauth-protected-resource/mcp` → HTTP 200, resource `https://learn-mcp-step-04.dabros031.workers.dev/mcp`
- `POST /mcp` without token → HTTP 401 with `WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-04.dabros031.workers.dev/.well-known/oauth-protected-resource/mcp"`

### Client connection and note verification status

- **ChatGPT:** **Verified.** Once the CIMD resolver was restored, ChatGPT completed OAuth as a custom MCP server. D1 contains one `oauthClient` row for `ChatGPT` (`clientDiscoveryId=cimd`, updated `2026-12-20T09:26:32Z`) and no Claude client row. ChatGPT successfully retrieves the complete same note.
- **Claude.ai:** **Not fully verified / unresolved.**
  - OAuth attempts returned `invalid_client: Metadata document fetch timed out after 5000ms`. D1 has no Claude client row. The Worker's Better Auth CIMD plugin enforces the 5000 ms deadline on the Worker-to-resolver call; the resolver aborts its upstream fetch at 4500 ms and returns a transient 504. The likely slow leg is the resolver fetching Claude's metadata document, racing the resolver's 4500 ms timeout plus Tailscale Funnel latency. No fix has been applied yet, and the 4500 ms / 5000 ms timeout values are unchanged. A resolver-down dummy-client probe returns `invalid_client: Failed to fetch metadata document (network error or redirect blocked)` in about 1.1 s, which is distinct from the Claude timeout message.
  - **Unresolved `get_note` response issue:** Claude returns the note title and creation date but omits the content, while ChatGPT successfully retrieves the complete same note.
- **Logging limitation:** Worker observability/logging is disabled (`observability.enabled=false`, `logs.enabled=false`, `logpush=false`, no tail consumers) and the resolver has no per-request logging, so no retained Worker request logs are available for the Claude timeout investigation.
- **Screenshots:** `claude.png` and `chatgpt.png` exist separately but are **not yet inside the repository** (`step-04-auth/`). They still need to be added and committed before tagging.
- **Project defence:** **Pending** — no defence recording URL is available yet; add it to this `NOTES.md` before submission.

## Completed manual setup

- **`.dev.vars`:** Created locally and Git-ignored; it holds two independent generated secrets that were never displayed or committed. `.dev.vars.example` contains placeholders only.
- **Local D1 migration `0002`:** Applied with `--local` in Gate 8 Task 2.
- **Step 04 KV namespace:** `learn-mcp-step-04-notes` (`0c350224653d49278d94317ce80f0a99`) bound as `NOTES` in `cloudflare.config.ts` (Gate 8 Task 1).
- **CIMD resolver:** Persistent Windows Task Scheduler setup and public Tailscale Funnel endpoint are documented above.
- **Deploy:** Current Worker deployment is documented above.

## Submission status and pending items

Prompt 8's auth/CIMD security review is recorded above. Optional Prompt 9 (SSO) is not
started.

Step 04's official submission requirements are in
[`SUBMITTING.md`](../SUBMITTING.md) and the step README's checklist. The following items
remain before creating and pushing the `step-04-done` tag and submitting the fork through
the [submission form](https://forms.gle/u1m8F7UjDJxk3J9M6):

- [ ] Resolve the Claude.ai CIMD metadata fetch timeout and verify Claude.ai end to end.
- [ ] Resolve the Claude.ai `get_note` response issue: Claude returns the title and creation date but omits the content, while ChatGPT successfully retrieves the complete same note.
- [ ] Add the screenshots to the repository as `step-04-auth/claude.png` and `step-04-auth/chatgpt.png`; they currently exist separately and are not in the repository. Crop out anything private before committing.
- [ ] Record the Step 04 project defence (up to five minutes: it works in Claude/ChatGPT, one tool end to end, one tenant-isolation decision — how the company is chosen and how it scopes the note keys — and one change made) and add its link to this `NOTES.md`. **Status: pending — no defence recording URL yet.**
- [ ] Commit and push all `step-04-auth/` changes, including this `NOTES.md` and the screenshots.
- [ ] Confirm the fork is synced with the bootcamp repo.
- [ ] Tag the final Step 04 commit `step-04-done` and push the tag.
- [ ] Submit through the [submission form](https://forms.gle/u1m8F7UjDJxk3J9M6) once everything is pushed.

## Reflection

1. I learned how to implement OAuth 2.1 authentication and Client-Initiated Backchannel Metadata (CIMD) for secure MCP client connections.
2. I gained practical experience integrating Better Auth, Cloudflare Workers, D1, KV, and company-based authorization.
3. I learned how to debug real-world authentication and client compatibility issues through testing, deployment, and cross-client verification.
