// Real-database tenant-isolation tests for Step 06: the six-table data matrix,
// every database-backed tool route, and the three planted bugs the matrix must
// catch (or prove another check must catch). They run against PostgreSQL with
// forced row-level security; every planted policy change and tool call is
// rolled back so the test database is left unchanged.
import type { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { setTransactionTenant } from "../src/db";
import {
  connectDatabase,
  ownerDatabaseUrl,
  resetSalesDatabase,
  withTenantClient,
} from "./sales-test-db";
import {
  containsVictimData,
  MATRIX_ACTOR_ORG,
  MATRIX_VICTIM_ORG,
  matrixTableViolations,
  matrixToolViolations,
  seedMatrixCompanies,
  VICTIM_FLAT_ORDER_ID,
  VICTIM_ORDER_ID,
} from "./tenant-matrix";
import { findTenantScopeViolations } from "./tenant-query-check";

async function withRolledBackTenantTransaction<T>(
  connectionString: string,
  orgId: string,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  const client = connectDatabase(connectionString);
  await client.connect();
  try {
    await client.query("BEGIN");
    await setTransactionTenant(client, orgId);
    return await work(client);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    await client.end().catch(() => undefined);
  }
}

// Simulates code that opens a transaction but never calls forTenant's
// setTransactionTenant. Forced RLS fails closed because app.tenant_id is unset.
async function withNoTenantTransaction<T>(
  connectionString: string,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  const client = connectDatabase(connectionString);
  await client.connect();
  try {
    await client.query("BEGIN");
    return await work(client);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    await client.end().catch(() => undefined);
  }
}

// A deliberately buggy list_orders query: it joins the right tables and asks
// for the right columns, but its WHERE clause has no org_id predicate. With
// row-level security active it still returns only the actor company's rows, so
// the data matrix cannot see the missing filter.
const PLANTED_LIST_ORDERS_SQL = `
  SELECT
    o.order_id,
    o.order_date::text AS order_date,
    o.customer_id,
    c.name AS customer_name,
    COUNT(oi.product_id)::int AS product_count,
    COALESCE(SUM(oi.quantity), 0)::int AS units,
    ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric, 2)::float8 AS total
  FROM public.orders o
  JOIN public.customers c
    ON c.org_id = o.org_id AND c.customer_id = o.customer_id
  LEFT JOIN public.order_items oi
    ON oi.org_id = o.org_id AND oi.order_id = o.order_id
  WHERE o.order_date >= '2024-01-01'
  GROUP BY o.org_id, o.order_id, o.order_date, o.customer_id, c.name
  ORDER BY o.order_date DESC, o.order_id DESC
`;

beforeAll(async () => {
  await resetSalesDatabase(ownerDatabaseUrl());
  await seedMatrixCompanies(ownerDatabaseUrl());
});

describe("data matrix against the real database", () => {
  it("passes every business table as the actor company", async () => {
    const violations = await withTenantClient(
      ownerDatabaseUrl(),
      MATRIX_ACTOR_ORG,
      (client) =>
        matrixTableViolations(client, MATRIX_ACTOR_ORG, MATRIX_VICTIM_ORG),
    );
    expect(violations).toEqual([]);
  });

  it("passes every database-backed tool route as the actor company", async () => {
    const violations = await matrixToolViolations(MATRIX_ACTOR_ORG, (_tool, work) =>
      withRolledBackTenantTransaction(
        ownerDatabaseUrl(),
        MATRIX_ACTOR_ORG,
        work,
      ),
    );
    expect(violations).toEqual([]);
  });
});

describe("planted bugs and which check catches them", () => {
  it("catches a policy whose WITH CHECK is true", async () => {
    const client = connectDatabase(ownerDatabaseUrl());
    await client.connect();
    try {
      await client.query("BEGIN");
      // staging.flat_sales has no foreign keys, so the only thing stopping
      // this cross-company insert is the policy's WITH CHECK.
      await client.query(
        "ALTER POLICY tenant_isolation ON staging.flat_sales WITH CHECK (true)",
      );
      await setTransactionTenant(client, MATRIX_ACTOR_ORG);

      const violations = await matrixTableViolations(
        client,
        MATRIX_ACTOR_ORG,
        MATRIX_VICTIM_ORG,
      );
      expect(violations).toEqual([
        "staging.flat_sales: cross-company INSERT succeeded (WITH CHECK accepted org_id matrix-victim-company)",
      ]);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      await client.end().catch(() => undefined);
    }
  });

  it("catches a table query and a tool route that run outside forTenant", async () => {
    const tableViolations = await withNoTenantTransaction(
      ownerDatabaseUrl(),
      (client) =>
        matrixTableViolations(client, MATRIX_ACTOR_ORG, MATRIX_VICTIM_ORG),
    );
    expect(tableViolations).toHaveLength(6);
    for (const table of [
      "public.customers",
      "public.categories",
      "public.products",
      "public.orders",
      "public.order_items",
      "staging.flat_sales",
    ]) {
      expect(
        tableViolations.some((violation) =>
          violation.startsWith(
            `${table}: own rows are not visible (0 rows; is this query running outside forTenant?)`,
          ),
        ),
      ).toBe(true);
    }

    const toolViolations = await matrixToolViolations(
      MATRIX_ACTOR_ORG,
      (_tool, work) =>
        withNoTenantTransaction(ownerDatabaseUrl(), work),
    );
    for (const tool of [
      "answer_business_question",
      "compare_designs",
      "list_orders",
      "get_sales_summary",
      "create_order",
    ]) {
      expect(
        toolViolations.some((violation) => violation.startsWith(`${tool}:`)),
      ).toBe(true);
    }
    expect(
      toolViolations.some((violation) =>
        violation.startsWith("describe_schema:"),
      ),
    ).toBe(false);
  });

  it("cannot catch a tool query with no org_id filter in WHERE, but the query check does", async () => {
    // The victim's distinctive rows really exist, so a leak would be visible.
    const victimRows = await withTenantClient(
      ownerDatabaseUrl(),
      MATRIX_VICTIM_ORG,
      (client) =>
        client.query<{ order_id: string }>(
          "SELECT order_id FROM public.orders ORDER BY order_id",
        ),
    );
    expect(victimRows.rows).toHaveLength(50);
    expect(
      victimRows.rows.some((row) => row.order_id === VICTIM_ORDER_ID),
    ).toBe(true);

    // The matrix runs the planted query inside forTenant's transaction. RLS
    // hides the victim rows anyway, so the route looks clean and the matrix
    // reports no violations.
    const matrixViolations = await matrixToolViolations(
      MATRIX_ACTOR_ORG,
      (_tool, work) =>
        withRolledBackTenantTransaction(
          ownerDatabaseUrl(),
          MATRIX_ACTOR_ORG,
          work,
        ),
      {
        list_orders: async (client) => {
          const result = await client.query<{ order_id: string }>(
            PLANTED_LIST_ORDERS_SQL,
          );
          return { orders: result.rows };
        },
      },
    );
    expect(matrixViolations).toEqual([]);

    // The same query as the actor returns only its own 49 orders, including
    // none of the victim's distinctive rows.
    const plantedRows = await withRolledBackTenantTransaction(
      ownerDatabaseUrl(),
      MATRIX_ACTOR_ORG,
      async (client) => {
        const result = await client.query<{ order_id: string }>(
          PLANTED_LIST_ORDERS_SQL,
        );
        return result.rows;
      },
    );
    expect(plantedRows).toHaveLength(49);
    expect(containsVictimData(plantedRows)).toEqual([]);
    expect(
      plantedRows.some(
        (row) =>
          row.order_id === VICTIM_ORDER_ID ||
          row.order_id === VICTIM_FLAT_ORDER_ID,
      ),
    ).toBe(false);

    // The static query check does not run the SQL; it reads it and fails the
    // query for lacking `WHERE ... org_id = $1`.
    expect(
      findTenantScopeViolations(PLANTED_LIST_ORDERS_SQL, "planted.list_orders"),
    ).toEqual([
      "planted.list_orders: business query is missing an org_id = $1 predicate in WHERE",
    ]);
  });
});
