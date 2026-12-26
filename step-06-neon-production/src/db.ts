import { Client } from "pg";

// Validate the Neon connection string without ever echoing its value into an
// error message (it carries the database password). Scripts and tests use the
// owner role's connection string from .dev.vars; the deployed Worker reaches
// Postgres only through its HYPERDRIVE binding as the connector role.
export function databaseUrlFrom(raw: string | undefined): string {
	if (!raw) {
		throw new Error(
			"DATABASE_URL is not configured. Set the owner role's connection string in .dev.vars for migrations, seeding and tests.",
		);
	}
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new Error(
			"DATABASE_URL is not a valid postgres connection string.",
		);
	}
	if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
		throw new Error(
			"DATABASE_URL must use the postgres:// or postgresql:// scheme.",
		);
	}
	return raw;
}

// A safe, short error code for a tool's recoverable error message. It never
// echoes a driver message that could contain connection details.
export function safeDatabaseErrorCode(error: unknown): string {
	const code = (error as { code?: unknown } | null)?.code;
	return typeof code === "string" ? code : "database unavailable";
}

// Set the company for the current transaction only. `true` (is_local) means
// the setting disappears at COMMIT or ROLLBACK, so a pooled connection never
// carries one request's company into the next (book lesson 19.9).
export async function setTransactionTenant(
	client: Pick<Client, "query">,
	orgId: string,
): Promise<void> {
	await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
}

// Every Client gets an error listener before it connects, because a dropped
// connection emits an "error" event that would otherwise crash the request as
// an unhandled error. The log names only a safe error code or message.
export async function withPgClient<T>(
	connectionString: string,
	work: (client: Client) => Promise<T>,
): Promise<T> {
	const client = new Client({ connectionString });
	client.on("error", (error) => {
		const code = (error as unknown as { code?: unknown }).code;
		console.error(
			`Postgres client error (${typeof code === "string" ? code : "unknown"}).`,
		);
	});
	await client.connect();
	try {
		return await work(client);
	} finally {
		try {
			await client.end();
		} catch {
			// The connection may already be closed after an earlier failure.
		}
	}
}
