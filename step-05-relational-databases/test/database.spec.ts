// Real PostgreSQL tests for the Step 05 migrations, constraints, normalized
// data and seed copy. They run inside the Workers runtime with node-postgres
// against the test database named by DATABASE_URL, never against mocks.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { describeSchema } from "../src/sales";
import { seedCompany, DEMO_ORG_ID } from "../src/seed";
import { connectDatabase, resetSalesDatabase } from "./sales-test-db";

beforeAll(async () => {
  await resetSalesDatabase(env.DATABASE_URL);
});

describe("migrations and schema", () => {
  it("applies all four numbered migrations and records them", async () => {
    const client = connectDatabase(env.DATABASE_URL);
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
      ]);
    } finally {
      await client.end();
    }
  });

  it("ends with the five normalized tables and keeps only flat_sales in staging", async () => {
    const client = connectDatabase(env.DATABASE_URL);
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
    const client = connectDatabase(env.DATABASE_URL);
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
    const client = connectDatabase(env.DATABASE_URL);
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
    const client = connectDatabase(env.DATABASE_URL);
    await client.connect();
    try {
      await expect(
        client.query(
          `INSERT INTO public.customers (org_id, customer_id, name, email, city)
           VALUES ('bad-org', 'C-999', 'Bad Email', 'not-an-email', 'Karachi')`,
        ),
      ).rejects.toMatchObject({ code: "23514" });

      await expect(
        client.query(
          `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
           VALUES ($1, 'ORD-2025-001', 'P-001', 0, 24.99)`,
          [DEMO_ORG_ID],
        ),
      ).rejects.toMatchObject({ code: "23514" });

      // No customer C-001 exists for rogue-company: the foreign key includes
      // org_id, so a row cannot point at the demo company's customer.
      await expect(
        client.query(
          `INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
           VALUES ('rogue-company', 'ORD-ROGUE', 'C-001', '2025-01-01')`,
        ),
      ).rejects.toMatchObject({ code: "23503" });

      // A product belonging only to another company cannot be referenced even
      // when the order_id belongs to the demo company.
      await client.query(
        `INSERT INTO public.categories (org_id, category_id, name)
         VALUES ('rogue-company', 'CAT-X', 'Rogue')`,
      );
      await client.query(
        `INSERT INTO public.products (org_id, product_id, category_id, name, current_price)
         VALUES ('rogue-company', 'P-X', 'CAT-X', 'Rogue Product', 10.00)`,
      );
      await expect(
        client.query(
          `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
           VALUES ($1, 'ORD-2025-001', 'P-X', 1, 10.00)`,
          [DEMO_ORG_ID],
        ),
      ).rejects.toMatchObject({ code: "23503" });
    } finally {
      await client.end();
    }
  });
});

describe("describe_schema metadata", () => {
  it("reads columns, types, nullability and keys for all six tables from PostgreSQL", async () => {
    const client = connectDatabase(env.DATABASE_URL);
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
    const client = connectDatabase(env.DATABASE_URL);
    await client.connect();
    try {
      const counts = await client.query<{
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
      );
      expect(counts.rows[0]).toEqual({
        flat_rows: 49,
        multi_value_rows: 8,
        cities_for_ayesha: 2,
      });
    } finally {
      await client.end();
    }
  });

  it("normalizes to one row per fact and splits multi-product cells", async () => {
    const client = connectDatabase(env.DATABASE_URL);
    await client.connect();
    try {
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
    } finally {
      await client.end();
    }
  });

  it("keeps unit_price on order_items as a deliberate copy", async () => {
    const client = connectDatabase(env.DATABASE_URL);
    await client.connect();
    try {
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
    } finally {
      await client.end();
    }
  });
});

describe("seed script copy", () => {
  it("copies the demo company into another company idempotently", async () => {
    const first = await seedCompany(env.DATABASE_URL, "seed-test-company");
    expect(first).toEqual({
      flatSales: 49,
      customers: 5,
      categories: 3,
      products: 10,
      orders: 49,
      orderItems: 57,
    });

    const second = await seedCompany(env.DATABASE_URL, "seed-test-company");
    expect(second).toEqual(first);

    const client = connectDatabase(env.DATABASE_URL);
    await client.connect();
    try {
      const demo = await client.query<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM staging.flat_sales WHERE org_id = $1",
        [DEMO_ORG_ID],
      );
      expect(Number(demo.rows[0]?.count)).toBe(49);
      const other = await client.query<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM public.orders WHERE org_id = $1",
        ["seed-test-company"],
      );
      expect(Number(other.rows[0]?.count)).toBe(49);
    } finally {
      await client.end();
    }
  });
});
