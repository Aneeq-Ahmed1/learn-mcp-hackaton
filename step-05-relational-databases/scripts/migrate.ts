// Applies the numbered SQL files in db/migrations/ in order and records each
// one in public.schema_migrations, so every database ends up with the same
// schema and no migration runs twice.
//
// Run from the step folder:
//   npm run migrate
//
// It reads DATABASE_URL from .dev.vars (or the process environment, which
// overrides .dev.vars when set). Never print or commit the connection string.
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "pg";
import { databaseUrlFrom } from "../src/db.ts";

const MIGRATIONS_DIR = fileURLToPath(
  new URL("../db/migrations/", import.meta.url).href,
);

export type MigrationResult = {
  applied: string[];
  skipped: string[];
};

async function connect(connectionString: string): Promise<Client> {
  const client = new Client({ connectionString });
  client.on("error", (error) => {
    const code = (error as unknown as { code?: unknown }).code;
    console.error(
      `Postgres client error (${typeof code === "string" ? code : "unknown"}).`,
    );
  });
  await client.connect();
  return client;
}

export async function runMigrations(
  connectionString: string,
  migrationsDir = MIGRATIONS_DIR,
): Promise<MigrationResult> {
  const entries = await readdir(migrationsDir, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile() && /^\d{4}_.*\.sql$/.test(entry.name))
    .map((entry) => entry.name)
    .sort();

  if (files.length === 0) {
    throw new Error(`No numbered migration files found in ${migrationsDir}.`);
  }

  const client = await connect(connectionString);
  const result: MigrationResult = { applied: [], skipped: [] };
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        filename text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    for (const filename of files) {
      const recorded = await client.query(
        "SELECT 1 FROM public.schema_migrations WHERE filename = $1",
        [filename],
      );
      if ((recorded.rowCount ?? 0) > 0) {
        result.skipped.push(filename);
        continue;
      }

      const sql = await readFile(`${migrationsDir}/${filename}`, "utf8");
      try {
        await client.query("BEGIN");
        await client.query(sql);
        await client.query(
          "INSERT INTO public.schema_migrations (filename) VALUES ($1)",
          [filename],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        const rawCode = (error as unknown as { code?: unknown } | null)?.code;
        const code = typeof rawCode === "string" ? rawCode : "migration error";
        throw new Error(`Migration ${filename} failed (${code}).`, {
          cause: error,
        });
      }
      result.applied.push(filename);
      console.log(`Applied ${filename}`);
    }
  } finally {
    await client.end().catch(() => undefined);
  }

  for (const filename of result.skipped) {
    console.log(`Already applied ${filename}`);
  }
  console.log(
    `Migrations complete: ${result.applied.length} applied, ${result.skipped.length} already applied.`,
  );
  return result;
}

async function main(): Promise<void> {
  const databaseUrl = databaseUrlFrom(process.env.DATABASE_URL);
  await runMigrations(databaseUrl);
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
