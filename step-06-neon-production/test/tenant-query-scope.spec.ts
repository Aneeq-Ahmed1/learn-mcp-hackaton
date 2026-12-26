// Static query-level tenant-scope check. It runs without a database, proves
// every business SQL statement in the server's query module and seed script
// filters by org_id = $1, and proves the check catches a planted query that
// omits its org_id filter.
import { describe, expect, it } from "vitest";
import salesSource from "../src/sales.ts?raw";
import seedSource from "../src/seed.ts?raw";
import { businessSqlStatements } from "../src/sales";
import {
  extractTemplateLiterals,
  findTenantScopeViolations,
  findUnscopedBusinessQueries,
  referencesBusinessTable,
} from "./tenant-query-check";

describe("tenant-scope query check", () => {
  it("passes every registered business query in src/sales.ts", () => {
    const statements = businessSqlStatements();
    expect(statements.length).toBeGreaterThanOrEqual(26);
    for (const statement of statements) {
      expect(
        findTenantScopeViolations(statement.sql, statement.name),
        `${statement.name} must filter by org_id = $1`,
      ).toEqual([]);
    }
  });

  it("finds every business SQL statement in the source text and passes them", () => {
    const salesSql = extractTemplateLiterals(salesSource).filter(
      referencesBusinessTable,
    );
    expect(salesSql.length).toBe(businessSqlStatements().length);
    expect(findUnscopedBusinessQueries(salesSource, "src/sales.ts")).toEqual(
      [],
    );
    expect(findUnscopedBusinessQueries(seedSource, "src/seed.ts")).toEqual([]);
  });

  it("catches a planted query with no org_id in its WHERE clause", () => {
    const planted = `
      SELECT o.order_id, c.name AS customer_name
      FROM public.orders o
      JOIN public.customers c
        ON c.org_id = o.org_id AND c.customer_id = o.customer_id
      WHERE o.customer_id = $2
    `;
    expect(findTenantScopeViolations(planted, "planted.missingOrgFilter")).toEqual([
      "planted.missingOrgFilter: business query is missing an org_id = $1 predicate in WHERE",
    ]);
  });

  it("catches a planted query that only mentions org_id in SELECT", () => {
    const planted = `
      SELECT org_id, order_id
      FROM public.orders
      ORDER BY order_id
    `;
    expect(findTenantScopeViolations(planted, "planted.orgIdNotInWhere")).toEqual([
      "planted.orgIdNotInWhere: business query is missing an org_id = $1 predicate in WHERE",
    ]);
  });

  it("catches a planted INSERT that omits org_id or the tenant parameter", () => {
    const planted = `
      INSERT INTO public.customers (customer_id, name, email, city)
      VALUES ('C-999', 'Missing Org', 'missing@example.com', 'Lahore')
    `;
    const violations = findTenantScopeViolations(planted, "planted.insert");
    expect(violations).toContain(
      "planted.insert: INSERT into public.customers does not write the org_id column",
    );
    expect(violations).toContain(
      "planted.insert: INSERT into public.customers does not use the $1 tenant parameter",
    );
  });

  it("ignores catalog metadata queries and SQL inside comments", () => {
    const catalog = `
      SELECT n.nspname AS schema_name
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname IN ('public', 'staging')
    `;
    expect(referencesBusinessTable(catalog)).toBe(false);
    expect(findTenantScopeViolations(catalog, "describe_schema")).toEqual([]);

    const source = `
      // A comment can mention \`SELECT * FROM public.orders\` safely.
      /* Another comment: FROM public.customers */
      const ok = \`SELECT COUNT(*)::int AS count FROM public.orders WHERE org_id = $1\`;
    `;
    expect(findUnscopedBusinessQueries(source, "comments.ts")).toEqual([]);
  });
});
