- **Live `/mcp` URL:** https://learn-mcp-step-05.dabros031.workers.dev/mcp — deployed 2026-12-22 UTC (Worker version `9c7c4095-0005-4e1d-8ced-52a17f7fb971`).

# Step 05 — Relational Databases and Normal Forms with Neon: My Notes

- **Fork:** https://github.com/Aneeq-Ahmed1/learn-mcp-hackaton
- **Branch:** `main`
- **AI agent:** OpenCode with a free model (DeepSeek V4.1 Flash Free), the free route in
  [The Quratulain Zero-Cost AI Workflow](../docs/quratulain-zero-cost-ai-workflow.md),
  instead of Claude Code in a Claude project. It wrote the code and ran the commands; the
  learner reviews each change and approves anything that touches their Cloudflare or Neon
  accounts, secrets, deployment or clients.

## What is in place

Step 05 adds Neon Postgres as the business database while keeping D1 and Better Auth for
sign-in only. The KV notes tools, notes resources, notes prompt and the `NOTES` binding
from Step 04 are removed; `list_company_members` from Step 04 stays.

- **Neon branches:** the project has `step-05` (the clean base for this step), `dev`
  (used for the anomaly demonstration and seed check), `test` (used by the real database
  tests), and `deploy` (a fresh branch for the Prompt 7 deployment). Migrations `0001`
  through `0004` have been applied to `dev`, `test`, and `deploy`.
- **Auth stays in D1.** The Step 04 OAuth, Better Auth, D1 membership checks and CIMD
  wiring are unchanged. The new `learn-mcp-step-05-auth` D1 database has both auth
  migrations applied with `cf d1 migrations apply` (local and remote).
- **Business database in Neon.** `pg` 8.23.1 (with `@types/pg` 8.23.1) connects through
  `DATABASE_URL`, which is a Worker secret in production and a local, git-ignored value in
  `.dev.vars`. `src/db.ts` validates the URL without echoing it, attaches an error
  listener to every `Client`, and turns driver failures into safe, recoverable tool errors.
- **Migrations and seed.** `npm run migrate` runs the numbered SQL files in
  `db/migrations/` in order and records each applied file in `public.schema_migrations`;
  each file runs in its own transaction. Re-running skips applied files. `npm run seed --
  --org-id <companyId>` copies the demo-company sample data into a signed-in user's
  company, replacing any earlier copy for that company so it is idempotent.
- **Read-only tools.** All three tools take no SQL from the model, are scoped to the
  verified `identity.orgId` from the access token, set `readOnlyHint: true` and
  `openWorldHint: false`:
  - `describe_schema` returns PostgreSQL metadata for all six sales tables: every column
    with its data type, nullability and default value, plus primary keys, unique
    constraints, foreign keys and a many-to-one relationships summary. The text response
    includes the full schema and explains why `order_items.unit_price` is kept as the
    historical sale price. It returns no sample rows and never accepts SQL.
  - `answer_business_question` accepts one of ten fixed questions (`monthly_revenue`,
    `top_products`, `best_customers`, `sales_by_category`, `average_order_value`,
    `orders_per_customer`, `revenue_by_city`, `product_units_sold`,
    `customer_last_order`, `monthly_order_counts`), each backed by reviewed,
    parameterized SQL using `$1 = org_id`.
  - `compare_designs` runs the same question against `staging.flat_sales` and the
    normalized tables and reports the differences plus anomalies such as a customer
    appearing with two cities in the flat table.

## Normalization walkthrough

### Starting point: the messy spreadsheet (`0001_flat_sales.sql`)

`staging.flat_sales` holds one row per order line for a year of sales:

| Column | Type | Constraint |
| --- | --- | --- |
| `org_id` | `text` | `NOT NULL` |
| `order_id` | `text` | `NOT NULL` |
| `order_date` | `date` | `NOT NULL` |
| `customer_name` | `text` | `NOT NULL` |
| `customer_email` | `text` | `NOT NULL` |
| `customer_city` | `text` | `NOT NULL` |
| `product_name` | `text` | `NOT NULL` |
| `category_name` | `text` | `NOT NULL` |
| `product_price` | `numeric(12, 2)` | `NOT NULL`, `CHECK (product_price >= 0)` |
| `quantity` | `integer` | `NOT NULL`, `CHECK (quantity > 0)` |

The table has 49 rows for `demo-company`. Customer facts repeat on every order line (five
customers appear across 49 rows) and product facts repeat on every line (ten products,
with `Notebook Pack` and others appearing many times). Eight rows have a multi-product
cell such as `'Wireless Mouse, USB-C Hub'`. Ayesha Khan's earlier orders give `Karachi`
and her later orders give `Lahore`, so the same customer appears with two cities.

### First normal form (1NF)

**Rule:** every cell holds one value, and there are no repeating groups.

**Columns that break it:** `product_name` packs two product names into one comma-separated
cell in eight rows. The accompanying `product_price` is also a combined price for the two
products (for example `64.49` for `Wireless Mouse, USB-C Hub`), so it is not the price of
either single product either.

**Migration `0002_first_normal_form.sql`:** creates `staging.flat_sales_1nf` with composite
primary key `(org_id, order_id, product_name)` and splits each multi-product cell into one
row per product. A product catalog CTE supplies each split product's category and real
price. The 49 flat rows become 57 order-item rows. Customer and product facts are still
repeated across rows — that is what 2NF and 3NF fix next.

### Second normal form (2NF)

**Rule:** in a table with a composite key, every non-key column depends on the whole key,
not only part of it.

**Columns that break it:** in `staging.flat_sales_1nf` the key is
`(org_id, order_id, product_name)`:

- `order_date`, `customer_name`, `customer_email` and `customer_city` depend only on
  `order_id` (and `org_id`), not on `product_name`.
- `category_name` and `product_price` depend only on `product_name` (and `org_id`), not on
  `order_id`.
- `quantity` depends on the whole key `(order_id, product_name)`.

**Migration `0003_second_normal_form.sql`:** creates three tables whose non-key columns
depend on their whole key:

- `staging.orders_2nf`, primary key `(org_id, order_id)`: `order_date`, `customer_name`,
  `customer_email`, `customer_city`.
- `staging.products_2nf`, primary key `(org_id, product_name)`: `category_name`,
  `current_price`.
- `staging.order_items_2nf`, primary key `(org_id, order_id, product_name)`: `quantity`,
  with foreign keys `(org_id, order_id)` to `orders_2nf` and `(org_id, product_name)` to
  `products_2nf`.

This removes the partial dependencies, but customer facts still repeat on every order and
category names still repeat on every product.

### Third normal form (3NF)

**Rule:** no non-key column depends on another non-key column. Each fact is stored once,
in the table it describes.

**Columns that break it:**

- In `staging.orders_2nf`, `customer_name`, `customer_email` and `customer_city` describe
  the customer, not the order; they depend on the customer (through `customer_email`), a
  non-key column. The sample data shows the cost: Ayesha Khan has both `Karachi` and
  `Lahore` in the repeated rows. The migration picks one canonical city per customer from
  their most recent order, so Ayesha's single customer row has `Lahore`.
- In `staging.products_2nf`, `category_name` describes the category, not the individual
  product; a renamed category would otherwise have to be changed on every product row.

**Migration `0004_third_normal_form.sql`:** creates the final five tables in `public`, moves
the data in with deterministic IDs (`C-001`…`C-005`, `CAT-01`…`CAT-03`, `P-001`…`P-010`),
and drops the intermediate 1NF and 2NF tables. `staging.flat_sales` stays in the staging
schema so `compare_designs` can still query it.

### The copy we keep on purpose

`public.order_items.unit_price` is a deliberate break from 3NF. It records the price the
customer actually paid at the time of sale. If it were read from `products.current_price`
instead, a later catalog price change would rewrite old invoices. The test suite checks
this directly: raising every `products.current_price` by 10 does not change the total
revenue calculated from `order_items.quantity * order_items.unit_price`.

### Final 3NF schema

Every table has `org_id text NOT NULL` and starts its primary key with `org_id`. Every
foreign key includes `org_id`, so a row can never point at another company's row.

- **`public.customers`**: `org_id`, `customer_id`, `name`, `email`, `city`.
  - Primary key `(org_id, customer_id)`.
  - Unique `(org_id, email)`.
  - `NOT NULL` on every column; `CHECK` that `name` and `city` are not blank and `email`
    matches a simple email pattern.
- **`public.categories`**: `org_id`, `category_id`, `name`.
  - Primary key `(org_id, category_id)`.
  - Unique `(org_id, name)`.
  - `NOT NULL` and non-blank `name` check.
- **`public.products`**: `org_id`, `product_id`, `category_id`, `name`, `current_price`.
  - Primary key `(org_id, product_id)`.
  - Unique `(org_id, name)`.
  - Foreign key `(org_id, category_id)` → `categories (org_id, category_id)`.
  - `NOT NULL` everywhere; `CHECK` that `name` is not blank and `current_price >= 0`.
- **`public.orders`**: `org_id`, `order_id`, `customer_id`, `order_date`.
  - Primary key `(org_id, order_id)`.
  - Foreign key `(org_id, customer_id)` → `customers (org_id, customer_id)`.
  - `NOT NULL` everywhere.
- **`public.order_items`**: `org_id`, `order_id`, `product_id`, `quantity`, `unit_price`.
  - Primary key `(org_id, order_id, product_id)`.
  - Foreign key `(org_id, order_id)` → `orders (org_id, order_id)`.
  - Foreign key `(org_id, product_id)` → `products (org_id, product_id)`.
  - `NOT NULL` everywhere; `CHECK (quantity > 0)` and `CHECK (unit_price >= 0)`.

Sample data counts for `demo-company`: 5 customers, 3 categories, 10 products, 49 orders,
57 order items, and 49 rows in `staging.flat_sales`.

### Mermaid ER diagram

```mermaid
erDiagram
  customers ||--o{ orders : "places"
  categories ||--o{ products : "groups"
  orders ||--|{ order_items : "contains"
  products ||--o{ order_items : "sold as"

  customers {
    text org_id PK
    text customer_id PK
    text name
    text email UK
    text city
  }
  categories {
    text org_id PK
    text category_id PK
    text name UK
  }
  products {
    text org_id PK
    text product_id PK
    text category_id FK
    text name UK
    numeric current_price
  }
  orders {
    text org_id PK
    text order_id PK
    text customer_id FK
    date order_date
  }
  order_items {
    text org_id PK
    text order_id PK, FK
    text product_id PK, FK
    integer quantity
    numeric unit_price "copy on purpose: sale price"
  }
```

All four relationships are scoped by `org_id`: the foreign keys are composite
`(org_id, ...)`, not single-column references.

## Anomaly evidence (dev branch)

These queries were run on the `dev` branch after applying migrations `0001`–`0004`:

- **Repeated facts:** 49 flat rows hold only 5 customers, 6 customer name/city pairs and
  18 distinct non-split product-name cells. Ayesha Khan's rows contain both `Karachi` (5)
  and `Lahore` (7).
- **Update anomaly:** updating `customer_city` to `Lahore` on just one of Ayesha's orders
  leaves 5 rows still saying `Karachi` and 7 saying `Lahore`. One customer now has two
  cities. In the 3NF `customers` table, the city is stored once.
- **Insert anomaly:** inserting a new customer with no order into `staging.flat_sales`
  fails with Postgres error `23502` on `order_id` (`NOT NULL`), because a customer cannot
  exist in the flat table without an order row. In 3NF, a customer can be inserted into
  `customers` on its own.
- **Delete anomaly:** a temporary order row (`ORD-TEMP-001`) was inserted for a temporary
  customer and temporary product, then deleted. The count of rows holding that customer or
  product went from 1 to 0, so deleting the order erased the only record of the customer
  and product. In 3NF, deleting an order removes only the order and its order items; the
  customer and product rows remain.

The seed script was also run twice with `--org-id dev-walkthrough-company` and reported the
same counts both times (49 flat rows, 5 customers, 3 categories, 10 products, 49 orders,
57 order items), confirming it is idempotent.

## Tests and checks

- **Workers runtime (6 files, 135 tests):** real PostgreSQL against the `test` Neon
  branch, through the actual MCP handler. Covers migrations and `schema_migrations`
  tracking, the final table list, `org_id` in every primary and foreign key, `NOT NULL` /
  `CHECK` / `UNIQUE` constraints, rejection of invalid rows and cross-company references,
  the deliberate `unit_price` copy, idempotent seeding, all three tools (including
  `describe_schema` metadata and its model-visible text) and tenant scoping,
  cross-company isolation, OAuth/CIMD routes, and the migration runner. No database mocks.
- **Node (2 files, 17 tests):** the CIMD resolver tests plus `test/migrate.node.spec.ts`,
  which exercises the migration runner against the configured database.
- **Total:** 152 tests passed (135 Workers runtime + 17 Node).
- **Typecheck:** `npm run typecheck` (`cf workers types && tsc`) exits 0.
- **Production build:** `cf build` completes and bundles the Worker with `pg`.
- **Note on npm warning output:** `pg` prints a Node security warning about `sslmode`
  handling to stderr during tests and scripts; PowerShell can show the command as a
  non-zero pipeline result because of that warning even when all tests report passed.

## Deployment (2026-12-22 UTC)

- **Worker:** `learn-mcp-step-05`
- **Live `/mcp` URL:** https://learn-mcp-step-05.dabros031.workers.dev/mcp
- **Worker version:** `9c7c4095-0005-4e1d-8ced-52a17f7fb971`
- **Neon branch:** migrations `0001`–`0004` applied to the fresh `deploy` branch
  (4 applied, 0 already applied).
- **Bindings:** `AUTH_DB` = `learn-mcp-step-05-auth` (D1), `BETTER_AUTH_URL` =
  `https://learn-mcp-step-05.dabros031.workers.dev`, `CIMD_RESOLVER_URL` = the Step 04
  Tailscale Funnel resolver URL.
- **Secrets set** (names only; values never printed or committed): `BETTER_AUTH_SECRET`,
  `DATABASE_URL`, `CIMD_RESOLVER_SECRET`. `cf workers secrets list` confirms all three.
  The temporary secrets file used for the first deploy was deleted.
- **Endpoint checks:**
  - `GET /.well-known/oauth-protected-resource/mcp` → HTTP `200` with resource
    `https://learn-mcp-step-05.dabros031.workers.dev/mcp` and authorization server
    `https://learn-mcp-step-05.dabros031.workers.dev/api/auth`.
  - `POST /mcp` with no token → HTTP `401` with `WWW-Authenticate: Bearer
    resource_metadata="https://learn-mcp-step-05.dabros031.workers.dev/.well-known/oauth-protected-resource/mcp"`.

## Testing targets / client status

- Claude.ai / Claude Desktop and ChatGPT: **completed successfully**; both clients
  signed in to the deployed server and tested the Step 05 tools, including explaining the
  schema and answering business questions.
- **Seed for the signed-in company:** the demo sales data has been seeded into the
  signed-in company on the `deploy` branch with `npm run seed -- --org-id <companyId>`
  (never print the connection string) so the account sees the sample sales data.
- **Evidence screenshots:** `chatgpt.png`, `chatgpt-schema.png`, `claude.png`, and
  `claude-reporting.png` are saved in this step's folder.
- This is not a defence milestone, so no project defence recording is required for
  Step 05.

## Reflection

1. I learned how a flat spreadsheet turns into a normalized 3NF database, and how to explain
   each normal form using the exact columns that violate it.
2. What was hard was getting `pg` to bundle and connect correctly inside the Workers test
   runtime on Windows, and I got past it by tracing the module resolution and running the
   real migrations and tests against a Neon test branch.
3. Next I will learn how to add Hyperdrive, row-level security and safe write tools in
   Step 06.
