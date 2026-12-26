// Real PostgreSQL tests for the Step 05 migrations, constraints, normalized
// data and seed copy, plus the Step 06 forced row-level security and connector
// role. They run inside the Workers runtime with node-postgres against the
// test branch named by the owner connection string in .dev.vars, never
// against mocks.
import { beforeAll, describe, expect, it } from "vitest";
import { setTransactionTenant } from "../src/db";
import { describeSchema } from "../src/sales";
import { seedCompany, DEMO_ORG_ID } from "../src/seed";
import {
  connectDatabase,
  ownerDatabaseUrl,
  resetSalesDatabase,
  withTenantClient,
} from "./sales-test-db";

const BUSINESS_TABLES = [
  "public.customers",
  "public.categories",
  "public.products",
  "public.orders",
  "public.order_items",
  "staging.flat_sales",
] as const;

beforeAll(async () => {
  await resetSalesDatabase(ownerDatabaseUrl());
});

describe("migrations and schema", () => {
  it("applies all five numbered migrations and records them", async () => {
    const client = connectDatabase(ownerDatabaseUrl());
    await client.connect();
    try {
      const applied = await client.query<{ filename: string }>(
        "SELECT filename FROM public.schema_migrations ORDER BY filename",
      );
      expect(applied.rows.map((row) => row.filename)).toEqual([
        "0001_flat_sales.sql",
        "0002_first_normal_form.sql",
        "0003_second_normal_form.sql",
        "0004_third_normal_form.sql",
        "0005_row_level_security.sql",
      ]);
    } finally {
      await client.end();
    }
  });

  it("ends with the five normalized tables and keeps only flat_sales in staging", async () => {
    const client = connectDatabase(ownerDatabaseUrl());
    await client.connect();
    try {
      const tables = await client.query<{ table_schema: string; table_name: string }>(
        `SELECT table_schema, table_name
         FROM information_schema.tables
         WHERE table_schema IN ('public', 'staging')
           AND table_type = 'BASE TABLE'
         ORDER BY table_schema, table_name`,
      );
      expect(tables.rows).toEqual([
        { table_schema: "public", table_name: "categories" },
        { table_schema: "public", table_name: "customers" },
        { table_schema: "public", table_name: "order_items" },
        { table_schema: "public", table_name: "orders" },
        { table_schema: "public", table_name: "products" },
        { table_schema: "public", table_name: "schema_migrations" },
        { table_schema: "staging", table_name: "flat_sales" },
      ]);
    } finally {
      await client.end();
    }
  });

  it("puts org_id in every primary key and foreign key", async () => {
    const client = connectDatabase(ownerDatabaseUrl());
    await client.connect();
    try {
      const primaryKeys = await client.query<{
        table_name: string;
        columns: string[];
      }>(
        `SELECT tc.table_name,
                array_agg(kcu.column_name::text ORDER BY kcu.ordinal_position) AS columns
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu
           ON kcu.constraint_schema = tc.constraint_schema
          AND kcu.constraint_name = tc.constraint_name
          AND kcu.table_schema = tc.table_schema
          AND kcu.table_name = tc.table_name
         WHERE tc.table_schema = 'public'
           AND tc.constraint_type = 'PRIMARY KEY'
           AND tc.table_name IN ('customers', 'categories', 'products', 'orders', 'order_items')
         GROUP BY tc.table_name
         ORDER BY tc.table_name`,
      );
      expect(primaryKeys.rows).toEqual([
        { table_name: "categories", columns: ["org_id", "category_id"] },
        { table_name: "customers", columns: ["org_id", "customer_id"] },
        {
          table_name: "order_items",
          columns: ["org_id", "order_id", "product_id"],
        },
        { table_name: "orders", columns: ["org_id", "order_id"] },
        { table_name: "products", columns: ["org_id", "product_id"] },
      ]);

      const foreignKeys = await client.query<{
        table_name: string;
        columns: string[];
      }>(
        `SELECT tc.table_name,
                array_agg(kcu.column_name::text ORDER BY kcu.ordinal_position) AS columns
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu
           ON kcu.constraint_schema = tc.constraint_schema
          AND kcu.constraint_name = tc.constraint_name
          AND kcu.table_schema = tc.table_schema
          AND kcu.table_name = tc.table_name
         WHERE tc.table_schema = 'public'
           AND tc.constraint_type = 'FOREIGN KEY'
           AND tc.table_name IN ('products', 'orders', 'order_items')
         GROUP BY tc.constraint_name, tc.table_name
         ORDER BY tc.table_name, tc.constraint_name`,
      );
      expect(foreignKeys.rows.length).toBe(4);
      for (const fk of foreignKeys.rows) {
        expect(fk.columns).toContain("org_id");
      }
    } finally {
      await client.end();
    }
  });

  it("has UNIQUE, CHECK and NOT NULL constraints on the normalized tables", async () => {
    const client = connectDatabase(ownerDatabaseUrl());
    await client.connect();
    try {
      const constraints = await client.query<{
        table_name: string;
        constraint_type: string;
        constraint_name: string;
      }>(
        `SELECT table_name, constraint_type, constraint_name
         FROM information_schema.table_constraints
         WHERE table_schema = 'public'
           AND table_name IN ('customers', 'categories', 'products', 'orders', 'order_items')
           AND constraint_type IN ('UNIQUE', 'CHECK')`,
      );
      expect(constraints.rows.length).toBeGreaterThan(0);
      expect(
        constraints.rows.some(
          (row) =>
            row.table_name === "customers" && row.constraint_type === "UNIQUE",
        ),
      ).toBe(true);
      expect(
        constraints.rows.some(
          (row) =>
            row.table_name === "order_items" && row.constraint_type === "CHECK",
        ),
      ).toBe(true);

      const nullable = await client.query<{ column_name: string }>(
        `SELECT column_name
         FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'order_items'
           AND is_nullable = 'YES'`,
      );
      expect(nullable.rows).toEqual([]);
    } finally {
      await client.end();
    }
  });

  it("refuses invalid rows and cross-company references", async () => {
    const databaseUrl = ownerDatabaseUrl();

    await expect(
      withTenantClient(databaseUrl, "bad-org", (client) =>
        client.query(
          `INSERT INTO public.customers (org_id, customer_id, name, email, city)
           VALUES ('bad-org', 'C-999', 'Bad Email', 'not-an-email', 'Karachi')`,
        ),
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      withTenantClient(databaseUrl, DEMO_ORG_ID, (client) =>
        client.query(
          `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
           VALUES ($1, 'ORD-2025-001', 'P-001', 0, 24.99)`,
          [DEMO_ORG_ID],
        ),
      ),
    ).rejects.toMatchObject({ code: "23514" });

    // No customer C-001 exists for rogue-company: the foreign key includes
    // org_id, so a row cannot point at the demo company's customer.
    await expect(
      withTenantClient(databaseUrl, "rogue-company", (client) =>
        client.query(
          `INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
           VALUES ('rogue-company', 'ORD-ROGUE', 'C-001', '2025-01-01')`,
        ),
      ),
    ).rejects.toMatchObject({ code: "23503" });

    // A product belonging only to another company cannot be referenced even
    // when the order_id belongs to the demo company.
    await withTenantClient(databaseUrl, "rogue-company", async (client) => {
      await client.query(
        `INSERT INTO public.categories (org_id, category_id, name)
         VALUES ('rogue-company', 'CAT-X', 'Rogue')`,
      );
      await client.query(
        `INSERT INTO public.products (org_id, product_id, category_id, name, current_price)
         VALUES ('rogue-company', 'P-X', 'CAT-X', 'Rogue Product', 10.00)`,
      );
    });
    await expect(
      withTenantClient(databaseUrl, DEMO_ORG_ID, (client) =>
        client.query(
          `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
           VALUES ($1, 'ORD-2025-001', 'P-X', 1, 10.00)`,
          [DEMO_ORG_ID],
        ),
      ),
    ).rejects.toMatchObject({ code: "23503" });
  });
});

describe("row-level security and least privilege", () => {
  it("enables and forces RLS on every business table with one all-role policy", async () => {
    const client = connectDatabase(ownerDatabaseUrl());
    await client.connect();
    try {
      const tables = await client.query<{
        schema: string;
        name: string;
        enabled: boolean;
        forced: boolean;
      }>(
        `SELECT n.nspname AS schema,
                c.relname AS name,
                c.relrowsecurity AS enabled,
                c.relforcerowsecurity AS forced
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname || '.' || c.relname = ANY($1::text[])
         ORDER BY n.nspname, c.relname`,
        [BUSINESS_TABLES],
      );
      expect(tables.rows.map((t) => `${t.schema}.${t.name}`)).toEqual([
        "public.categories",
        "public.customers",
        "public.order_items",
        "public.orders",
        "public.products",
        "staging.flat_sales",
      ]);
      for (const table of tables.rows) {
        expect(table.enabled).toBe(true);
        expect(table.forced).toBe(true);
      }

      const policies = await client.query<{
        schema: string;
        table: string;
        name: string;
        command: string;
        roles: string[];
        using: string | null;
        check: string | null;
      }>(
        `SELECT schemaname AS schema,
                tablename AS table,
                policyname AS name,
                cmd AS command,
                roles,
                qual AS using,
                with_check AS check
         FROM pg_policies
         WHERE schemaname || '.' || tablename = ANY($1::text[])
         ORDER BY schemaname, tablename, policyname`,
        [BUSINESS_TABLES],
      );
      expect(policies.rows).toHaveLength(6);
      for (const policy of policies.rows) {
        expect(policy.name).toBe("tenant_isolation");
        expect(policy.command).toBe("ALL");
        expect(policy.roles).toContain("public");
        expect(policy.using).toContain("org_id");
        expect(policy.using).toContain("current_setting");
        expect(policy.check).toContain("org_id");
        expect(policy.check).toContain("current_setting");
      }
    } finally {
      await client.end();
    }
  });

  it("creates the connector role with NOBYPASSRLS and only DML rights", async () => {
    const client = connectDatabase(ownerDatabaseUrl());
    await client.connect();
    try {
      const role = await client.query<{
        rolcanlogin: boolean;
        rolbypassrls: boolean;
        rolsuper: boolean;
        rolcreatedb: boolean;
        rolcreaterole: boolean;
        rolreplication: boolean;
      }>(
        `SELECT rolcanlogin, rolbypassrls, rolsuper, rolcreatedb,
                rolcreaterole, rolreplication
         FROM pg_roles
         WHERE rolname = 'stockroom_connector'`,
      );
      expect(role.rows).toHaveLength(1);
      expect(role.rows[0]).toEqual({
        rolcanlogin: true,
        rolbypassrls: false,
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolreplication: false,
      });

      for (const table of BUSINESS_TABLES) {
        for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
          const allowed = await client.query<{ allowed: boolean }>(
            `SELECT has_table_privilege('stockroom_connector', '${table}', $1) AS allowed`,
            [privilege],
          );
          expect(allowed.rows[0]?.allowed).toBe(true);
        }
        const truncate = await client.query<{ allowed: boolean }>(
          `SELECT has_table_privilege('stockroom_connector', '${table}', 'TRUNCATE') AS allowed`,
        );
        expect(truncate.rows[0]?.allowed).toBe(false);
      }

      const migrationTable = await client.query<{
        select: boolean;
        insert: boolean;
        update: boolean;
        delete: boolean;
      }>(
        `SELECT
           has_table_privilege('stockroom_connector', 'public.schema_migrations', 'SELECT') AS select,
           has_table_privilege('stockroom_connector', 'public.schema_migrations', 'INSERT') AS insert,
           has_table_privilege('stockroom_connector', 'public.schema_migrations', 'UPDATE') AS update,
           has_table_privilege('stockroom_connector', 'public.schema_migrations', 'DELETE') AS delete`,
      );
      expect(migrationTable.rows[0]).toEqual({
        select: false,
        insert: false,
        update: false,
        delete: false,
      });

      const schemas = await client.query<{
        public_usage: boolean;
        public_create: boolean;
        staging_usage: boolean;
        staging_create: boolean;
      }>(
        `SELECT
           has_schema_privilege('stockroom_connector', 'public', 'USAGE') AS public_usage,
           has_schema_privilege('stockroom_connector', 'public', 'CREATE') AS public_create,
           has_schema_privilege('stockroom_connector', 'staging', 'USAGE') AS staging_usage,
           has_schema_privilege('stockroom_connector', 'staging', 'CREATE') AS staging_create`,
      );
      expect(schemas.rows[0]).toEqual({
        public_usage: true,
        public_create: false,
        staging_usage: true,
        staging_create: false,
      });

      const definerFunctions = await client.query<{
        name: string;
        executable: boolean;
      }>(
        `SELECT p.oid::regprocedure::text AS name,
                has_function_privilege('stockroom_connector', p.oid, 'EXECUTE') AS executable
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname IN ('public', 'staging')
           AND p.prosecdef`,
      );
      expect(definerFunctions.rows).toEqual([]);

      const triggerFunction = await client.query<{
        prosecdef: boolean;
        executable: boolean;
      }>(
        `SELECT prosecdef,
                has_function_privilege('stockroom_connector', oid, 'EXECUTE') AS executable
         FROM pg_proc
         WHERE oid = 'public.prevent_truncate()'::regprocedure`,
      );
      expect(triggerFunction.rows[0]).toEqual({
        prosecdef: false,
        executable: false,
      });

      // No view can run with the owner's rights unless it opts into
      // security_invoker, and no materialized view exists to bypass policies.
      const relations = await client.query<{
        name: string;
        kind: string;
        options: string[] | null;
      }>(
        `SELECT n.nspname || '.' || c.relname AS name,
                c.relkind::text AS kind,
                c.reloptions AS options
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname IN ('public', 'staging')
           AND c.relkind IN ('v', 'm')`,
      );
      expect(
        relations.rows.filter(
          (relation) =>
            relation.kind === "m" ||
            !(relation.options ?? []).includes("security_invoker=true"),
        ),
      ).toEqual([]);
    } finally {
      await client.end();
    }
  });

  it("fails closed without a company and clears the company after commit", async () => {
    const client = connectDatabase(ownerDatabaseUrl());
    await client.connect();
    try {
      for (const table of BUSINESS_TABLES) {
        const withoutCompany = await client.query<{ count: number }>(
          `SELECT COUNT(*)::int AS count FROM ${table}`,
        );
        expect(withoutCompany.rows[0]?.count).toBe(0);
      }

      await client.query("BEGIN");
      await setTransactionTenant(client, DEMO_ORG_ID);
      const demo = await client.query<{ count: number }>(
        "SELECT COUNT(*)::int AS count FROM public.orders WHERE org_id = $1",
        [DEMO_ORG_ID],
      );
      expect(demo.rows[0]?.count).toBe(49);
      await client.query("COMMIT");

      const afterCommit = await client.query<{ count: number }>(
        "SELECT COUNT(*)::int AS count FROM public.orders",
      );
      expect(afterCommit.rows[0]?.count).toBe(0);

      await expect(
        withTenantClient(ownerDatabaseUrl(), DEMO_ORG_ID, (tenant) =>
          tenant.query(
            `INSERT INTO public.customers (org_id, customer_id, name, email, city)
             VALUES ('other-company', 'C-999', 'Other', 'other@example.com', 'Lahore')`,
          ),
        ),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await client.end();
    }
  });

  it("refuses TRUNCATE for the owner role as well as the connector", async () => {
    for (const table of BUSINESS_TABLES) {
      await expect(
        withTenantClient(ownerDatabaseUrl(), DEMO_ORG_ID, (tenant) =>
          tenant.query(`TRUNCATE ${table} CASCADE`),
        ),
      ).rejects.toMatchObject({ code: "42501" });
    }
  });
});

describe("describe_schema metadata", () => {
  it("reads columns, types, nullability and keys for all six tables from PostgreSQL", async () => {
    const client = connectDatabase(ownerDatabaseUrl());
    await client.connect();
    try {
      const tables = await describeSchema(client);
      expect(tables.map((table) => `${table.schema}.${table.name}`)).toEqual([
        "public.categories",
        "public.customers",
        "public.order_items",
        "public.orders",
        "public.products",
        "staging.flat_sales",
      ]);
      const byName = Object.fromEntries(
        tables.map((table) => [`${table.schema}.${table.name}`, table]),
      );

      const expectedColumns: Record<
        string,
        Array<[string, string, boolean]>
      > = {
        "public.categories": [
          ["org_id", "text", false],
          ["category_id", "text", false],
          ["name", "text", false],
        ],
        "public.customers": [
          ["org_id", "text", false],
          ["customer_id", "text", false],
          ["name", "text", false],
          ["email", "text", false],
          ["city", "text", false],
        ],
        "public.order_items": [
          ["org_id", "text", false],
          ["order_id", "text", false],
          ["product_id", "text", false],
          ["quantity", "integer", false],
          ["unit_price", "numeric(12,2)", false],
        ],
        "public.orders": [
          ["org_id", "text", false],
          ["order_id", "text", false],
          ["customer_id", "text", false],
          ["order_date", "date", false],
        ],
        "public.products": [
          ["org_id", "text", false],
          ["product_id", "text", false],
          ["category_id", "text", false],
          ["name", "text", false],
          ["current_price", "numeric(12,2)", false],
        ],
        "staging.flat_sales": [
          ["org_id", "text", false],
          ["order_id", "text", false],
          ["order_date", "date", false],
          ["customer_name", "text", false],
          ["customer_email", "text", false],
          ["customer_city", "text", false],
          ["product_name", "text", false],
          ["category_name", "text", false],
          ["product_price", "numeric(12,2)", false],
          ["quantity", "integer", false],
        ],
      };
      for (const [name, expected] of Object.entries(expectedColumns)) {
        expect(
          byName[name].columns.map((column) => [
            column.name,
            column.dataType,
            column.nullable,
          ]),
        ).toEqual(expected);
        expect(
          byName[name].columns.every((column) => column.defaultValue === null),
        ).toBe(true);
      }

      expect(byName["public.categories"].primaryKey).toEqual([
        "org_id",
        "category_id",
      ]);
      expect(byName["public.categories"].uniqueConstraints).toEqual([
        ["org_id", "name"],
      ]);
      expect(byName["public.categories"].foreignKeys).toEqual([]);

      expect(byName["public.customers"].primaryKey).toEqual([
        "org_id",
        "customer_id",
      ]);
      expect(byName["public.customers"].uniqueConstraints).toEqual([
        ["org_id", "email"],
      ]);
      expect(byName["public.customers"].foreignKeys).toEqual([]);

      expect(byName["public.orders"].primaryKey).toEqual([
        "org_id",
        "order_id",
      ]);
      expect(byName["public.orders"].uniqueConstraints).toEqual([]);
      expect(byName["public.orders"].foreignKeys).toEqual([
        {
          columns: ["org_id", "customer_id"],
          referencesTable: "public.customers",
          referencesColumns: ["org_id", "customer_id"],
        },
      ]);

      expect(byName["public.products"].primaryKey).toEqual([
        "org_id",
        "product_id",
      ]);
      expect(byName["public.products"].uniqueConstraints).toEqual([
        ["org_id", "name"],
      ]);
      expect(byName["public.products"].foreignKeys).toEqual([
        {
          columns: ["org_id", "category_id"],
          referencesTable: "public.categories",
          referencesColumns: ["org_id", "category_id"],
        },
      ]);

      expect(byName["public.order_items"].primaryKey).toEqual([
        "org_id",
        "order_id",
        "product_id",
      ]);
      expect(byName["public.order_items"].uniqueConstraints).toEqual([]);
      expect(byName["public.order_items"].foreignKeys).toEqual([
        {
          columns: ["org_id", "order_id"],
          referencesTable: "public.orders",
          referencesColumns: ["org_id", "order_id"],
        },
        {
          columns: ["org_id", "product_id"],
          referencesTable: "public.products",
          referencesColumns: ["org_id", "product_id"],
        },
      ]);

      expect(byName["staging.flat_sales"].primaryKey).toEqual([]);
      expect(byName["staging.flat_sales"].uniqueConstraints).toEqual([]);
      expect(byName["staging.flat_sales"].foreignKeys).toEqual([]);
    } finally {
      await client.end();
    }
  });
});

describe("normalization and sample data", () => {
  it("loads 49 flat rows with repeated facts and multi-value cells", async () => {
    const counts = await withTenantClient(
      ownerDatabaseUrl(),
      DEMO_ORG_ID,
      (client) =>
        client.query<{
          flat_rows: number;
          multi_value_rows: number;
          cities_for_ayesha: number;
        }>(
          `SELECT
             (SELECT COUNT(*)::int FROM staging.flat_sales WHERE org_id = $1) AS flat_rows,
             (SELECT COUNT(*)::int FROM staging.flat_sales
              WHERE org_id = $1 AND product_name LIKE '%,%') AS multi_value_rows,
             (SELECT COUNT(DISTINCT customer_city)::int FROM staging.flat_sales
              WHERE org_id = $1 AND customer_email = 'ayesha.khan@example.com') AS cities_for_ayesha`,
          [DEMO_ORG_ID],
        ),
    );
    expect(counts.rows[0]).toEqual({
      flat_rows: 49,
      multi_value_rows: 8,
      cities_for_ayesha: 2,
    });
  });

  it("normalizes to one row per fact and splits multi-product cells", async () => {
    await withTenantClient(ownerDatabaseUrl(), DEMO_ORG_ID, async (client) => {
      const counts = await client.query<{
        customers: number;
        categories: number;
        products: number;
        orders: number;
        order_items: number;
        ayesha_city: string;
      }>(
        `SELECT
           (SELECT COUNT(*)::int FROM public.customers WHERE org_id = $1) AS customers,
           (SELECT COUNT(*)::int FROM public.categories WHERE org_id = $1) AS categories,
           (SELECT COUNT(*)::int FROM public.products WHERE org_id = $1) AS products,
           (SELECT COUNT(*)::int FROM public.orders WHERE org_id = $1) AS orders,
           (SELECT COUNT(*)::int FROM public.order_items WHERE org_id = $1) AS order_items,
           (SELECT city FROM public.customers
            WHERE org_id = $1 AND email = 'ayesha.khan@example.com') AS ayesha_city`,
        [DEMO_ORG_ID],
      );
      expect(counts.rows[0]).toEqual({
        customers: 5,
        categories: 3,
        products: 10,
        orders: 49,
        order_items: 57,
        ayesha_city: "Lahore",
      });

      const multi = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM staging.flat_sales
         WHERE org_id = $1 AND product_name LIKE '%,%'`,
        [DEMO_ORG_ID],
      );
      expect(Number(multi.rows[0]?.count)).toBe(8);
    });
  });

  it("keeps unit_price on order_items as a deliberate copy", async () => {
    await withTenantClient(ownerDatabaseUrl(), DEMO_ORG_ID, async (client) => {
      const before = await client.query<{ total: string }>(
        `SELECT ROUND(SUM(quantity * unit_price)::numeric, 2)::text AS total
         FROM public.order_items WHERE org_id = $1`,
        [DEMO_ORG_ID],
      );
      await client.query(
        `UPDATE public.products SET current_price = current_price + 10
         WHERE org_id = $1`,
        [DEMO_ORG_ID],
      );
      const after = await client.query<{ total: string }>(
        `SELECT ROUND(SUM(quantity * unit_price)::numeric, 2)::text AS total
         FROM public.order_items WHERE org_id = $1`,
        [DEMO_ORG_ID],
      );
      expect(after.rows[0]?.total).toBe(before.rows[0]?.total);
      await client.query(
        `UPDATE public.products SET current_price = current_price - 10
         WHERE org_id = $1`,
        [DEMO_ORG_ID],
      );
    });
  });
});

describe("seed script copy", () => {
  it("copies the demo company into another company idempotently", async () => {
    const first = await seedCompany(ownerDatabaseUrl(), "seed-test-company");
    expect(first).toEqual({
      flatSales: 49,
      customers: 5,
      categories: 3,
      products: 10,
      orders: 49,
      orderItems: 57,
    });

    const second = await seedCompany(ownerDatabaseUrl(), "seed-test-company");
    expect(second).toEqual(first);

    const demo = await withTenantClient(
      ownerDatabaseUrl(),
      DEMO_ORG_ID,
      (client) =>
        client.query<{ count: string }>(
          "SELECT COUNT(*)::text AS count FROM staging.flat_sales WHERE org_id = $1",
          [DEMO_ORG_ID],
        ),
    );
    expect(Number(demo.rows[0]?.count)).toBe(49);
    const other = await withTenantClient(
      ownerDatabaseUrl(),
      "seed-test-company",
      (client) =>
        client.query<{ count: string }>(
          "SELECT COUNT(*)::text AS count FROM public.orders WHERE org_id = $1",
          ["seed-test-company"],
        ),
    );
    expect(Number(other.rows[0]?.count)).toBe(49);
  });
});
