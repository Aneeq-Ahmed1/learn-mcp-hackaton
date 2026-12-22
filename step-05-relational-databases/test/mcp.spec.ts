import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import migrationSql from "../migrations/0001_better-auth.sql?raw";
import rateLimitSql from "../migrations/0002_rate-limit.sql?raw";
import worker from "../src/index";
import { createAuth } from "../src/auth";
import { seedCompany } from "../src/seed";
import { BUSINESS_QUESTIONS } from "../src/sales";
import { resetSalesDatabase } from "./sales-test-db";

// The MCP endpoint the Worker exposes. Every test goes through the real default
// export and its env, so routing, token verification, the membership lookup,
// the per-request McpServer factory and the Neon Postgres tools all run as in
// production.
const BASE_URL = "https://example.workers.dev";
const MCP_URL = `${BASE_URL}/mcp`;
const RESOURCE_METADATA_URL = `${BASE_URL}/.well-known/oauth-protected-resource/mcp`;
const SECRET = "test-only-secret-with-at-least-32-chars";
const CIMD_SECRET = "test-only-cimd-resolver-secret-32-chars";
const CIMD_URL = "https://resolver.example/resolve";
const CALLBACK = "https://client.example/callback";
const CLIENT_NAME = "Stockroom test client";
const PASSWORD = "correct-horse-battery-staple";
const ACCEPT = "application/json, text/event-stream";
const HOST = "example.workers.dev";

type SalesRow = Record<string, string | number | null>;

type SchemaTable = {
  schema: string;
  name: string;
  columns: Array<{
    name: string;
    dataType: string;
    nullable: boolean;
    defaultValue: string | null;
  }>;
  primaryKey: string[];
  uniqueConstraints: string[][];
  foreignKeys: Array<{
    columns: string[];
    referencesTable: string;
    referencesColumns: string[];
  }>;
};

type JsonSchema = {
  type?: string;
  properties?: Record<string, Record<string, unknown>>;
  required?: string[];
  additionalProperties?: boolean;
};

type SecurityScheme = {
  type: string;
  scopes?: string[];
};

type Tool = {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: JsonSchema;
  outputSchema?: JsonSchema;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  securitySchemes?: SecurityScheme[];
  _meta?: Record<string, unknown>;
};

type Structured = {
  count?: number;
  tables?: SchemaTable[];
  question?: string;
  rows?: SalesRow[];
  matches?: boolean;
  flat?: SalesRow[];
  normalized?: SalesRow[];
  differences?: string[];
  anomalies?: string[];
  members?: Array<{
    userId: string;
    name: string;
    email: string;
    role: string;
  }>;
};

type JsonRpcResult = {
  content?: Array<{ type: string; text: string }>;
  structuredContent?: Structured;
  isError?: boolean;
  tools?: Tool[];
  _meta?: Record<string, unknown>;
};

type JsonRpcReply = {
  jsonrpc: "2.0";
  id?: number | null;
  result?: JsonRpcResult;
  error?: { code: number; message: string };
};

type Reply = { status: number; body: JsonRpcReply; headers: Headers };

type RpcOptions = {
  token?: string;
  omitAuth?: boolean;
};

type AuthUser = {
  email: string;
  password: string;
  cookie: string;
  userId: string;
};

type Caller = AuthUser & {
  token: string;
  orgId: string;
};

let clientId: string;
let owner: Caller;
let member: Caller;
let admin: Caller;
let labelCounter = 0;
let flowCounter = 0;
let ipCounter = 0;

function testEnv(overrides: Partial<Env> = {}): Env {
  return {
    AUTH_DB: env.AUTH_DB,
    DATABASE_URL: env.DATABASE_URL,
    BETTER_AUTH_URL: BASE_URL,
    BETTER_AUTH_SECRET: SECRET,
    CIMD_RESOLVER_URL: CIMD_URL,
    CIMD_RESOLVER_SECRET: CIMD_SECRET,
    ...overrides,
  };
}

function nextIp(): string {
  ipCounter += 1;
  return `10.${(ipCounter >> 16) & 255}.${(ipCounter >> 8) & 255}.${
    ipCounter & 255
  }`;
}

async function call(
  path: string,
  init: RequestInit<IncomingRequestCfProperties> = {},
) {
  const headers = new Headers(init.headers);
  if (!headers.has("cf-connecting-ip")) {
    headers.set("cf-connecting-ip", nextIp());
  }
  return worker.fetch(
    new Request(`${BASE_URL}${path}`, { ...init, headers }),
    testEnv(),
    createExecutionContext(),
  );
}

function postForm(
  path: string,
  fields: Record<string, string>,
  cookie?: string,
  extraHeaders: Record<string, string> = {},
) {
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    accept: "text/html",
    origin: BASE_URL,
    ...extraHeaders,
  };
  if (cookie) headers.cookie = cookie;
  return call(path, {
    method: "POST",
    headers,
    body: new URLSearchParams(fields).toString(),
  });
}

function jsonPost(path: string, body: unknown, cookie?: string) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
    origin: BASE_URL,
  };
  if (cookie) headers.cookie = cookie;
  return call(path, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

function locationOf(response: Response): URL {
  const value = response.headers.get("location");
  if (!value) throw new Error("expected a Location header");
  return new URL(value, BASE_URL);
}

function cookieOf(response: Response): string {
  const cookie = response.headers
    .getSetCookie()
    .find((entry) => entry.includes(".session_token="))
    ?.split(";")[0];
  if (!cookie) throw new Error("expected a session cookie");
  return cookie;
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeJwtPayload(token: string): Record<string, unknown> {
  const part = token.split(".")[1];
  if (!part) throw new Error("expected a JWT");
  const base64 = part.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
  return JSON.parse(atob(padded)) as Record<string, unknown>;
}

async function newUser(label: string): Promise<AuthUser> {
  labelCounter += 1;
  const email = `${label}-${labelCounter}@example.com`;
  const signUp = await jsonPost("/api/auth/sign-up/email", {
    name: `${label} learner`,
    email,
    password: PASSWORD,
  });
  expect(signUp.status).toBe(200);
  const signIn = await jsonPost("/api/auth/sign-in/email", {
    email,
    password: PASSWORD,
  });
  expect(signIn.status).toBe(200);
  const body = (await signIn.json()) as { user?: { id?: string } };
  if (!body.user?.id) throw new Error("sign-in returned no user ID");
  return {
    email,
    password: PASSWORD,
    cookie: cookieOf(signIn),
    userId: body.user.id,
  };
}

async function authorizeFor(state: string) {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: CALLBACK,
    response_type: "code",
    code_challenge: base64url(new Uint8Array(digest)),
    code_challenge_method: "S256",
    state,
    resource: MCP_URL,
  });
  const response = await call(`/api/auth/oauth2/authorize?${params}`, {
    headers: { accept: "text/html" },
  });
  const loginUrl = locationOf(response);
  expect(loginUrl.pathname).toBe("/login");
  return { signedQuery: loginUrl.search.slice(1), verifier };
}

function redeemCode(code: string, verifier: string) {
  return call("/api/auth/oauth2/token", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
      origin: BASE_URL,
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: CALLBACK,
      client_id: clientId,
      code_verifier: verifier,
    }).toString(),
  });
}

async function mintAccessToken(
  user: Pick<AuthUser, "email" | "password">,
  options: { organizationId?: string; companyName?: string } = {},
): Promise<{ token: string; claims: Record<string, unknown> }> {
  flowCounter += 1;
  const { signedQuery, verifier } = await authorizeFor(`mcp-state-${flowCounter}`);
  const login = await postForm("/login", {
    email: user.email,
    password: user.password,
    oauth_query: signedQuery,
  });
  expect(login.status).toBe(302);
  const sessionCookie = cookieOf(login);
  const selectUrl = locationOf(login);
  expect(selectUrl.pathname).toBe("/select-company");

  const selectFields: Record<string, string> = {
    oauth_query: selectUrl.search.slice(1),
  };
  if (options.organizationId) {
    selectFields.organization_id = options.organizationId;
  } else {
    labelCounter += 1;
    selectFields.name = options.companyName ?? `Test Company ${labelCounter}`;
  }
  const select = await postForm("/select-company", selectFields, sessionCookie);
  expect(select.status).toBe(302);
  const consentUrl = locationOf(select);
  expect(consentUrl.pathname).toBe("/consent");

  const consent = await postForm(
    "/consent",
    { oauth_query: consentUrl.search.slice(1), decision: "allow" },
    sessionCookie,
  );
  expect(consent.status).toBe(302);
  const callback = locationOf(consent);
  expect(`${callback.origin}${callback.pathname}`).toBe(CALLBACK);
  const code = callback.searchParams.get("code");
  if (!code) throw new Error("no authorization code");

  const tokenResponse = await redeemCode(code, verifier);
  expect(tokenResponse.status).toBe(200);
  const tokens = (await tokenResponse.json()) as { access_token: string };
  return {
    token: tokens.access_token,
    claims: decodeJwtPayload(tokens.access_token),
  };
}

async function addMember(
  userId: string,
  organizationId: string,
  role: string,
): Promise<void> {
  await env.AUTH_DB.prepare(
    "insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, ?, ?)",
  )
    .bind(crypto.randomUUID(), organizationId, userId, role, new Date().toISOString())
    .run();
}

async function createCaller(label: string, companyName: string): Promise<Caller> {
  const user = await newUser(label);
  const { token, claims } = await mintAccessToken(user, { companyName });
  const orgId = typeof claims.org_id === "string" ? claims.org_id : "";
  if (!orgId) throw new Error("the access token did not carry org_id");
  return { ...user, token, orgId };
}

async function addUserToOrg(
  label: string,
  organizationId: string,
  role: string,
): Promise<Caller> {
  const user = await newUser(label);
  await addMember(user.userId, organizationId, role);
  const { token, claims } = await mintAccessToken(user, { organizationId });
  const orgId = typeof claims.org_id === "string" ? claims.org_id : "";
  expect(orgId).toBe(organizationId);
  return { ...user, token, orgId };
}

async function mintCustomToken(
  overrides: Record<string, unknown>,
  options: { remove?: string[]; from?: string } = {},
): Promise<string> {
  const claims = { ...decodeJwtPayload(options.from ?? owner.token) };
  for (const key of options.remove ?? []) delete claims[key];
  Object.assign(claims, overrides);
  const auth = createAuth(testEnv());
  const result = (await auth.api.signJWT({
    body: { payload: claims },
  })) as { token: string };
  return result.token;
}

let nextRequestId = 1;

async function rpc(
  method: string,
  params: Record<string, unknown>,
  options: RpcOptions = {},
): Promise<Reply> {
  const id = nextRequestId++;
  const meta =
    typeof params._meta === "object" &&
    params._meta !== null &&
    !Array.isArray(params._meta)
      ? (params._meta as Record<string, unknown>)
      : {};
  const methodParams: Record<string, unknown> = {
    ...params,
    _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {},
      ...meta,
    },
  };

  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: ACCEPT,
    host: HOST,
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
  };
  if (!options.omitAuth) {
    headers.authorization = `Bearer ${options.token ?? owner.token}`;
  }
  const nameField =
    method === "tools/call" || method === "prompts/get"
      ? "name"
      : method === "resources/read"
        ? "uri"
        : undefined;
  if (nameField) {
    const value = methodParams[nameField];
    if (typeof value === "string") headers["mcp-name"] = value;
  }

  const response = await worker.fetch(
    new Request(MCP_URL, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params: methodParams }),
    }),
    testEnv(),
    createExecutionContext(),
  );

  const text = await response.text();
  const contentType = response.headers.get("content-type") ?? "";
  const payload = contentType.includes("text/event-stream")
    ? text
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.replace(/^data:\s?/, ""))
        .join("\n")
    : text;

  if (payload.trim() === "") {
    throw new Error(
      `Empty JSON-RPC body (status ${response.status}, content-type "${contentType}")`,
    );
  }

  return {
    status: response.status,
    body: JSON.parse(payload) as JsonRpcReply,
    headers: response.headers,
  };
}

function callTool(
  name: string,
  args: Record<string, unknown> = {},
  options: RpcOptions = {},
): Promise<Reply> {
  return rpc("tools/call", { name, arguments: args }, options);
}

async function listTools(options: RpcOptions = {}): Promise<Tool[]> {
  const { body } = await rpc("tools/list", {}, options);
  const tools = body.result?.tools;
  if (!tools) throw new Error("tools/list returned no tools");
  return tools;
}

function toolMap(tools: Tool[]): Record<string, Tool> {
  return Object.fromEntries(tools.map((tool) => [tool.name, tool]));
}

function textOf(reply: Reply): string {
  return reply.body.result?.content?.[0]?.text ?? "";
}

function toolAuthChallengeOf(reply: Reply): string {
  const challenges = reply.body.result?._meta?.["mcp/www_authenticate"];
  expect(Array.isArray(challenges)).toBe(true);
  expect(challenges).toHaveLength(1);
  const challenge = (challenges as unknown[])[0];
  expect(typeof challenge).toBe("string");
  return challenge as string;
}

function rowsOf(reply: Reply): SalesRow[] {
  const rows = reply.body.result?.structuredContent?.rows;
  if (!rows) throw new Error("expected structuredContent.rows in the tool result");
  return rows;
}

beforeAll(async () => {
  await env.AUTH_DB.exec(migrationSql);
  await env.AUTH_DB.exec(rateLimitSql);
  await resetSalesDatabase(env.DATABASE_URL);

  const bootstrap = await newUser("bootstrap");
  const createClient = await call("/api/auth/oauth2/create-client", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      origin: BASE_URL,
      cookie: bootstrap.cookie,
    },
    body: JSON.stringify({
      client_name: CLIENT_NAME,
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(createClient.status).toBe(201);
  const created = (await createClient.json()) as { client_id: string };
  clientId = created.client_id;

  owner = await createCaller("owner", "Owner Trading");
  member = await addUserToOrg("member", owner.orgId, "member");
  admin = await addUserToOrg("admin", owner.orgId, "admin");
  await seedCompany(env.DATABASE_URL, owner.orgId);
});

beforeEach(async () => {
  await env.AUTH_DB.prepare("DELETE FROM rateLimit").run();
});

describe("protocol surface", () => {
  it("exposes the three sales tools and the company members tool", async () => {
    const tools = await listTools();

    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "answer_business_question",
      "compare_designs",
      "describe_schema",
      "list_company_members",
    ]);
  });

  it("declares OAuth for every tool at the top level and in _meta", async () => {
    const expected = [{ type: "oauth2", scopes: [] }];
    for (const tool of await listTools()) {
      expect(tool.securitySchemes).toEqual(expected);
      expect(tool._meta?.securitySchemes).toEqual(expected);
    }
  });

  it("removes the Step 04 KV notes tools", async () => {
    const names = (await listTools()).map((tool) => tool.name);
    for (const oldName of [
      "list_notes",
      "get_note",
      "create_note",
      "delete_note",
    ]) {
      expect(names).not.toContain(oldName);
    }
  });

  it("advertises an object input and output schema for every tool", async () => {
    for (const tool of await listTools()) {
      expect(tool.inputSchema?.type).toBe("object");
      expect(tool.outputSchema?.type).toBe("object");
      expect(tool.description?.length).toBeGreaterThan(20);
    }
  });

  it("advertises the ten fixed business questions and never a SQL field", async () => {
    const tools = toolMap(await listTools());
    for (const name of ["answer_business_question", "compare_designs"]) {
      const question = tools[name].inputSchema?.properties?.question;
      expect(question?.enum).toEqual([...BUSINESS_QUESTIONS]);
      expect(BUSINESS_QUESTIONS).toHaveLength(10);
      expect(tools[name].inputSchema?.properties?.sql).toBeUndefined();
      expect(tools[name].inputSchema?.required).toEqual(["question"]);
    }
    expect(tools.describe_schema.inputSchema?.properties).toEqual({});
    expect(tools.describe_schema.inputSchema?.required).toBeUndefined();
  });

  it("advertises the expected output fields", async () => {
    const tools = toolMap(await listTools());
    expect(tools.describe_schema.outputSchema?.required).toEqual([
      "tables",
      "count",
    ]);
    expect(tools.answer_business_question.outputSchema?.required).toEqual([
      "question",
      "rows",
      "count",
    ]);
    expect(tools.compare_designs.outputSchema?.required).toEqual([
      "question",
      "matches",
      "flat",
      "normalized",
      "differences",
      "anomalies",
    ]);
    expect(tools.list_company_members.outputSchema?.required).toEqual([
      "members",
      "count",
    ]);
  });

  it("marks every tool read-only", async () => {
    for (const tool of await listTools()) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.openWorldHint).toBe(false);
    }
  });

  it("returns schema-validation failures as recoverable tool errors", async () => {
    const missing = await callTool("answer_business_question", {});
    expect(missing.body.result?.isError).toBe(true);
    expect(textOf(missing)).toContain("Input validation error");

    const unknown = await callTool("answer_business_question", {
      question: "drop_table",
    });
    expect(unknown.body.result?.isError).toBe(true);
    expect(textOf(unknown)).toContain("Input validation error");

    const sql = await callTool("answer_business_question", {
      question: "monthly_revenue",
      sql: "SELECT * FROM staging.flat_sales",
    });
    expect(sql.body.result?.isError).toBe(true);
    expect(textOf(sql)).toContain("Input validation error");

    const compareSql = await callTool("compare_designs", {
      question: "top_products",
      sql: "DROP TABLE public.orders",
    });
    expect(compareSql.body.result?.isError).toBe(true);
    expect(textOf(compareSql)).toContain("Input validation error");

    const extra = await callTool("describe_schema", { table: "orders" });
    expect(extra.body.result?.isError).toBe(true);
    expect(textOf(extra)).toContain("Input validation error");
  });
});

describe("describe_schema", () => {
  it("returns all six tables with columns and keys but no customer rows", async () => {
    const reply = await callTool("describe_schema", {});
    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();
    expect(reply.body.result?.isError).toBeUndefined();
    const tables = reply.body.result?.structuredContent?.tables ?? [];
    expect(reply.body.result?.structuredContent?.count).toBe(6);
    expect(tables.map((table) => `${table.schema}.${table.name}`)).toEqual([
      "public.categories",
      "public.customers",
      "public.order_items",
      "public.orders",
      "public.products",
      "staging.flat_sales",
    ]);
    expect(JSON.stringify(reply.body)).not.toContain("Ayesha");
    expect(JSON.stringify(reply.body)).not.toContain("ayesha.khan");
  });

  it("returns full schema metadata in the model-visible text", async () => {
    const reply = await callTool("describe_schema", {});
    const text = textOf(reply);
    for (const table of [
      "public.categories",
      "public.customers",
      "public.order_items",
      "public.orders",
      "public.products",
      "staging.flat_sales",
    ]) {
      expect(text).toContain(`${table}:`);
    }
    expect(text).toContain("- customer_id: text, NOT NULL");
    expect(text).toContain("- email: text, NOT NULL");
    expect(text).toContain("- city: text, NOT NULL");
    expect(text).toContain("- order_date: date, NOT NULL");
    expect(text).toContain("- quantity: integer, NOT NULL");
    expect(text).toContain("- unit_price: numeric(12,2), NOT NULL");
    expect(text).toContain("Primary key: (org_id, customer_id)");
    expect(text).toContain("Unique constraints: (org_id, email)");
    expect(text).toContain(
      "(org_id, order_id) -> public.orders (org_id, order_id)",
    );
    expect(text).toContain(
      "(org_id, product_id) -> public.products (org_id, product_id)",
    );
    expect(text).toContain("Relationships (many-to-one");
    expect(text).toContain(
      "public.products (org_id, category_id) -> public.categories (org_id, category_id)",
    );
    expect(text).toContain("Historical sale price:");
    expect(text).toContain("price at the time of sale");
    expect(text).toContain("public.products.current_price");
    expect(text).not.toContain("Ayesha");
    expect(text).not.toContain("ayesha.khan");
  });

  it("reports composite primary keys and full org_id foreign keys", async () => {
    const reply = await callTool("describe_schema", {});
    const tables = reply.body.result?.structuredContent?.tables ?? [];
    const byName = Object.fromEntries(
      tables.map((table) => [`${table.schema}.${table.name}`, table]),
    );
    expect(byName["public.customers"].primaryKey).toEqual([
      "org_id",
      "customer_id",
    ]);
    expect(byName["public.customers"].uniqueConstraints).toEqual([
      ["org_id", "email"],
    ]);
    expect(byName["public.products"].foreignKeys).toEqual([
      {
        columns: ["org_id", "category_id"],
        referencesTable: "public.categories",
        referencesColumns: ["org_id", "category_id"],
      },
    ]);
    const orderItems = byName["public.order_items"];
    expect(orderItems.primaryKey).toEqual(["org_id", "order_id", "product_id"]);
    expect(orderItems.columns.map((column) => column.name)).toContain(
      "unit_price",
    );
    expect(orderItems.foreignKeys).toEqual(
      expect.arrayContaining([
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
      ]),
    );
  });
});

describe("answer_business_question", () => {
  it("answers every one of the ten named questions", async () => {
    for (const question of BUSINESS_QUESTIONS) {
      const reply = await callTool("answer_business_question", { question });
      expect(reply.status).toBe(200);
      expect(reply.body.error).toBeUndefined();
      expect(reply.body.result?.isError).toBeUndefined();
      const rows = rowsOf(reply);
      expect(reply.body.result?.structuredContent?.question).toBe(question);
      expect(reply.body.result?.structuredContent?.count).toBe(rows.length);
      expect(rows.length).toBeGreaterThan(0);
    }
  });

  it("computes monthly revenue from normalized order lines", async () => {
    const reply = await callTool("answer_business_question", {
      question: "monthly_revenue",
    });
    const rows = rowsOf(reply);
    expect(rows).toHaveLength(12);
    expect(rows[0]).toEqual({
      month: "2025-01",
      revenue: 448.97,
      orders: 3,
    });
  });

  it("returns one canonical row per customer and splits products", async () => {
    const best = await callTool("answer_business_question", {
      question: "best_customers",
    });
    const customers = rowsOf(best);
    expect(customers).toHaveLength(5);
    const ayesha = customers.filter((row) => row.customer === "Ayesha Khan");
    expect(ayesha).toHaveLength(1);
    expect(ayesha[0]?.city).toBe("Lahore");

    const products = rowsOf(
      await callTool("answer_business_question", { question: "top_products" }),
    );
    expect(products).toHaveLength(10);
    for (const row of products) {
      expect(String(row.product)).not.toContain(",");
    }

    const cities = rowsOf(
      await callTool("answer_business_question", {
        question: "revenue_by_city",
      }),
    );
    expect(cities).toHaveLength(5);
    expect(cities.map((row) => row.city)).not.toContain("Karachi");
    expect(cities.map((row) => row.city)).toContain("Lahore");
  });

  it("scopes results to the signed-in user's company and not another company", async () => {
    const outsider = await createCaller("data-outsider", "Data Outsider Ltd");

    const empty = await callTool(
      "answer_business_question",
      { question: "monthly_revenue" },
      { token: outsider.token },
    );
    expect(empty.body.result?.isError).toBeUndefined();
    expect(rowsOf(empty)).toEqual([]);

    await seedCompany(env.DATABASE_URL, outsider.orgId);
    const seeded = await callTool(
      "answer_business_question",
      { question: "monthly_revenue" },
      { token: outsider.token },
    );
    expect(rowsOf(seeded)).toHaveLength(12);

    // The owner's company is separate from the outsider's even though both
    // now have the same sample data.
    const ownerRows = rowsOf(
      await callTool("answer_business_question", {
        question: "monthly_revenue",
      }),
    );
    expect(ownerRows).toHaveLength(12);
  });

  it("keeps two companies apart even for the same user", async () => {
    const user = await newUser("cross-org-data");
    const ownCompany = await mintAccessToken(user, {
      companyName: "Cross Org Data Ltd",
    });
    const ownOrgId =
      typeof ownCompany.claims.org_id === "string"
        ? ownCompany.claims.org_id
        : "";
    expect(ownOrgId).not.toBe("");

    const ownReply = await callTool(
      "answer_business_question",
      { question: "top_products" },
      { token: ownCompany.token },
    );
    expect(rowsOf(ownReply)).toEqual([]);

    await addMember(user.userId, owner.orgId, "member");
    const ownerCompany = await mintAccessToken(user, {
      organizationId: owner.orgId,
    });
    const sharedReply = await callTool(
      "answer_business_question",
      { question: "top_products" },
      { token: ownerCompany.token },
    );
    expect(rowsOf(sharedReply)).toHaveLength(10);
  });

  it("never takes a company from tool arguments or request metadata", async () => {
    const outsider = await createCaller("meta-outsider", "Meta Outsider Ltd");

    const argsAttack = await callTool(
      "answer_business_question",
      { question: "monthly_revenue", orgId: owner.orgId },
      { token: outsider.token },
    );
    expect(argsAttack.body.result?.isError).toBe(true);
    expect(textOf(argsAttack)).toContain("Input validation error");

    const metadataAttack = await rpc(
      "tools/call",
      {
        name: "answer_business_question",
        arguments: { question: "monthly_revenue" },
        _meta: {
          identity: {
            userId: owner.userId,
            orgId: owner.orgId,
            role: "owner",
          },
        },
      },
      { token: outsider.token },
    );
    expect(metadataAttack.body.result?.isError).toBeUndefined();
    expect(rowsOf(metadataAttack)).toEqual([]);
  });
});

describe("compare_designs", () => {
  it("shows why the flat table gives a customer two cities", async () => {
    const reply = await callTool("compare_designs", {
      question: "revenue_by_city",
    });
    expect(reply.body.result?.isError).toBeUndefined();
    const result = reply.body.result?.structuredContent;
    expect(result?.matches).toBe(false);
    expect(result?.flat).toHaveLength(6);
    expect(result?.normalized).toHaveLength(5);
    expect(result?.flat?.map((row) => row.city)).toContain("Karachi");
    expect(result?.normalized?.map((row) => row.city)).not.toContain("Karachi");
    expect(
      result?.anomalies?.some((anomaly) =>
        anomaly.includes("1 customer(s) appear with more than one city"),
      ),
    ).toBe(true);
    expect(result?.differences?.length).toBeGreaterThan(0);
    expect(textOf(reply)).toContain("Karachi");
    expect(textOf(reply)).toContain("Lahore");
  });

  it("shows that multi-product cells make the flat top products differ", async () => {
    const reply = await callTool("compare_designs", {
      question: "top_products",
    });
    const result = reply.body.result?.structuredContent;
    expect(result?.matches).toBe(false);
    expect(
      result?.flat?.some((row) => String(row.product).includes(",")),
    ).toBe(true);
    expect(
      result?.normalized?.some((row) => String(row.product).includes(",")),
    ).toBe(false);
    expect(
      result?.anomalies?.some((anomaly) =>
        anomaly.includes("8 flat row(s) put more than one value"),
      ),
    ).toBe(true);
  });

  it("reports matching totals while still listing structural anomalies", async () => {
    const reply = await callTool("compare_designs", {
      question: "monthly_revenue",
    });
    const result = reply.body.result?.structuredContent;
    expect(result?.matches).toBe(true);
    expect(result?.differences).toEqual([]);
    expect(result?.flat).toEqual(result?.normalized);
    expect(result?.anomalies?.length).toBeGreaterThan(0);
    expect(result?.anomalies?.some((anomaly) => anomaly.includes("49 rows"))).toBe(
      true,
    );
  });

  it("scopes the comparison to the caller's company", async () => {
    const outsider = await createCaller("compare-outsider", "Compare Outsider");
    const reply = await callTool(
      "compare_designs",
      { question: "revenue_by_city" },
      { token: outsider.token },
    );
    const result = reply.body.result?.structuredContent;
    expect(result?.matches).toBe(true);
    expect(result?.flat).toEqual([]);
    expect(result?.normalized).toEqual([]);
    expect(result?.differences).toEqual([]);
  });
});

describe("access token verification", () => {
  it("accepts a valid OAuth access token and reaches the tools", async () => {
    const reply = await rpc("tools/list", {});
    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();
    expect(reply.body.result?.tools?.length).toBeGreaterThan(0);
  });

  it("rejects a request with no token and points at the discovery document", async () => {
    const reply = await rpc("tools/list", {}, { omitAuth: true });
    expect(reply.status).toBe(401);
    expect(reply.body.result).toBeUndefined();
    expect(reply.body.error?.code).toBe(-32000);
    expect(reply.body.error?.message).toContain("missing authorization header");

    const challenge = reply.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain("Bearer");
    expect(challenge).toContain(
      `resource_metadata="${BASE_URL}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect(reply.headers.get("access-control-expose-headers")).toContain(
      "WWW-Authenticate",
    );

    const metadata = await call("/.well-known/oauth-protected-resource/mcp");
    expect(metadata.status).toBe(200);
    expect((await metadata.json()) as { resource: string }).toMatchObject({
      resource: MCP_URL,
    });
  });

  it("answers an unauthenticated tool call with a tool error and OAuth challenge", async () => {
    const reply = await callTool(
      "list_company_members",
      {},
      { omitAuth: true },
    );
    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();
    expect(reply.body.result?.isError).toBe(true);
    expect(reply.body.result?.structuredContent).toBeUndefined();
    expect(textOf(reply)).toContain("Authentication required");

    const challenge = toolAuthChallengeOf(reply);
    expect(challenge).toContain(`resource_metadata="${RESOURCE_METADATA_URL}"`);
    expect(challenge).toContain('error="invalid_token"');
    expect(challenge).toContain('error_description="');

    const metadata = await call("/.well-known/oauth-protected-resource/mcp");
    expect(metadata.status).toBe(200);
    expect((await metadata.json()) as { resource: string }).toMatchObject({
      resource: MCP_URL,
    });
  });

  it("puts the same OAuth challenge on a tool call with an invalid token", async () => {
    const reply = await callTool(
      "answer_business_question",
      { question: "monthly_revenue" },
      { token: "not-a-jwt" },
    );
    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();
    expect(reply.body.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("Authentication required");

    const challenge = toolAuthChallengeOf(reply);
    expect(challenge).toContain(`resource_metadata="${RESOURCE_METADATA_URL}"`);
    expect(challenge).toContain('error="invalid_token"');
    expect(challenge).toContain('error_description="');
  });

  it("rejects a token that is not a JWT", async () => {
    const reply = await rpc("tools/list", {}, { token: "not-a-jwt" });
    expect(reply.status).toBe(401);
    expect(reply.body.result).toBeUndefined();
    expect(reply.body.error?.code).toBe(-32000);
    expect(reply.headers.get("www-authenticate")).toContain(
      'error="invalid_token"',
    );
  });

  it("rejects a token whose signature was tampered with", async () => {
    const [header, payload, signature] = owner.token.split(".");
    const index = Math.floor(signature.length / 2);
    const swapped = signature[index] === "A" ? "B" : "A";
    const tampered = `${header}.${payload}.${signature.slice(0, index)}${swapped}${signature.slice(index + 1)}`;
    const reply = await rpc("tools/list", {}, { token: tampered });
    expect(reply.status).toBe(401);
    expect(reply.body.result).toBeUndefined();
    expect(reply.body.error?.code).toBe(-32000);
    expect(reply.headers.get("www-authenticate")).toContain(
      'error="invalid_token"',
    );
  });

  it("rejects an expired token", async () => {
    const expired = await mintCustomToken({
      exp: Math.floor(Date.now() / 1000) - 60,
    });
    const reply = await rpc("tools/list", {}, { token: expired });
    expect(reply.status).toBe(401);
    expect(reply.body.result).toBeUndefined();
    expect(reply.body.error?.code).toBe(-32000);
    expect(reply.headers.get("www-authenticate")).toContain(
      'error="invalid_token"',
    );
  });

  it("rejects a token minted for a different audience", async () => {
    const wrongAudience = await mintCustomToken({
      aud: "https://other.example/mcp",
    });
    const reply = await rpc("tools/list", {}, { token: wrongAudience });
    expect(reply.status).toBe(401);
    expect(reply.body.result).toBeUndefined();
    expect(reply.body.error?.code).toBe(-32000);
    expect(reply.headers.get("www-authenticate")).toContain(
      'error="invalid_token"',
    );
  });

  it("refuses a valid token that names no company", async () => {
    const noOrg = await mintCustomToken({}, { remove: ["org_id"] });
    const reply = await rpc("tools/list", {}, { token: noOrg });
    expect(reply.status).toBe(403);
    expect(reply.body.result).toBeUndefined();
    expect(reply.body.error?.code).toBe(-32000);
    expect(reply.body.error?.message).toContain("company");
  });

  it("refuses a valid token that names no user", async () => {
    const noUser = await mintCustomToken({}, { remove: ["sub"] });
    const reply = await rpc("tools/list", {}, { token: noUser });
    expect(reply.status).toBe(403);
    expect(reply.body.result).toBeUndefined();
    expect(reply.body.error?.code).toBe(-32000);
    expect(reply.body.error?.message).toContain("user");
  });

  it("stops a caller whose membership was removed after the token was issued", async () => {
    const removed = await addUserToOrg("removed", owner.orgId, "member");
    await env.AUTH_DB.prepare(
      "delete from member where userId = ? and organizationId = ?",
    )
      .bind(removed.userId, owner.orgId)
      .run();
    const reply = await rpc("tools/list", {}, { token: removed.token });
    expect(reply.status).toBe(403);
    expect(reply.body.result).toBeUndefined();
    expect(reply.body.error?.message).toContain("not a member");
  });

  it("reads the role from the membership table on every request", async () => {
    const changing = await addUserToOrg("changing", owner.orgId, "admin");

    const allowed = await callTool(
      "list_company_members",
      {},
      { token: changing.token },
    );
    expect(allowed.body.result?.isError).toBeUndefined();
    expect(
      allowed.body.result?.structuredContent?.members?.length,
    ).toBeGreaterThan(0);

    await env.AUTH_DB.prepare(
      "update member set role = ? where userId = ? and organizationId = ?",
    )
      .bind("member", changing.userId, owner.orgId)
      .run();
    const denied = await callTool(
      "list_company_members",
      {},
      { token: changing.token },
    );
    expect(denied.body.result?.isError).toBe(true);
    expect(textOf(denied)).toContain("403 Forbidden");

    await env.AUTH_DB.prepare(
      "update member set role = ? where userId = ? and organizationId = ?",
    )
      .bind("owner", changing.userId, owner.orgId)
      .run();
    const allowedAgain = await callTool(
      "list_company_members",
      {},
      { token: changing.token },
    );
    expect(allowedAgain.body.result?.isError).toBeUndefined();
  });

  it("ignores a role claim added to a token", async () => {
    const claimedAdmin = await mintCustomToken(
      { role: "admin" },
      { from: member.token },
    );
    const reply = await callTool(
      "list_company_members",
      {},
      { token: claimedAdmin },
    );
    expect(reply.body.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("403 Forbidden");
  });

  it("answers a non-POST request with 405 and Allow: POST", async () => {
    const response = await call("/mcp", { method: "GET" });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
    const body = (await response.json()) as JsonRpcReply;
    expect(body.error?.code).toBe(-32000);
  });
});

describe("list_company_members", () => {
  it("lets an owner list their own company's members and roles", async () => {
    const reply = await callTool("list_company_members", {});
    expect(reply.status).toBe(200);
    expect(reply.body.result?.isError).toBeUndefined();
    const members = reply.body.result?.structuredContent?.members ?? [];
    expect(reply.body.result?.structuredContent?.count).toBe(members.length);
    expect(members.map((row) => row.userId)).toEqual(
      expect.arrayContaining([owner.userId, member.userId, admin.userId]),
    );
    expect(members.find((row) => row.userId === owner.userId)?.role).toBe(
      "owner",
    );
    expect(members.find((row) => row.userId === member.userId)?.role).toBe(
      "member",
    );
    expect(members.find((row) => row.userId === admin.userId)?.role).toBe(
      "admin",
    );
  });

  it("lets an admin list the company's members", async () => {
    const reply = await callTool(
      "list_company_members",
      {},
      { token: admin.token },
    );
    expect(reply.body.result?.isError).toBeUndefined();
    expect(
      reply.body.result?.structuredContent?.members?.length,
    ).toBeGreaterThan(0);
  });

  it("denies a member with a 403-style error and no data", async () => {
    const reply = await callTool(
      "list_company_members",
      {},
      { token: member.token },
    );
    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();
    expect(reply.body.result?.isError).toBe(true);
    expect(reply.body.result?.structuredContent).toBeUndefined();
    expect(textOf(reply)).toContain("403 Forbidden");
  });

  it("never lists another company's members", async () => {
    const outsider = await createCaller("members-outsider", "Members Outsider");
    const reply = await callTool("list_company_members", {});
    const members = reply.body.result?.structuredContent?.members ?? [];
    expect(members.map((row) => row.userId)).not.toContain(outsider.userId);

    const ownReply = await callTool(
      "list_company_members",
      {},
      { token: outsider.token },
    );
    const ownMembers = ownReply.body.result?.structuredContent?.members ?? [];
    expect(ownMembers.map((row) => row.userId)).toEqual([outsider.userId]);
  });

  it("takes no arguments at all", async () => {
    const reply = await callTool("list_company_members", {
      organizationId: owner.orgId,
    });
    expect(reply.body.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("Input validation error");
  });

  it("requires a valid token like every other tool", async () => {
    const reply = await callTool(
      "list_company_members",
      {},
      { omitAuth: true },
    );
    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();
    expect(reply.body.result?.isError).toBe(true);
    expect(reply.body.result?.structuredContent).toBeUndefined();
    expect(textOf(reply)).toContain("Authentication required");
    expect(toolAuthChallengeOf(reply)).toContain(
      `resource_metadata="${RESOURCE_METADATA_URL}"`,
    );
  });
});
