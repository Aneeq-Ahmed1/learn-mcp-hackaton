// Node-runtime test for the project's own migration runner: it proves the
// runner applies numbered SQL files in order, records them, and skips files
// that are already recorded, against the real test database.
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../scripts/migrate";

try {
  process.loadEnvFile(".dev.vars");
} catch {
  // .dev.vars is optional when DATABASE_URL is already in the environment.
}

const databaseUrl = process.env.DATABASE_URL;

const MIGRATIONS_DIR = fileURLToPath(
  new URL("../db/migrations/", import.meta.url).href,
);

describe("migration runner", () => {
  beforeAll(async () => {
    if (!databaseUrl) {
      throw new Error(
        "DATABASE_URL is required for the real-database migration runner test. Set it in step-06-neon-production/.dev.vars.",
      );
    }
    const client = new Client({ connectionString: databaseUrl });
    client.on("error", (error) => {
      const code = (error as unknown as { code?: unknown }).code;
      console.error(
        `Postgres test client error (${typeof code === "string" ? code : "unknown"}).`,
      );
    });
    await client.connect();
    try {
      await client.query("DROP SCHEMA IF EXISTS staging CASCADE");
      await client.query(
        "DROP TABLE IF EXISTS public.order_items, public.orders, public.products, public.categories, public.customers, public.schema_migrations CASCADE",
      );
    } finally {
      await client.end();
    }
  });

  it("applies all migrations once and skips them on a second run", async () => {
    const first = await runMigrations(databaseUrl!, MIGRATIONS_DIR);
    expect(first.applied).toEqual([
      "0001_flat_sales.sql",
      "0002_first_normal_form.sql",
      "0003_second_normal_form.sql",
      "0004_third_normal_form.sql",
      "0005_row_level_security.sql",
    ]);
    expect(first.skipped).toEqual([]);

    const second = await runMigrations(databaseUrl!, MIGRATIONS_DIR);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual(first.applied);

    const client = new Client({ connectionString: databaseUrl });
    await client.connect();
    try {
      const recorded = await client.query<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM public.schema_migrations",
      );
      expect(Number(recorded.rows[0]?.count)).toBe(5);
      const tables = await client.query<{ table_name: string }>(
        `SELECT table_name
         FROM information_schema.tables
         WHERE table_schema = 'public'
           AND table_name IN ('customers', 'categories', 'products', 'orders', 'order_items')
         ORDER BY table_name`,
      );
      expect(tables.rows.map((row) => row.table_name)).toEqual([
        "categories",
        "customers",
        "order_items",
        "orders",
        "products",
      ]);
    } finally {
      await client.end();
    }
  });
});
