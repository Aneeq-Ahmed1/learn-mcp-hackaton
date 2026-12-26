// Static query-level tenant-scope check. Row-level security hides another
// company's rows even when a tool query forgets `WHERE org_id = $1`, so the
// data matrix cannot catch that mistake. This check reads the SQL statements
// themselves and fails when a business query has no org_id predicate (or an
// INSERT does not write org_id from the $1 tenant parameter).

const BUSINESS_TABLE_REF =
  /\b(?:FROM|JOIN|INTO|UPDATE)\s+(?:public|staging)\.[a-z_][a-z0-9_]*\b/i;
const WHERE_WITH_ORG = /\bWHERE\b[\s\S]*?\borg_id\s*=\s*\$1\b/i;
const INSERT_TARGET =
  /\bINSERT\s+INTO\s+((?:public|staging)\.[a-z_][a-z0-9_]*)\s*\(([^)]*)\)/i;

export function referencesBusinessTable(sql: string): boolean {
  return BUSINESS_TABLE_REF.test(stripSqlComments(sql));
}

function stripSqlComments(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .trim();
}

// Return the tenant-scope problems in one SQL statement. A statement that does
// not touch a business table (for example describe_schema's catalog queries)
// has no violations.
export function findTenantScopeViolations(
  sql: string,
  name = "query",
): string[] {
  const cleaned = stripSqlComments(sql);
  if (!BUSINESS_TABLE_REF.test(cleaned)) return [];

  const violations: string[] = [];
  const insert = INSERT_TARGET.exec(cleaned);

  // A plain INSERT ... VALUES does not read rows; everything else (SELECT,
  // UPDATE, DELETE, and INSERT ... SELECT reading products) must filter by the
  // transaction's company parameter in a WHERE clause.
  const scansRows =
    /\b(?:SELECT|UPDATE|DELETE)\b/i.test(cleaned) ||
    (insert !== null && /\bSELECT\b/i.test(cleaned));
  if (scansRows && !WHERE_WITH_ORG.test(cleaned)) {
    violations.push(
      `${name}: business query is missing an org_id = $1 predicate in WHERE`,
    );
  }

  if (insert) {
    const columns = insert[2]
      .split(",")
      .map((column) => column.trim().toLowerCase());
    if (!columns.includes("org_id")) {
      violations.push(
        `${name}: INSERT into ${insert[1]} does not write the org_id column`,
      );
    }
    if (!/\$1\b/.test(cleaned)) {
      violations.push(
        `${name}: INSERT into ${insert[1]} does not use the $1 tenant parameter`,
      );
    }
  }

  return violations;
}

// Pull out the backtick template literals from a TypeScript source file,
// skipping comments and quoted strings so documentation can mention SQL
// freely. The bootcamp's SQL uses plain template literals (no nested
// interpolation), so every query string is returned intact.
export function extractTemplateLiterals(source: string): string[] {
  const literals: string[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (
        i < source.length &&
        !(source[i] === "*" && source[i + 1] === "/")
      ) {
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i += 1;
      while (i < source.length) {
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "`") {
      let j = i + 1;
      let current = "";
      while (j < source.length) {
        if (source[j] === "\\") {
          current += source[j] + (source[j + 1] ?? "");
          j += 2;
          continue;
        }
        if (source[j] === "`") break;
        current += source[j];
        j += 1;
      }
      literals.push(current);
      i = j + 1;
      continue;
    }
    i += 1;
  }
  return literals;
}

// Validate every backtick SQL statement in a source file that references a
// business table.
export function findUnscopedBusinessQueries(
  source: string,
  filename = "source",
): string[] {
  const violations: string[] = [];
  let queryNumber = 0;
  for (const literal of extractTemplateLiterals(source)) {
    if (!referencesBusinessTable(literal)) continue;
    queryNumber += 1;
    violations.push(
      ...findTenantScopeViolations(literal, `${filename} query ${queryNumber}`),
    );
  }
  return violations;
}
