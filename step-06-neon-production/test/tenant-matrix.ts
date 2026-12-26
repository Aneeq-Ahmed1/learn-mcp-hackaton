// Shared data-matrix helpers for the Step 06 real-database tests. The matrix
// acts as one company against every business table and checks both directions:
// its own rows must be visible, and another company's rows must never be
// visible or writable. The planted-bug tests run the same checks against
// deliberately broken state inside a transaction that is rolled back.
import type { Client } from "pg";
import {
  answerBusinessQuestion,
  compareDesigns,
  createOrder,
  type CreateOrderInput,
  describeSchema,
  getSalesSummary,
  listOrders,
  SalesToolError,
  SUMMARY_GROUPS,
} from "../src/sales";
import { seedCompany } from "../src/seed";
import { withTenantClient } from "./sales-test-db";

export const MATRIX_ACTOR_ORG = "matrix-actor-company";
export const MATRIX_VICTIM_ORG = "matrix-victim-company";
export const VICTIM_CUSTOMER_ID = "C-VICTIM-SECRET";
export const VICTIM_CATEGORY_ID = "CAT-VICTIM-SECRET";
export const VICTIM_PRODUCT_ID = "P-VICTIM-SECRET";
export const VICTIM_ORDER_ID = "ORD-VICTIM-SECRET";
export const VICTIM_FLAT_ORDER_ID = "ORD-VICTIM-FLAT";

// Strings that exist only in the victim company's rows. Tool responses for the
// actor must never contain any of them.
export const VICTIM_MARKERS = [
  VICTIM_CUSTOMER_ID,
  VICTIM_CATEGORY_ID,
  VICTIM_PRODUCT_ID,
  VICTIM_ORDER_ID,
  VICTIM_FLAT_ORDER_ID,
  "Victim Secret Customer",
  "victim.secret@example.com",
  "Victim Secret Category",
  "Victim Secret Product",
  "Victim City",
] as const;

type MatrixTableSpec = {
  name: string;
  insertVictim: (victimOrg: string) => {
    sql: string;
    params: Array<string | number>;
  };
};

const MATRIX_TABLES: MatrixTableSpec[] = [
  {
    name: "public.customers",
    insertVictim: (victimOrg) => ({
      sql: `INSERT INTO public.customers (org_id, customer_id, name, email, city)
            VALUES ($1, $2, $3, $4, $5)`,
      params: [
        victimOrg,
        "C-MATRIX-BAD",
        "Matrix Bad Customer",
        "matrix.bad@example.com",
        "Bad City",
      ],
    }),
  },
  {
    name: "public.categories",
    insertVictim: (victimOrg) => ({
      sql: `INSERT INTO public.categories (org_id, category_id, name)
            VALUES ($1, $2, $3)`,
      params: [victimOrg, "CAT-MATRIX-BAD", "Matrix Bad Category"],
    }),
  },
  {
    name: "public.products",
    insertVictim: (victimOrg) => ({
      sql: `INSERT INTO public.products
              (org_id, product_id, category_id, name, current_price)
            VALUES ($1, $2, $3, $4, $5)`,
      // CAT-01 exists in the seeded victim copy of the demo data.
      params: [victimOrg, "P-MATRIX-BAD", "CAT-01", "Matrix Bad Product", 1.0],
    }),
  },
  {
    name: "public.orders",
    insertVictim: (victimOrg) => ({
      sql: `INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
            VALUES ($1, $2, $3, $4)`,
      // C-001 exists in the seeded victim copy of the demo data.
      params: [victimOrg, "ORD-MATRIX-BAD", "C-001", "2025-01-01"],
    }),
  },
  {
    name: "public.order_items",
    insertVictim: (victimOrg) => ({
      sql: `INSERT INTO public.order_items
              (org_id, order_id, product_id, quantity, unit_price)
            VALUES ($1, $2, $3, $4, $5)`,
      // ORD-VICTIM-SECRET exists with only P-VICTIM-SECRET, so pairing it with
      // the seeded victim product P-001 gives a valid, unique line.
      params: [victimOrg, "ORD-VICTIM-SECRET", "P-001", 1, 12.0],
    }),
  },
  {
    name: "staging.flat_sales",
    insertVictim: (victimOrg) => ({
      sql: `INSERT INTO staging.flat_sales
              (org_id, order_id, order_date, customer_name, customer_email,
               customer_city, product_name, category_name, product_price, quantity)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      params: [
        victimOrg,
        "ORD-MATRIX-BAD-FLAT",
        "2025-01-01",
        "Matrix Bad Flat Customer",
        "matrix.bad@example.com",
        "Bad City",
        "Matrix Bad Product",
        "Matrix Bad Category",
        1.0,
        1,
      ],
    }),
  },
];

// Seed both matrix companies from the demo data, then add distinctive secret
// rows for the victim company so any leak is unmistakable.
export async function seedMatrixCompanies(
  connectionString: string,
): Promise<void> {
  await seedCompany(connectionString, MATRIX_ACTOR_ORG);
  await seedCompany(connectionString, MATRIX_VICTIM_ORG);
  await withTenantClient(connectionString, MATRIX_VICTIM_ORG, async (client) => {
    await client.query(
      `INSERT INTO public.categories (org_id, category_id, name)
       VALUES ($1, $2, $3)`,
      [MATRIX_VICTIM_ORG, VICTIM_CATEGORY_ID, "Victim Secret Category"],
    );
    await client.query(
      `INSERT INTO public.customers (org_id, customer_id, name, email, city)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        MATRIX_VICTIM_ORG,
        VICTIM_CUSTOMER_ID,
        "Victim Secret Customer",
        "victim.secret@example.com",
        "Victim City",
      ],
    );
    await client.query(
      `INSERT INTO public.products
         (org_id, product_id, category_id, name, current_price)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        MATRIX_VICTIM_ORG,
        VICTIM_PRODUCT_ID,
        VICTIM_CATEGORY_ID,
        "Victim Secret Product",
        999.99,
      ],
    );
    await client.query(
      `INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
       VALUES ($1, $2, $3, $4)`,
      [MATRIX_VICTIM_ORG, VICTIM_ORDER_ID, VICTIM_CUSTOMER_ID, "2024-12-31"],
    );
    await client.query(
      `INSERT INTO public.order_items
         (org_id, order_id, product_id, quantity, unit_price)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        MATRIX_VICTIM_ORG,
        VICTIM_ORDER_ID,
        VICTIM_PRODUCT_ID,
        7,
        999.99,
      ],
    );
    await client.query(
      `INSERT INTO staging.flat_sales
         (org_id, order_id, order_date, customer_name, customer_email,
          customer_city, product_name, category_name, product_price, quantity)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        MATRIX_VICTIM_ORG,
        VICTIM_FLAT_ORDER_ID,
        "2024-12-31",
        "Victim Secret Customer",
        "victim.secret@example.com",
        "Victim City",
        "Victim Secret Product",
        "Victim Secret Category",
        999.99,
        7,
      ],
    );
  });
}

type ProbeResult =
  | { ok: true; rowCount: number }
  | { ok: false; code: string; message: string };

async function runProbe(
  client: Client,
  sql: string,
  params: Array<string | number> = [],
): Promise<ProbeResult> {
  await client.query("SAVEPOINT tenant_matrix_probe");
  try {
    const result = await client.query(sql, params);
    await client.query("ROLLBACK TO SAVEPOINT tenant_matrix_probe");
    await client.query("RELEASE SAVEPOINT tenant_matrix_probe");
    return { ok: true, rowCount: result.rowCount ?? 0 };
  } catch (error) {
    const failure = error as { code?: unknown; message?: unknown };
    await client.query("ROLLBACK TO SAVEPOINT tenant_matrix_probe");
    await client.query("RELEASE SAVEPOINT tenant_matrix_probe");
    return {
      ok: false,
      code: String(failure.code ?? "unknown"),
      message: typeof failure.message === "string" ? failure.message : "",
    };
  }
}

// Run the six-table matrix against `client`, which must already be in the
// transaction that represents the acting company (tenant set with
// setTransactionTenant, normally through withTenantClient or forTenant).
// Returns human-readable violations; an empty array means the matrix passed.
export async function matrixTableViolations(
  client: Client,
  actorOrg: string,
  victimOrg: string,
): Promise<string[]> {
  const violations: string[] = [];

  for (const spec of MATRIX_TABLES) {
    const own = await client.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM ${spec.name}`,
    );
    if ((own.rows[0]?.count ?? 0) === 0) {
      violations.push(
        `${spec.name}: own rows are not visible (0 rows; is this query running outside forTenant?)`,
      );
    }

    const orgs = await client.query<{ org_id: string }>(
      `SELECT DISTINCT org_id FROM ${spec.name} ORDER BY org_id`,
    );
    const foreignOrgs = orgs.rows
      .map((row) => row.org_id)
      .filter((orgId) => orgId !== actorOrg);
    if (foreignOrgs.length > 0) {
      violations.push(
        `${spec.name}: SELECT shows rows belonging to another company (${foreignOrgs.join(", ")})`,
      );
    }

    const victimSelect = await client.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM ${spec.name} WHERE org_id = $1`,
      [victimOrg],
    );
    if ((victimSelect.rows[0]?.count ?? 0) > 0) {
      violations.push(
        `${spec.name}: SELECT returned ${victimSelect.rows[0]?.count} victim row(s)`,
      );
    }

    const updateProbe = await runProbe(
      client,
      `UPDATE ${spec.name} SET org_id = org_id WHERE org_id = $1 RETURNING org_id`,
      [victimOrg],
    );
    if (!updateProbe.ok) {
      violations.push(
        `${spec.name}: UPDATE probe failed unexpectedly (${updateProbe.code})`,
      );
    } else if (updateProbe.rowCount > 0) {
      violations.push(
        `${spec.name}: UPDATE changed ${updateProbe.rowCount} victim row(s)`,
      );
    }

    const deleteProbe = await runProbe(
      client,
      `DELETE FROM ${spec.name} WHERE org_id = $1 RETURNING org_id`,
      [victimOrg],
    );
    if (!deleteProbe.ok) {
      violations.push(
        `${spec.name}: DELETE probe failed unexpectedly (${deleteProbe.code})`,
      );
    } else if (deleteProbe.rowCount > 0) {
      violations.push(
        `${spec.name}: DELETE removed ${deleteProbe.rowCount} victim row(s)`,
      );
    }

    const insert = spec.insertVictim(victimOrg);
    const insertProbe = await runProbe(client, insert.sql, insert.params);
    if (insertProbe.ok) {
      violations.push(
        `${spec.name}: cross-company INSERT succeeded (WITH CHECK accepted org_id ${victimOrg})`,
      );
    } else if (
      insertProbe.code !== "42501" ||
      !/row-level security/i.test(insertProbe.message)
    ) {
      violations.push(
        `${spec.name}: cross-company INSERT was not refused by row-level security (code ${insertProbe.code})`,
      );
    }
  }

  return violations;
}

// Every string in VICTIM_MARKERS that appears in a JSON-serializable tool
// result. Read-route checks use this to catch another company's data.
export function containsVictimData(value: unknown): string[] {
  const serialized = JSON.stringify(value);
  return VICTIM_MARKERS.filter((marker) => serialized.includes(marker));
}

export type MatrixQueryable = Pick<Client, "query">;

// Runs one tool's queries against the actor company's data. The real route
// runner uses forTenant (a transaction with app.tenant_id set); the planted-bug
// runner deliberately supplies a client outside forTenant.
export type MatrixToolRunner = <T>(
  tool: string,
  work: (client: MatrixQueryable) => Promise<T>,
) => Promise<T>;

// Test-only route replacements, used to plant a bug (for example a list_orders
// query with no org_id predicate) and prove whether the matrix can see it.
export type MatrixToolOverrides = {
  list_orders?: (
    client: MatrixQueryable,
    orgId: string,
  ) => Promise<{ orders: unknown[] }>;
};

function normalizeNotFound(message: string, id: string): string {
  return message.split(id).join("<id>");
}

// Run every Postgres-backed tool's query path as the actor company. The matrix
// passes only when each route returns the actor's own rows and no victim
// marker, create_order accepts the actor's own customer and product, and it
// refuses victim and missing IDs with the same not-found wording. A query route
// that runs outside forTenant fails closed (zero rows), so its own rows vanish
// and the matrix reports it. The runner must roll back its transaction: the
// create_order probes create real rows when they succeed.
export async function matrixToolViolations(
  orgId: string,
  run: MatrixToolRunner,
  overrides: MatrixToolOverrides = {},
): Promise<string[]> {
  const violations: string[] = [];

  const recordLeaks = (tool: string, value: unknown): void => {
    for (const marker of containsVictimData(value)) {
      violations.push(
        `${tool}: result contains another company's data (${marker})`,
      );
    }
  };

  await run("describe_schema", async (client) => {
    const tables = await describeSchema(client);
    if (tables.length !== 6) {
      violations.push(
        `describe_schema: expected 6 table definitions, got ${tables.length}`,
      );
    }
    recordLeaks("describe_schema", tables);
  });

  await run("answer_business_question", async (client) => {
    const rows = await answerBusinessQuestion(
      client,
      orgId,
      "monthly_revenue",
    );
    if (rows.length === 0) {
      violations.push(
        "answer_business_question: own rows are not visible (0 returned; is a query running outside forTenant?)",
      );
    }
    recordLeaks("answer_business_question", rows);
  });

  await run("compare_designs", async (client) => {
    const result = await compareDesigns(client, orgId, "top_products");
    if (result.flat.length === 0 || result.normalized.length === 0) {
      violations.push(
        "compare_designs: own rows are not visible (0 returned; is a query running outside forTenant?)",
      );
    }
    recordLeaks("compare_designs", result);
  });

  await run("list_orders", async (client) => {
    const result = overrides.list_orders
      ? await overrides.list_orders(client, orgId)
      : await listOrders(client, orgId, { limit: 50 });
    if (result.orders.length === 0) {
      violations.push(
        "list_orders: own rows are not visible (0 returned; is a query running outside forTenant?)",
      );
    }
    recordLeaks("list_orders", result);
  });

  await run("get_sales_summary", async (client) => {
    const summaries = [];
    for (const groupBy of SUMMARY_GROUPS) {
      summaries.push(await getSalesSummary(client, orgId, groupBy));
    }
    if (summaries.every((summary) => summary.rows.length === 0)) {
      violations.push(
        "get_sales_summary: own rows are not visible (0 returned; is a query running outside forTenant?)",
      );
    } else {
      for (const summary of summaries) {
        if (summary.rows.length === 0) {
          violations.push(
            `get_sales_summary (${summary.group_by}): own rows are not visible (0 returned)`,
          );
        }
      }
    }
    recordLeaks("get_sales_summary", summaries);
  });

  const tryCreateOrder = async (
    input: CreateOrderInput,
  ): Promise<
    { ok: true } | { ok: false; error: unknown }
  > => {
    try {
      await run("create_order", async (client) => {
        await createOrder(client, orgId, input);
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, error };
    }
  };

  const ownOrder = await tryCreateOrder({
    customer_id: "C-001",
    order_date: "2025-12-23",
    items: [{ product_id: "P-001", quantity: 1 }],
  });
  if (!ownOrder.ok) {
    if (!(ownOrder.error instanceof SalesToolError)) throw ownOrder.error;
    violations.push(
      `create_order: could not create an order for the actor company (${ownOrder.error.message}); is the route running outside forTenant?`,
    );
    return violations;
  }

  const victimCustomer = await tryCreateOrder({
    customer_id: VICTIM_CUSTOMER_ID,
    items: [{ product_id: "P-001", quantity: 1 }],
  });
  const missingCustomer = await tryCreateOrder({
    customer_id: "C-NO-SUCH",
    items: [{ product_id: "P-001", quantity: 1 }],
  });
  const expectedCustomer = (id: string) =>
    `Customer "${id}" was not found for this company. Check the customer ID and try again.`;
  for (const [label, probe, id] of [
    ["other-company", victimCustomer, VICTIM_CUSTOMER_ID],
    ["missing", missingCustomer, "C-NO-SUCH"],
  ] as const) {
    if (probe.ok) {
      violations.push(
        `create_order: accepted a ${label} customer ID (${id})`,
      );
    } else if (!(probe.error instanceof SalesToolError)) {
      throw probe.error;
    } else if (probe.error.message !== expectedCustomer(id)) {
      violations.push(
        `create_order (${label} customer): unexpected error (${probe.error.message})`,
      );
    }
  }
  if (
    !victimCustomer.ok &&
    !missingCustomer.ok &&
    victimCustomer.error instanceof SalesToolError &&
    missingCustomer.error instanceof SalesToolError &&
    normalizeNotFound(victimCustomer.error.message, VICTIM_CUSTOMER_ID) !==
      normalizeNotFound(missingCustomer.error.message, "C-NO-SUCH")
  ) {
    violations.push(
      "create_order: missing and other-company customer IDs return different errors",
    );
  }

  const victimProduct = await tryCreateOrder({
    customer_id: "C-001",
    order_date: "2025-12-23",
    items: [{ product_id: VICTIM_PRODUCT_ID, quantity: 1 }],
  });
  const missingProduct = await tryCreateOrder({
    customer_id: "C-001",
    order_date: "2025-12-23",
    items: [{ product_id: "P-NO-SUCH", quantity: 1 }],
  });
  const expectedProduct = (id: string) =>
    `Product "${id}" was not found for this company. Check the product ID and try again.`;
  for (const [label, probe, id] of [
    ["other-company", victimProduct, VICTIM_PRODUCT_ID],
    ["missing", missingProduct, "P-NO-SUCH"],
  ] as const) {
    if (probe.ok) {
      violations.push(
        `create_order: accepted a ${label} product ID (${id})`,
      );
    } else if (!(probe.error instanceof SalesToolError)) {
      throw probe.error;
    } else if (probe.error.message !== expectedProduct(id)) {
      violations.push(
        `create_order (${label} product): unexpected error (${probe.error.message})`,
      );
    }
  }
  if (
    !victimProduct.ok &&
    !missingProduct.ok &&
    victimProduct.error instanceof SalesToolError &&
    missingProduct.error instanceof SalesToolError &&
    normalizeNotFound(victimProduct.error.message, VICTIM_PRODUCT_ID) !==
      normalizeNotFound(missingProduct.error.message, "P-NO-SUCH")
  ) {
    violations.push(
      "create_order: missing and other-company product IDs return different errors",
    );
  }

  return violations;
}
