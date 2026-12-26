- **Live `/mcp` URL:** https://learn-mcp-step-06.dabros031.workers.dev/mcp

# Step 06 notes: Production Data Tools on Neon: Hyperdrive, Writes and Row-Level Security

- **Fork:** https://github.com/Aneeq-Ahmed1/learn-mcp-hackaton
- **Branch:** main
- **AI agent:** OpenCode with a free model, the free route in [The Quratulain Zero-Cost AI Workflow](../docs/quratulain-zero-cost-ai-workflow.md). It wrote the code and ran the commands; I reviewed each change and approved anything touching my Cloudflare or Neon accounts, secrets, deployment or clients.

Route: On my own

Hours: in class 0 · at home 6 · total 6   (estimates, on my own; "in class" means build sessions)

Defence video: not required for Step 06 (defence milestones are steps 4, 8, 10, 15, 18 and 21)

## What I built and how to run it

Step 06 makes Step 5's sales server production-ready. It adds:

- `list_orders` — page through orders with cursor pagination, filters by date range, customer and product, newest first.
- `get_sales_summary` — totals by month, product or customer, small enough for the model's context.
- `create_order` — strict Zod 4 validation, transactional header + line inserts, copies `products.current_price` into `order_items.unit_price`, rolls back if any line fails.
- Hyperdrive pooled connections to Neon (query caching off), so one Worker can serve many short requests without exhausting connections.
- A least-privilege `stockroom_connector` role (`NOBYPASSRLS`, only SELECT/INSERT/UPDATE/DELETE on six business tables, no TRUNCATE).
- Forced row-level security on every business table with one `USING`/`WITH CHECK` policy keyed on `app.tenant_id`, set per transaction by `forTenant(ctx, fn)` from the verified token.
- A static query check (`test/tenant-query-check.ts`) that every business SQL statement must pass, plus a six-table data matrix and planted-bug tests (`test/tenant-isolation.spec.ts`, `test/tenant-matrix.ts`).

Run locally:
1. Copy `.dev.vars.example` to `.dev.vars` and fill in `DATABASE_URL` (owner role's Neon dev-branch connection string), `BETTER_AUTH_SECRET`, `CIMD_RESOLVER_SECRET`.
2. Copy `.env.example` to `.env` and fill in `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` (connector role's connection string, with password).
3. `npm install`
4. `npm run migrate` (applies migrations 0001–0005 to the dev branch)
5. `npm run seed -- --org-id <your-company-org-id>` (copies demo data into your company)
6. `npm run dev` — reaches the database through Hyperdrive's local connection string.

Tests run for this deployment (non-destructive):
- `npm run typecheck` — passed.
- Workers runtime suites (`auth-routes.spec.ts`, `auth-schema.spec.ts`, `cimd.spec.ts`, `oauth-continuation.spec.ts`, `tenant-query-scope.spec.ts`) — 90 tests passed.
- Node CIMD suite (`cimd-resolver/test/node.spec.ts`) — 16 tests passed.
- The real-database suites (`database.spec.ts`, `mcp.spec.ts`, `tenant-isolation.spec.ts`, `migrate.node.spec.ts`) were not rerun during this production deployment pass.

## Deployment and live verification

Completed in my own Cloudflare and Neon accounts:

- **Worker:** `learn-mcp-step-06` deployed with `npm run deploy` at `https://learn-mcp-step-06.dabros031.workers.dev`; live MCP endpoint `/mcp` (verified deployment version `b62b013d-c69e-45c3-b9d9-207579c8ad11`).
- **D1 auth database:** `learn-mcp-step-06-auth` (`f3ae482f-bd4b-450b-a7b1-4208dda582e5`) with auth migrations 0001–0002 applied.
- **Neon production branch:** `step-06` with business migrations 0001–0005 applied. Demo data verified: 5 customers, 3 categories, 10 products, 49 orders, 57 order items and 49 `staging.flat_sales` rows under `demo-company`. Forced RLS and policies are present on all six business tables.
- **Hyperdrive:** `learn-mcp-step-06-hyperdrive` (`61b9ee8a774541c8b5a7974529341f57`), origin user `stockroom_connector`, query caching disabled. The Worker reaches Postgres only through `env.HYPERDRIVE.connectionString`; no owner `DATABASE_URL` is in the deployed Worker.
- **Worker secrets:** only `BETTER_AUTH_SECRET` and `CIMD_RESOLVER_SECRET` (set with `cf workers secrets update`; values never printed or committed).
- **CIMD resolver:** `CIMD_RESOLVER_URL` points to the public resolver at `https://desktop-s8sal71.taila0832c.ts.net/resolve`. Unsigned requests return 401, signed requests return 200, and the live Worker reached the resolver during an authorize call.
- **Live HTTP and MCP checks passed:** protected-resource metadata returned 200 for `https://learn-mcp-step-06.dabros031.workers.dev/mcp`; unauthenticated `POST /mcp` returned 401 with the `WWW-Authenticate` metadata challenge; `GET /mcp` returned 405 with `Allow: POST`; a full OAuth + PKCE flow issued a token scoped to `/mcp`; `tools/list` returned 7 tools; `describe_schema` returned 6 tables; `list_orders` succeeded through Hyperdrive.
- **Cleanup:** temporary verification auth rows were removed from production D1; the seeded `oauthResource` row remains (1 row) and other auth tables are empty.

## Client verification (Claude and ChatGPT)

Verified interactively in both Claude and ChatGPT against the live `/mcp` endpoint:

- Both clients successfully retrieved 40 orders across two pages; newest-first sorting and cursor pagination passed.
- Both clients successfully retrieved matching sales summaries: revenue 7,000.82; orders 49; units sold 141; average order value 142.87; average units per order 2.88. Product, category and monthly totals reconcile.
- Read-only verification made no database changes.
- Production `step-06` was seeded only for the OAuth-connected company with the demo dataset: 5 customers, 3 categories, 10 products, 49 orders, 57 order items and 49 `staging.flat_sales` rows. The seeded rows were verified read-only through the production `stockroom_connector` role with RLS.
- The CIMD resolver and Tailscale Funnel recovery were verified: local `http://127.0.0.1:8790/resolve` responds; the public Funnel URL `https://desktop-s8sal71.taila0832c.ts.net/resolve` is externally reachable with valid TLS; signed metadata fetches for both Claude and ChatGPT returned valid JSON metadata documents without redirects.
- Screenshots saved in this folder: `claude.png`, `claude-sales.png`, `chatgpt.png` and `chatgpt-sales.png`.

## My decisions

- I used Hyperdrive (not a direct Neon connection string) because the Worker is short-lived and concurrent; pooling prevents Neon running out of connections under load.
- I kept `DATABASE_URL` out of `cloudflare.config.ts` and out of the deployed Worker entirely: the Worker reaches Postgres only through `env.HYPERDRIVE.connectionString` as `stockroom_connector`. The owner connection string lives only in git-ignored `.dev.vars` for migrations, seeding and tests.
- I made RLS `FORCED` on every table with one policy for `TO PUBLIC` using `USING` and `WITH CHECK` against `current_setting('app.tenant_id', true)`, so the policy applies to the owner too and a missing setting fails closed (no rows visible).
- I set `app.tenant_id` per transaction (`set_config(..., true)`) inside `forTenant`, never at session level, so a pooled connection never carries one request's company into the next.
- I made every "not found" error identical whether the ID is missing or belongs to another company, so existence isn't leaked.
- I blocked `TRUNCATE` with `BEFORE TRUNCATE` triggers on all six tables, since RLS doesn't govern `TRUNCATE`.
- I turned Hyperdrive query caching off, because a cache keyed on query text (not the transaction's company) could hand one company's cached result to another.

## Planted bugs and which check catches them

Bug 1 — a policy whose `WITH CHECK` is true (`ALTER POLICY tenant_isolation ON staging.flat_sales WITH CHECK (true)`, tested inside a rolled-back transaction):
- Caught by the **data matrix** (`matrixTableViolations` in `test/tenant-isolation.spec.ts`): the actor's cross-company INSERT succeeds and reports `staging.flat_sales: cross-company INSERT succeeded (WITH CHECK accepted org_id matrix-victim-company)`.

Bug 2 — a table/tool query that runs outside `forTenant` (no `app.tenant_id` set, tested with `withNoTenantTransaction`):
- Caught by the **data matrix**: every business table reports `own rows are not visible (0 rows; ...)` and all five DB-backed tools report zero rows; `describe_schema` is unaffected (metadata only). RLS fails closed when no company is set.

Bug 3 — a tool query with no `org_id` in its `WHERE` clause (planted `list_orders` replacement query, `PLANTED_LIST_ORDERS_SQL`):
- **Not caught by the data matrix**: run inside `forTenant`, RLS hides the victim's rows anyway, so the route reports no violations even though 50 victim rows exist. The matrix returns `[]`.
- Caught by the **static query check** (`test/tenant-query-scope.spec.ts`, `findTenantScopeViolations`): it reads the SQL text and reports `planted.list_orders: business query is missing an org_id = $1 predicate in WHERE`.

## Practice

Practice: 1 B, 2 C, 3 A, 4 D, 5 B, 6 A, 7 D, 8 C, 9 C, 10 B, 11 A, 12 D, 13 D, 14 B, 15 C

## Reflection

- What I learned: how Hyperdrive pools connections for short-lived Workers, why query caching stays off when row-level security depends on a transaction-local tenant setting, and how forced RLS, a least-privilege connector role and a static query check catch different failure modes.
- What was hard and how I got past it: keeping the production and development Neon branches separate while rotating the connector password and wiring Hyperdrive without exposing the owner connection string; diagnosing a live OAuth/CIMD check when the resolver returned HTML metadata; and restoring the seeded D1 `oauthResource` row after cleanup caused `invalid_target` on client creation.
- What I will learn next on my own: continue into Step 07's multi-tenant database isolation and mid-run access revocation checks.
