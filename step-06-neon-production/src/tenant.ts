import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { setTransactionTenant, withPgClient } from "./db";

// The company and user come only from the verified access token (resolved by
// the Worker before the MCP server factory runs), never from tool arguments.
export type TenantContext = {
  userId: string;
  orgId: string;
  role: string;
};

// Run one tool call inside a transaction scoped to the caller's company.
// Hyperdrive supplies the pooled connection string; the connector role has no
// BYPASSRLS, and forced row-level security filters every business table by
// app.tenant_id. set_config is transaction-local, so the next request that
// reuses the connection starts with no company and sees nothing.
export async function forTenant<T>(
  ctx: TenantContext,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  if (ctx.orgId.length === 0) {
    throw new Error("A verified company is required for tenant-scoped work.");
  }

  return withPgClient(env.HYPERDRIVE.connectionString, async (client) => {
    await client.query("BEGIN");
    try {
      await setTransactionTenant(client, ctx.orgId);
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  });
}
