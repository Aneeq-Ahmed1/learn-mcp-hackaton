// Shared real-database setup for the Workers-runtime tests. It connects with
// node-postgres to the database named by the test-only owner connection string
// (from .dev.vars, passed by vitest.config.ts), drops the business schema, and
// applies every SQL migration in order. There are no mocks: the tools and
// constraints run against PostgreSQL itself.
import { env as workerEnv } from "cloudflare:workers";
import { Client } from "pg";
import { setTransactionTenant } from "../src/db";
import flatSalesSql from "../db/migrations/0001_flat_sales.sql?raw";
import firstNormalFormSql from "../db/migrations/0002_first_normal_form.sql?raw";
import secondNormalFormSql from "../db/migrations/0003_second_normal_form.sql?raw";
import thirdNormalFormSql from "../db/migrations/0004_third_normal_form.sql?raw";
import rowLevelSecuritySql from "../db/migrations/0005_row_level_security.sql?raw";

export const MIGRATION_FILES = [
  ["0001_flat_sales.sql", flatSalesSql],
  ["0002_first_normal_form.sql", firstNormalFormSql],
  ["0003_second_normal_form.sql", secondNormalFormSql],
  ["0004_third_normal_form.sql", thirdNormalFormSql],
  ["0005_row_level_security.sql", rowLevelSecuritySql],
] as const;

// Test-only owner connection string for schema reset, migrations and seeding.
// The Worker under test reaches Postgres only through HYPERDRIVE as the
// connector role, so its Env has no DATABASE_URL binding.
export function ownerDatabaseUrl(): string {
  const raw = (workerEnv as unknown as { TEST_DATABASE_URL?: unknown })
    .TEST_DATABASE_URL;
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error(
      "TEST_DATABASE_URL is not configured. Set DATABASE_URL (the owner role's dev-branch connection string) in step-06-neon-production/.dev.vars.",
    );
  }
  return raw;
}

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

// Run test setup or assertions as one company inside a transaction, with the
// same transaction-local tenant setting the Worker uses.
export async function withTenantClient<T>(
  connectionString: string,
  orgId: string,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  const client = connectDatabase(connectionString);
  await client.connect();
  try {
    await client.query("BEGIN");
    await setTransactionTenant(client, orgId);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end().catch(() => undefined);
  }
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
