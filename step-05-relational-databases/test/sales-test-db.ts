// Shared real-database setup for the Workers-runtime tests. It connects with
// node-postgres to the database named by the Worker's DATABASE_URL binding
// (the test branch in .dev.vars), drops the business schema, and applies every
// SQL migration in order. There are no mocks: the tools and constraints run
// against PostgreSQL itself.
import { Client } from "pg";
import flatSalesSql from "../db/migrations/0001_flat_sales.sql?raw";
import firstNormalFormSql from "../db/migrations/0002_first_normal_form.sql?raw";
import secondNormalFormSql from "../db/migrations/0003_second_normal_form.sql?raw";
import thirdNormalFormSql from "../db/migrations/0004_third_normal_form.sql?raw";

export const MIGRATION_FILES = [
  ["0001_flat_sales.sql", flatSalesSql],
  ["0002_first_normal_form.sql", firstNormalFormSql],
  ["0003_second_normal_form.sql", secondNormalFormSql],
  ["0004_third_normal_form.sql", thirdNormalFormSql],
] as const;

export function connectDatabase(connectionString: string): Client {
  const client = new Client({ connectionString });
  client.on("error", (error) => {
    const code = (error as unknown as { code?: unknown }).code;
    console.error(
      `Postgres test client error (${typeof code === "string" ? code : "unknown"}).`,
    );
  });
  return client;
}

export async function resetSalesDatabase(
  connectionString: string,
): Promise<void> {
  const client = connectDatabase(connectionString);
  await client.connect();
  try {
    await client.query("DROP SCHEMA IF EXISTS staging CASCADE");
    await client.query(
      "DROP TABLE IF EXISTS public.order_items, public.orders, public.products, public.categories, public.customers, public.schema_migrations CASCADE",
    );
    await client.query(`
      CREATE TABLE public.schema_migrations (
        filename text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    for (const [filename, sql] of MIGRATION_FILES) {
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          "INSERT INTO public.schema_migrations (filename) VALUES ($1)",
          [filename],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
  } finally {
    await client.end().catch(() => undefined);
  }
}
