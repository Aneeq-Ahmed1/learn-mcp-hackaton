// Copies the sample sales data from the demo company into the learner's own
// company, so the signed-in account sees data through the MCP tools. It copies
// both the flat staging table (for compare_designs) and the normalized tables.
//
// Find your company's org ID after signing in to this step's server, then run
// from the step folder:
//   npm run seed -- --org-id <your-company-org-id>
//
// It reads DATABASE_URL from .dev.vars (or the process environment). Never
// print or commit the connection string.
import { pathToFileURL } from "node:url";
import { databaseUrlFrom } from "../src/db.ts";
import { DEMO_ORG_ID, seedCompany } from "../src/seed.ts";

function orgIdFromArgs(argv: string[]): string {
  const index = argv.indexOf("--org-id");
  const value = index >= 0 ? argv[index + 1] : undefined;
  if (!value || value.trim().length === 0) {
    throw new Error(
      "Pass your company's org ID: npm run seed -- --org-id <your-company-org-id>",
    );
  }
  const orgId = value.trim();
  if (orgId === DEMO_ORG_ID) {
    throw new Error(
      "That is the demo company's org ID. Pass your own company's org ID so your signed-in account sees the copied data.",
    );
  }
  return orgId;
}

async function main(): Promise<void> {
  const databaseUrl = databaseUrlFrom(process.env.DATABASE_URL);
  const orgId = orgIdFromArgs(process.argv.slice(2));
  const counts = await seedCompany(databaseUrl, orgId);
  console.log(
    `Seeded company data into the requested org: ${counts.flatSales} flat rows, ${counts.customers} customers, ${counts.categories} categories, ${counts.products} products, ${counts.orders} orders, ${counts.orderItems} order items.`,
  );
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
