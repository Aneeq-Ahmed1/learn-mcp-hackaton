import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import migrationSql from "../migrations/0001_better-auth.sql?raw";
import rateLimitSql from "../migrations/0002_rate-limit.sql?raw";
import worker, { handler } from "../src/index";
import { createAuth } from "../src/auth";

// The MCP endpoint the Worker exposes. Every test goes through the real default
// export and its env, so routing, token verification, the membership lookup,
// the per-request McpServer factory and KV bindings all run as in production.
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

// Miniflare's test dispatch does not synthesise a Host header, and the handler
// correctly rejects a request without one, so the test supplies the host the
// URL implies. Real clients always send it.
const HOST = "example.workers.dev";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type Note = {
  id: string;
  title: string;
  content: string;
  createdAt: string;
};

type NoteSummary = {
  id: string;
  title: string;
  createdAt: string;
};

type JsonSchema = {
  type?: string;
  properties?: Record<string, Record<string, unknown>>;
  required?: string[];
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

// Every tool result shares this shape; each tool fills the fields it returns.
type Structured = {
  note?: Note;
  notes?: NoteSummary[];
  count?: number;
  nextCursor?: string;
  deleted?: boolean;
  id?: string;
  title?: string;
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
  resources?: ResourceEntry[];
  resourceTemplates?: ResourceTemplateEntry[];
  contents?: ResourceContents[];
  prompts?: PromptEntry[];
  description?: string;
  messages?: PromptMessage[];
  _meta?: Record<string, unknown>;
};

// What `resources/list` and `resources/templates/list` advertise, and what
// `resources/read` returns, as a client sees them on the wire.
type ResourceEntry = {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
};

type ResourceTemplateEntry = {
  name: string;
  uriTemplate: string;
  title?: string;
  description?: string;
  mimeType?: string;
};

type ResourceContents = {
  uri?: string;
  mimeType?: string;
  text?: string;
};

// What `prompts/list` advertises and `prompts/get` returns, as a client sees it.
type PromptEntry = {
  name: string;
  title?: string;
  description?: string;
  arguments?: Array<{
    name: string;
    description?: string;
    required?: boolean;
  }>;
};

type PromptMessage = {
  role: string;
  content: { type: string; text: string };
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
    NOTES: env.NOTES,
    BETTER_AUTH_URL: BASE_URL,
    BETTER_AUTH_SECRET: SECRET,
    CIMD_RESOLVER_URL: CIMD_URL,
    CIMD_RESOLVER_SECRET: CIMD_SECRET,
    ...overrides,
  };
}

// Each test call gets its own client IP so the database-backed sign-in limiter
// only counts what a test explicitly sends, never the test suite's setup.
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

function getPage(path: string, cookie?: string) {
  const headers: Record<string, string> = { accept: "text/html" };
  if (cookie) headers.cookie = cookie;
  return call(path, { headers });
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

// Starts a real authorization request the way an MCP client does: no session,
// PKCE S256, and the MCP resource it wants a token for.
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

// Runs the whole browser flow the Worker owns and returns a real OAuth access
// token. `organizationId` picks an existing company; without it, the flow
// creates a new one named by `companyName`.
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

// Creates a user whose first authorization creates a company, making them its
// owner. This is the caller most existing notes tests use.
async function createCaller(label: string, companyName: string): Promise<Caller> {
  const user = await newUser(label);
  const { token, claims } = await mintAccessToken(user, { companyName });
  const orgId = typeof claims.org_id === "string" ? claims.org_id : "";
  if (!orgId) throw new Error("the access token did not carry org_id");
  return { ...user, token, orgId };
}

// Adds a new user to an existing company with the given role, then runs the
// OAuth flow for that company so the token's org_id names it.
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

beforeAll(async () => {
  await env.AUTH_DB.exec(migrationSql);
  await env.AUTH_DB.exec(rateLimitSql);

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
  // Two more members of the owner's company, one ordinary member and one
  // admin, so the role checks run against real membership rows.
  member = await addUserToOrg("member", owner.orgId, "member");
  admin = await addUserToOrg("admin", owner.orgId, "admin");
});

let nextRequestId = 1;

/** Sends one authenticated modern JSON-RPC request and unwraps the response. */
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
  // SEP-2243: the Mcp-Name header must mirror the body field for these methods.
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

  // The handler answers either as Server-Sent Events ("event: message" then one
  // "data: {...}" line) or as a plain JSON body, depending on what the client
  // accepts, so handle both shapes here.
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
  if (!tools) {
    throw new Error("tools/list returned no tools");
  }
  return tools;
}

function toolMap(tools: Tool[]): Record<string, Tool> {
  return Object.fromEntries(tools.map((tool) => [tool.name, tool]));
}

function noteOf(reply: Reply): Note {
  const note = reply.body.result?.structuredContent?.note;
  if (!note) {
    throw new Error("expected structuredContent.note in the tool result");
  }
  return note;
}

function resourceUri(id: string): string {
  return `note://${id}`;
}

async function listResources(
  options: RpcOptions = {},
): Promise<ResourceEntry[]> {
  const { body } = await rpc("resources/list", {}, options);
  const resources = body.result?.resources;
  if (!resources) {
    throw new Error("resources/list returned no resources array");
  }
  return resources;
}

async function listResourceTemplates(
  options: RpcOptions = {},
): Promise<ResourceTemplateEntry[]> {
  const { body } = await rpc("resources/templates/list", {}, options);
  const templates = body.result?.resourceTemplates;
  if (!templates) {
    throw new Error("resources/templates/list returned no templates array");
  }
  return templates;
}

function readResource(uri: string, options: RpcOptions = {}): Promise<Reply> {
  return rpc("resources/read", { uri }, options);
}

async function listPrompts(options: RpcOptions = {}): Promise<PromptEntry[]> {
  const { body } = await rpc("prompts/list", {}, options);
  const prompts = body.result?.prompts;
  if (!prompts) {
    throw new Error("prompts/list returned no prompts array");
  }
  return prompts;
}

function getPrompt(
  args: Record<string, unknown> = {},
  options: RpcOptions = {},
): Promise<Reply> {
  return rpc(
    "prompts/get",
    { name: "summarize_notes", arguments: args },
    options,
  );
}

function messagesOf(reply: Reply): PromptMessage[] {
  const messages = reply.body.result?.messages;
  if (!messages) {
    throw new Error("prompts/get returned no messages");
  }
  return messages;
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

/**
 * Removes every key between tests. Miniflare gives the test Worker its own
 * local KV namespace (from the `NOTES` binding in cloudflare.config.ts), never the
 * live Cloudflare namespace, and clearing keeps each test independent.
 */
async function clearNotes(): Promise<void> {
  const page = await env.NOTES.list({ limit: 1000 });
  await Promise.all(page.keys.map((key) => env.NOTES.delete(key.name)));
}

function notePrefixFor(caller: Pick<Caller, "orgId" | "userId">): string {
  return `org:${caller.orgId}:user:${caller.userId}:note:`;
}

function ownerPrefix(): string {
  return notePrefixFor(owner);
}

function ownerNoteKey(id: string): string {
  return `${ownerPrefix()}${id}`;
}

/** Seeds notes through the real create_note tool, not by writing KV by hand. */
async function createNote(
  title: string,
  content: string,
  options: RpcOptions = {},
): Promise<Note> {
  const reply = await callTool("create_note", { title, content }, options);
  expect(reply.status).toBe(200);
  expect(reply.body.error).toBeUndefined();
  expect(reply.body.result?.isError).toBeUndefined();
  return noteOf(reply);
}

/** Seeds many notes for pagination tests in one pass, through the same format. */
async function seedNotes(count: number): Promise<Note[]> {
  const seeded: Note[] = [];
  for (let index = 0; index < count; index += 1) {
    const note: Note = {
      id: crypto.randomUUID(),
      title: `Seeded note ${index + 1}`,
      content: `Seeded content ${index + 1}`,
      createdAt: new Date(Date.now() + index).toISOString(),
    };
    await env.NOTES.put(ownerNoteKey(note.id), JSON.stringify(note), {
      metadata: { title: note.title, createdAt: note.createdAt },
    });
    seeded.push(note);
  }
  return seeded;
}

beforeEach(async () => {
  await clearNotes();
  await env.AUTH_DB.prepare("DELETE FROM rateLimit").run();
});

describe("protocol surface", () => {
  it("exposes exactly the five notes and company tools", async () => {
    const tools = await listTools();

    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_company_members",
      "list_notes",
    ]);
  });

  it("declares OAuth for every tool at the top level and in _meta", async () => {
    const expected = [{ type: "oauth2", scopes: [] }];
    for (const tool of await listTools()) {
      expect(tool.securitySchemes).toEqual(expected);
      expect(tool._meta?.securitySchemes).toEqual(expected);
    }
  });

  it("no longer exposes the Step 01 greet or get_time tools", async () => {
    const names = (await listTools()).map((tool) => tool.name);

    expect(names).not.toContain("greet");
    expect(names).not.toContain("get_time");
  });

  it("advertises an object input and output schema for every tool", async () => {
    for (const tool of await listTools()) {
      expect(tool.description?.trim().length ?? 0).toBeGreaterThan(20);
      expect(tool.inputSchema?.type).toBe("object");
      expect(tool.outputSchema?.type).toBe("object");
      const inputFields = Object.keys(tool.inputSchema?.properties ?? {});
      if (tool.name === "list_company_members") {
        // The admin tool takes no arguments: the company comes only from the
        // verified token, so its input object must be empty.
        expect(inputFields).toEqual([]);
      } else {
        expect(inputFields.length).toBeGreaterThan(0);
      }
      expect(
        Object.keys(tool.outputSchema?.properties ?? {}).length,
      ).toBeGreaterThan(0);
    }
  });

  it("advertises the expected input fields and limits", async () => {
    const tools = toolMap(await listTools());

    const listInput = tools.list_notes.inputSchema;
    // limit has a default, so it is optional on the input side; cursor too.
    expect(listInput?.required ?? []).toEqual([]);
    const listProps = listInput?.properties ?? {};
    expect(listProps.limit).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 50,
      default: 20,
    });
    expect(listProps.cursor).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: 2048,
    });

    const createInput = tools.create_note.inputSchema;
    expect([...(createInput?.required ?? [])].sort()).toEqual([
      "content",
      "title",
    ]);
    const createProps = createInput?.properties ?? {};
    expect(createProps.title).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: 200,
    });
    expect(createProps.content).toMatchObject({
      type: "string",
      minLength: 1,
      maxLength: 10_000,
    });

    for (const name of ["get_note", "delete_note"]) {
      const input = tools[name].inputSchema;
      expect(input?.required).toEqual(["id"]);
      expect((input?.properties ?? {}).id).toMatchObject({
        type: "string",
        format: "uuid",
      });
    }

    const membersInput = tools.list_company_members.inputSchema;
    expect(membersInput?.required ?? []).toEqual([]);
    expect(Object.keys(membersInput?.properties ?? {})).toEqual([]);
  });

  it("advertises the expected output fields", async () => {
    const tools = toolMap(await listTools());

    const listOutput = tools.list_notes.outputSchema;
    expect([...(listOutput?.required ?? [])].sort()).toEqual([
      "count",
      "notes",
    ]);
    expect(Object.keys(listOutput?.properties ?? {}).sort()).toEqual([
      "count",
      "nextCursor",
      "notes",
    ]);

    expect(tools.get_note.outputSchema?.required).toEqual(["note"]);
    expect(tools.create_note.outputSchema?.required).toEqual(["note"]);
    expect([...(tools.delete_note.outputSchema?.required ?? [])].sort()).toEqual([
      "deleted",
      "id",
      "title",
    ]);
    expect([...(tools.list_company_members.outputSchema?.required ?? [])].sort()).toEqual([
      "count",
      "members",
    ]);
  });

  it("marks the read tools read-only and delete destructive", async () => {
    const tools = toolMap(await listTools());

    expect(tools.list_notes.annotations?.readOnlyHint).toBe(true);
    expect(tools.get_note.annotations?.readOnlyHint).toBe(true);
    expect(tools.list_company_members.annotations).toMatchObject({
      readOnlyHint: true,
      openWorldHint: false,
    });
    expect(tools.create_note.annotations?.destructiveHint).toBe(false);
    expect(tools.delete_note.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
    });
  });

  it("returns schema-validation failures as recoverable tool errors", async () => {
    // This goes through the real tools/call path, so the SDK validates the
    // arguments exactly as it does for a client. A validation failure must be
    // a successful JSON-RPC response flagged isError, not a protocol failure.
    const reply = await callTool("create_note", { title: "Missing content" });

    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();
    expect(reply.body.result?.isError).toBe(true);
    expect(reply.body.result?.structuredContent).toBeUndefined();
    expect(textOf(reply)).toContain("Input validation error");
    expect(textOf(reply)).toContain("create_note");
  });
});

describe("list_notes", () => {
  it("returns an empty page when the namespace is empty", async () => {
    const reply = await callTool("list_notes", {});

    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();
    expect(reply.body.result?.isError).toBeUndefined();
    expect(reply.body.result?.structuredContent).toEqual({
      notes: [],
      count: 0,
    });
    expect(textOf(reply)).toContain("No notes");
  });

  it("returns summaries and metadata without the full note text", async () => {
    const first = await createNote(
      "Karachi Foods",
      "Ali wants a price list by Friday.",
    );
    const second = await createNote(
      "Lahore Retail",
      "Ask about the December order.",
    );

    const reply = await callTool("list_notes", {});
    const notes = reply.body.result?.structuredContent?.notes ?? [];

    expect(notes).toHaveLength(2);
    const byId = new Map(notes.map((note) => [note.id, note]));
    expect(byId.get(first.id)).toEqual({
      id: first.id,
      title: first.title,
      createdAt: first.createdAt,
    });
    expect(byId.get(second.id)).toEqual({
      id: second.id,
      title: second.title,
      createdAt: second.createdAt,
    });
    for (const note of notes) {
      expect(Object.keys(note).sort()).toEqual(["createdAt", "id", "title"]);
    }
    // The page must not carry any of the note bodies.
    expect(JSON.stringify(notes)).not.toContain("price list by Friday");
    expect(JSON.stringify(notes)).not.toContain("December order");
    expect(reply.body.result?.structuredContent?.count).toBe(2);
    expect(textOf(reply)).toContain("2 notes");
  });

  it("uses a default page size of 20", async () => {
    await seedNotes(25);

    const reply = await callTool("list_notes", {});
    const structured = reply.body.result?.structuredContent;

    expect(structured?.notes).toHaveLength(20);
    expect(structured?.count).toBe(20);
    expect(structured?.nextCursor).toBeTypeOf("string");
    expect(textOf(reply)).toContain("nextCursor");
  });

  it("accepts limit 1 and the maximum limit of 50", async () => {
    await seedNotes(3);

    const smallest = await callTool("list_notes", { limit: 1 });
    expect(smallest.body.result?.isError).toBeUndefined();
    expect(smallest.body.result?.structuredContent?.notes).toHaveLength(1);

    const largest = await callTool("list_notes", { limit: 50 });
    expect(largest.body.result?.isError).toBeUndefined();
    expect(largest.body.result?.structuredContent?.notes).toHaveLength(3);
  });

  it.each([
    { label: "zero", limit: 0 },
    { label: "above the maximum", limit: 51 },
    { label: "fractional", limit: 2.5 },
    { label: "a string", limit: "ten" },
  ])("rejects a limit that is $label", async ({ limit }) => {
    const reply = await callTool("list_notes", { limit });

    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();
    expect(reply.body.result?.isError).toBe(true);
    expect(reply.body.result?.structuredContent).toBeUndefined();
    expect(textOf(reply)).toContain("list_notes");
  });

  it("pages with the cursor without duplicates", async () => {
    const seeded = await seedNotes(5);
    const seen: string[] = [];
    let cursor: string | undefined;

    // Five pages of two would be enough; stop as soon as the server says there
    // is no next page, and fail if it keeps paging forever.
    for (let page = 0; page < 5; page += 1) {
      const reply = await callTool(
        "list_notes",
        cursor ? { limit: 2, cursor } : { limit: 2 },
      );
      const notes = reply.body.result?.structuredContent?.notes ?? [];
      seen.push(...notes.map((note) => note.id));
      cursor = reply.body.result?.structuredContent?.nextCursor;
      if (!cursor) {
        break;
      }
    }

    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
    expect(seen.sort()).toEqual(seeded.map((note) => note.id).sort());
  });

  it("turns an unrecognised or empty cursor into a recoverable error", async () => {
    for (const cursor of ["not-a-real-cursor", "v1:"]) {
      const reply = await callTool("list_notes", { cursor });

      expect(reply.status).toBe(200);
      expect(reply.body.error).toBeUndefined();
      expect(reply.body.result?.isError).toBe(true);
      expect(reply.body.result?.structuredContent).toBeUndefined();
      expect(textOf(reply)).toMatch(/cursor/i);
      expect(textOf(reply)).toContain("without a cursor");
    }
  });
});

describe("create_note", () => {
  it("creates a note and returns structured output plus a text summary", async () => {
    const reply = await callTool("create_note", {
      title: "Karachi Foods",
      content: "Ali wants a price list by Friday.",
    });

    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();
    expect(reply.body.result?.isError).toBeUndefined();

    const note = noteOf(reply);
    expect(note.id).toMatch(UUID_PATTERN);
    expect(note.title).toBe("Karachi Foods");
    expect(note.content).toBe("Ali wants a price list by Friday.");
    expect(Number.isNaN(Date.parse(note.createdAt))).toBe(false);
    expect(textOf(reply)).toContain("Karachi Foods");
    expect(textOf(reply)).toContain(note.id);
  });

  it("stores the full note and only title/createdAt as KV metadata", async () => {
    const note = await createNote(
      "Karachi Foods",
      "Ali wants a price list by Friday.",
    );

    const raw = await env.NOTES.get(ownerNoteKey(note.id));
    if (raw === null) {
      throw new Error("the created note was not stored in KV");
    }
    expect(JSON.parse(raw)).toEqual(note);

    const stored = await env.NOTES.getWithMetadata(ownerNoteKey(note.id));
    expect(stored.metadata).toEqual({
      title: note.title,
      createdAt: note.createdAt,
    });
    // Metadata is what list_notes reads; the body must not live there.
    expect(JSON.stringify(stored.metadata)).not.toContain("price list");
  });

  it("trims the title and content before storing them", async () => {
    const note = await createNote("  Karachi Foods  ", "  Ali wants a price list.  ");

    expect(note.title).toBe("Karachi Foods");
    expect(note.content).toBe("Ali wants a price list.");

    const raw = await env.NOTES.get(ownerNoteKey(note.id));
    if (raw === null) {
      throw new Error("the created note was not stored in KV");
    }
    expect(JSON.parse(raw)).toMatchObject({
      title: "Karachi Foods",
      content: "Ali wants a price list.",
    });
  });

  it.each([
    { label: "an empty title", args: { title: "", content: "body" } },
    {
      label: "a whitespace-only title",
      args: { title: "   ", content: "body" },
    },
    { label: "an empty content", args: { title: "Title", content: "" } },
    {
      label: "a whitespace-only content",
      args: { title: "Title", content: "   " },
    },
    {
      label: "an oversized title",
      args: { title: "x".repeat(201), content: "body" },
    },
    {
      label: "oversized content",
      args: { title: "Title", content: "x".repeat(10_001) },
    },
    { label: "a missing title", args: { content: "body" } },
    { label: "a missing content", args: { title: "Title" } },
    { label: "a numeric title", args: { title: 123, content: "body" } },
    {
      label: "an extra field",
      args: { title: "Title", content: "body", secret: true },
    },
  ])("rejects $label", async ({ args }) => {
    const reply = await callTool("create_note", args);

    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();
    expect(reply.body.result?.isError).toBe(true);
    expect(reply.body.result?.structuredContent).toBeUndefined();
    expect(textOf(reply)).toContain("create_note");
    // A rejected call must not leave anything in the namespace.
    expect((await env.NOTES.list({ prefix: ownerPrefix() })).keys).toHaveLength(0);
  });

  it("creates ten notes in parallel with ten unique IDs", async () => {
    const replies = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        callTool("create_note", {
          title: `Parallel note ${index + 1}`,
          content: `Body ${index + 1}`,
        }),
      ),
    );

    const notes = replies.map((reply) => noteOf(reply));
    const ids = notes.map((note) => note.id);

    expect(notes).toHaveLength(10);
    expect(new Set(ids).size).toBe(10);
    for (const note of notes) {
      expect(note.id).toMatch(UUID_PATTERN);
      expect(note.title).toMatch(/^Parallel note \d+$/);
    }

    const stored = await env.NOTES.list({ prefix: ownerPrefix() });
    expect(stored.keys).toHaveLength(10);
  });
});

describe("get_note", () => {
  it("returns the full note that was created", async () => {
    const created = await createNote(
      "Karachi Foods",
      "Ali wants a price list by Friday.",
    );

    const reply = await callTool("get_note", { id: created.id });

    expect(reply.status).toBe(200);
    expect(reply.body.result?.isError).toBeUndefined();
    expect(noteOf(reply)).toEqual(created);
    expect(textOf(reply)).toContain(created.title);
  });

  it("returns a recoverable error for a missing note", async () => {
    const missing = crypto.randomUUID();

    const reply = await callTool("get_note", { id: missing });

    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();
    expect(reply.body.result?.isError).toBe(true);
    expect(reply.body.result?.structuredContent).toBeUndefined();
    expect(textOf(reply)).toContain(`No note has ID "${missing}"`);
    expect(textOf(reply)).toContain("list_notes");
  });

  it("rejects an ID that is not a UUID as a recoverable error", async () => {
    const reply = await callTool("get_note", { id: "not-a-uuid" });

    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();
    expect(reply.body.result?.isError).toBe(true);
    expect(reply.body.result?.structuredContent).toBeUndefined();
    expect(textOf(reply)).toContain("Input validation error");
    expect(textOf(reply)).toContain("get_note");
  });
});

describe("delete_note", () => {
  it("deletes a note and reports what was removed", async () => {
    const note = await createNote(
      "Karachi Foods",
      "Ali wants a price list by Friday.",
    );

    const reply = await callTool("delete_note", { id: note.id });

    expect(reply.status).toBe(200);
    expect(reply.body.result?.isError).toBeUndefined();
    expect(reply.body.result?.structuredContent).toEqual({
      deleted: true,
      id: note.id,
      title: note.title,
    });
    expect(textOf(reply)).toContain(note.title);
    expect(await env.NOTES.get(ownerNoteKey(note.id))).toBeNull();
  });

  it("makes a deleted note impossible to retrieve or list", async () => {
    const note = await createNote(
      "Karachi Foods",
      "Ali wants a price list by Friday.",
    );
    await callTool("delete_note", { id: note.id });

    const get = await callTool("get_note", { id: note.id });
    expect(get.body.result?.isError).toBe(true);
    expect(textOf(get)).toContain("No note has ID");

    const list = await callTool("list_notes", {});
    const ids = (list.body.result?.structuredContent?.notes ?? []).map(
      (item) => item.id,
    );
    expect(ids).not.toContain(note.id);
  });

  it("returns a recoverable error when the note was never there", async () => {
    const reply = await callTool("delete_note", { id: crypto.randomUUID() });

    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();
    expect(reply.body.result?.isError).toBe(true);
    expect(reply.body.result?.structuredContent).toBeUndefined();
    expect(textOf(reply)).toContain("nothing was deleted");
    expect(textOf(reply)).toContain("list_notes");
  });

  it("returns a recoverable error when the note was already deleted", async () => {
    const note = await createNote(
      "Karachi Foods",
      "Ali wants a price list by Friday.",
    );
    await callTool("delete_note", { id: note.id });

    const second = await callTool("delete_note", { id: note.id });

    expect(second.body.result?.isError).toBe(true);
    expect(textOf(second)).toContain("nothing was deleted");
  });

  it("rejects an ID that is not a UUID as a recoverable error", async () => {
    const reply = await callTool("delete_note", { id: "123" });

    expect(reply.body.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("Input validation error");
    expect(textOf(reply)).toContain("delete_note");
  });
});

describe("resources", () => {
  it("lists no resources when the namespace is empty", async () => {
    const reply = await rpc("resources/list", {});

    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();
    expect(reply.body.result?.resources).toEqual([]);
  });

  it("lists every note as a note:// resource without its text", async () => {
    const first = await createNote(
      "Karachi Foods",
      "Ali wants a price list by Friday.",
    );
    const second = await createNote(
      "Lahore Retail",
      "Ask about the December order.",
    );

    const resources = await listResources();

    expect(resources.map((resource) => resource.uri).sort()).toEqual(
      [resourceUri(first.id), resourceUri(second.id)].sort(),
    );
    const byUri = new Map(
      resources.map((resource) => [resource.uri, resource]),
    );
    expect(byUri.get(resourceUri(first.id))).toMatchObject({
      name: "Karachi Foods",
      mimeType: "text/plain",
    });
    // Listing carries addresses and titles, never the note bodies.
    expect(JSON.stringify(resources)).not.toContain("price list by Friday");
    expect(JSON.stringify(resources)).not.toContain("December order");
  });

  it("enumerates notes stored outside the tools as well", async () => {
    const seeded = await seedNotes(3);

    const resources = await listResources();

    expect(resources.map((resource) => resource.uri).sort()).toEqual(
      seeded.map((note) => resourceUri(note.id)).sort(),
    );
  });

  it("advertises the note://{id} resource template", async () => {
    const templates = await listResourceTemplates();

    expect(templates).toHaveLength(1);
    expect(templates[0]).toMatchObject({
      name: "note",
      uriTemplate: "note://{id}",
    });
  });

  it("reads a note's body through its resource URI", async () => {
    const note = await createNote(
      "Karachi Foods",
      "Ali wants a price list by Friday.",
    );

    const reply = await readResource(resourceUri(note.id));

    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();
    expect(reply.body.result?.contents).toEqual([
      {
        uri: resourceUri(note.id),
        mimeType: "text/plain",
        text: note.content,
      },
    ]);
  });

  it("answers an unknown note with a resource-not-found error", async () => {
    const missing = resourceUri(crypto.randomUUID());

    const reply = await readResource(missing);

    expect(reply.status).toBe(200);
    expect(reply.body.result).toBeUndefined();
    expect(reply.body.error?.code).toBe(-32602);
    expect(reply.body.error?.message).toContain(missing);
  });

  it("answers an ID that is not a UUID with the same not-found error", async () => {
    const reply = await readResource("note://not-a-uuid");

    expect(reply.status).toBe(200);
    expect(reply.body.result).toBeUndefined();
    expect(reply.body.error?.code).toBe(-32602);
    expect(reply.body.error?.message).toContain("note://not-a-uuid");
  });

  it("stops listing and reading a deleted note", async () => {
    const note = await createNote(
      "Karachi Foods",
      "Ali wants a price list by Friday.",
    );
    await callTool("delete_note", { id: note.id });

    expect(
      (await listResources()).map((resource) => resource.uri),
    ).not.toContain(resourceUri(note.id));

    const reply = await readResource(resourceUri(note.id));
    expect(reply.body.error?.code).toBe(-32602);
  });
});

describe("prompts", () => {
  it("lists summarize_notes with one optional tag argument", async () => {
    const prompts = await listPrompts();

    expect(prompts).toHaveLength(1);
    const [prompt] = prompts;
    expect(prompt.name).toBe("summarize_notes");
    expect(prompt.title?.trim().length ?? 0).toBeGreaterThan(0);
    expect(prompt.description?.trim().length ?? 0).toBeGreaterThan(20);

    expect(prompt.arguments).toHaveLength(1);
    expect(prompt.arguments?.[0]).toMatchObject({
      name: "tag",
      required: false,
    });
    expect(prompt.arguments?.[0]?.description?.trim().length ?? 0).toBeGreaterThan(
      0,
    );
  });

  it("builds the instruction without a tag by default", async () => {
    const reply = await getPrompt();

    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();

    const messages = messagesOf(reply);
    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe("user");
    expect(messages[0].content.type).toBe("text");

    const text = messages[0].content.text;
    expect(text).toContain("Summarize");
    expect(text).toContain("list_notes");
    expect(text).toContain("get_note");
    expect(text).toContain("note://{id}");
    expect(text).toContain("nextCursor");
    // No tag means no tag filter is mentioned.
    expect(text).not.toContain("tag \"");
  });

  it("adds the supplied tag to the instruction, quoted as data", async () => {
    const reply = await getPrompt({ tag: "pricing" });

    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();

    const text = messagesOf(reply)[0].content.text;
    expect(text).toContain('tag "pricing"');
    expect(text).toContain("whole word");
    expect(text).toContain("list_notes");
    expect(text).toContain("note://{id}");
  });

  it.each([
    { label: "an empty tag", args: { tag: "" } },
    { label: "a whitespace-only tag", args: { tag: "   " } },
    { label: "a tag over the length limit", args: { tag: "x".repeat(51) } },
    { label: "an extra argument", args: { tag: "pricing", extra: "yes" } },
  ])("rejects $label as invalid arguments", async ({ args }) => {
    const reply = await getPrompt(args);

    expect(reply.status).toBe(200);
    expect(reply.body.result).toBeUndefined();
    expect(reply.body.error?.code).toBe(-32602);
    expect(reply.body.error?.message).toContain(
      "Invalid arguments for prompt summarize_notes",
    );
    // A rejected prompt must not touch the notes.
    expect((await env.NOTES.list({ prefix: ownerPrefix() })).keys).toHaveLength(0);
  });

  it.each([
    { label: "a numeric tag", value: 42 },
    { label: "a boolean tag", value: true },
  ])(
    "rejects $label before the prompt runs, because prompt arguments are strings",
    async ({ value }) => {
      const reply = await getPrompt({ tag: value });

      expect(reply.status).toBe(200);
      expect(reply.body.result).toBeUndefined();
      expect(reply.body.error?.code).toBe(-32603);
      expect(reply.body.error?.message).toContain("expected string");
      expect((await env.NOTES.list({ prefix: ownerPrefix() })).keys).toHaveLength(0);
    },
  );

  it("has no side effects on the notes namespace", async () => {
    const before = await env.NOTES.list({ prefix: ownerPrefix() });
    expect(before.keys).toHaveLength(0);

    await getPrompt({ tag: "pricing" });

    const after = await env.NOTES.list({ prefix: ownerPrefix() });
    expect(after.keys).toHaveLength(0);
  });
});

describe("resource list notifications", () => {
  // The tool handlers call `handler.notify.resourcesChanged()`. Spying on that
  // method shows exactly when the server announces a changed note list. The
  // real `subscriptions/listen` stream is not exercised here because the
  // Workers runtime forbids reading one request's response stream from another
  // request's context; the local `curl.exe` demo in NOTIFICATIONS-DEMO.md
  // proves the end-to-end delivery.
  let changed: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    changed = vi
      .spyOn(handler.notify, "resourcesChanged")
      .mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("announces a create only after the note is stored", async () => {
    const note = await createNote(
      "Karachi Foods",
      "Ali wants a price list by Friday.",
    );

    expect(changed).toHaveBeenCalledTimes(1);
    // The announcement describes a real write, which is now listed.
    expect(await env.NOTES.get(ownerNoteKey(note.id))).not.toBeNull();
    expect((await listResources()).map((resource) => resource.uri)).toContain(
      resourceUri(note.id),
    );
  });

  it("announces a delete only after the note is gone", async () => {
    const note = await createNote(
      "Lahore Retail",
      "Ask about the December order.",
    );
    changed.mockClear();

    const reply = await callTool("delete_note", { id: note.id });

    expect(reply.body.result?.isError).toBeUndefined();
    expect(changed).toHaveBeenCalledTimes(1);
    expect(await env.NOTES.get(ownerNoteKey(note.id))).toBeNull();
  });

  it("stays quiet when create_note is rejected before writing", async () => {
    // An empty title fails input validation, so no note is written.
    const reply = await callTool("create_note", {
      title: "",
      content: "Never saved.",
    });

    expect(reply.body.result?.isError).toBe(true);
    expect(changed).not.toHaveBeenCalled();
    expect((await env.NOTES.list({ prefix: ownerPrefix() })).keys).toHaveLength(0);
  });

  it("stays quiet when delete_note deletes nothing", async () => {
    const reply = await callTool("delete_note", { id: crypto.randomUUID() });

    expect(reply.body.result?.isError).toBe(true);
    expect(changed).not.toHaveBeenCalled();
  });

  it("stays quiet for lists, reads and the prompt", async () => {
    const note = await createNote(
      "Multan Traders",
      "Quote needed for January.",
    );
    changed.mockClear();

    await callTool("list_notes", {});
    await callTool("get_note", { id: note.id });
    await listResources();
    await readResource(resourceUri(note.id));
    await getPrompt({ tag: "quote" });

    expect(changed).not.toHaveBeenCalled();
  });

  it("keeps tools, resources and the prompt working while announcing changes", async () => {
    const tools = await listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_company_members",
      "list_notes",
    ]);

    const note = await createNote(
      "Quetta Wholesale",
      "Follow up on the delivery date.",
    );
    expect((await listResources()).map((resource) => resource.uri)).toContain(
      resourceUri(note.id),
    );

    const read = await readResource(resourceUri(note.id));
    expect(read.body.result?.contents?.[0]?.text).toBe(note.content);

    const prompt = await getPrompt({ tag: "delivery" });
    expect(prompt.body.error).toBeUndefined();
    expect(messagesOf(prompt)[0].content.text).toContain('tag "delivery"');

    // One create means exactly one announcement, and nothing else.
    expect(changed).toHaveBeenCalledTimes(1);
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
    // RFC 9728: the challenge names where the client can read the resource
    // metadata, which is how an MCP client discovers the authorization server.
    expect(challenge).toContain(
      `resource_metadata="${BASE_URL}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect(reply.headers.get("access-control-expose-headers")).toContain(
      "WWW-Authenticate",
    );

    // The named document must really be there and describe this resource.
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

    // The advertised metadata document must really exist for this resource.
    const metadata = await call("/.well-known/oauth-protected-resource/mcp");
    expect(metadata.status).toBe(200);
    expect((await metadata.json()) as { resource: string }).toMatchObject({
      resource: MCP_URL,
    });
  });

  it("puts the same OAuth challenge on a tool call with an invalid token", async () => {
    const reply = await callTool("list_notes", {}, { token: "not-a-jwt" });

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

    const allowed = await callTool("list_company_members", {}, {
      token: changing.token,
    });
    expect(allowed.body.result?.isError).toBeUndefined();
    expect(allowed.body.result?.structuredContent?.members?.length).toBeGreaterThan(
      0,
    );

    // Demote the caller in the database; the next request must see the new
    // role even though the access token has not changed.
    await env.AUTH_DB.prepare(
      "update member set role = ? where userId = ? and organizationId = ?",
    )
      .bind("member", changing.userId, owner.orgId)
      .run();
    const denied = await callTool("list_company_members", {}, {
      token: changing.token,
    });
    expect(denied.body.result?.isError).toBe(true);
    expect(textOf(denied)).toContain("403 Forbidden");

    // Promote them again; the same token works because the table is the
    // source of truth, not a claim captured at consent time.
    await env.AUTH_DB.prepare(
      "update member set role = ? where userId = ? and organizationId = ?",
    )
      .bind("owner", changing.userId, owner.orgId)
      .run();
    const allowedAgain = await callTool("list_company_members", {}, {
      token: changing.token,
    });
    expect(allowedAgain.body.result?.isError).toBeUndefined();
  });

  it("ignores a role claim added to a token", async () => {
    // The token is validly signed, but the server never trusts a role claim:
    // it asks the membership table instead.
    const claimedAdmin = await mintCustomToken(
      { role: "admin" },
      { from: member.token },
    );

    const reply = await callTool("list_company_members", {}, {
      token: claimedAdmin,
    });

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

describe("per-user note isolation", () => {
  it("keeps one user's notes invisible and immutable to another user in the same company", async () => {
    const owners = await createNote(
      "Karachi Foods",
      "Ali wants a price list by Friday.",
    );
    const members = await createNote(
      "Lahore Retail",
      "Ask about the December order.",
      { token: member.token },
    );

    // Each caller lists only their own note.
    const ownerList = await callTool("list_notes", {});
    expect(
      (ownerList.body.result?.structuredContent?.notes ?? []).map(
        (note) => note.id,
      ),
    ).toEqual([owners.id]);
    const memberList = await callTool("list_notes", {}, { token: member.token });
    expect(
      (memberList.body.result?.structuredContent?.notes ?? []).map(
        (note) => note.id,
      ),
    ).toEqual([members.id]);

    // The member cannot open, read as a resource, or delete the owner's note.
    const get = await callTool("get_note", { id: owners.id }, {
      token: member.token,
    });
    expect(get.body.result?.isError).toBe(true);
    expect(textOf(get)).toContain(`No note has ID "${owners.id}"`);

    const read = await readResource(resourceUri(owners.id), {
      token: member.token,
    });
    expect(read.body.error?.code).toBe(-32602);

    const remove = await callTool("delete_note", { id: owners.id }, {
      token: member.token,
    });
    expect(remove.body.result?.isError).toBe(true);
    expect(textOf(remove)).toContain("nothing was deleted");

    // The owner's note is untouched and still listed only for the owner.
    expect(await env.NOTES.get(ownerNoteKey(owners.id))).not.toBeNull();
    const ownerResources = await listResources();
    expect(ownerResources.map((resource) => resource.uri)).toEqual([
      resourceUri(owners.id),
    ]);
    const memberResources = await listResources({ token: member.token });
    expect(memberResources.map((resource) => resource.uri)).toEqual([
      resourceUri(members.id),
    ]);
  });

  it("namespaces every key with the caller's company and user ID", async () => {
    const note = await createNote("Multan Traders", "Quote for January.", {
      token: member.token,
    });

    const memberKeys = await env.NOTES.list({ prefix: notePrefixFor(member) });
    expect(memberKeys.keys.map((key) => key.name)).toEqual([
      `${notePrefixFor(member)}${note.id}`,
    ]);
    const ownerKeys = await env.NOTES.list({ prefix: ownerPrefix() });
    expect(ownerKeys.keys).toHaveLength(0);
  });

  it("keeps two companies apart even for the same user", async () => {
    const user = await newUser("cross-org");
    const ownCompany = await mintAccessToken(user, {
      companyName: "Cross Org Trading",
    });
    const ownOrgId =
      typeof ownCompany.claims.org_id === "string"
        ? ownCompany.claims.org_id
        : "";
    expect(ownOrgId).not.toBe("");

    const ownNote = await createNote(
      "Own company note",
      "Visible only in the user's own company.",
      { token: ownCompany.token },
    );

    // The same person is also a member of the owner's company; a token for
    // that company must not reach the note stored under their own company.
    await addMember(user.userId, owner.orgId, "member");
    const otherCompany = await mintAccessToken(user, {
      organizationId: owner.orgId,
    });

    const list = await callTool("list_notes", {}, {
      token: otherCompany.token,
    });
    expect(list.body.result?.structuredContent?.notes ?? []).toEqual([]);

    const get = await callTool("get_note", { id: ownNote.id }, {
      token: otherCompany.token,
    });
    expect(get.body.result?.isError).toBe(true);

    // And the reverse: a note made in the owner's company is invisible to the
    // same user's own-company token.
    const sharedNote = await createNote(
      "Owner company note",
      "Visible only in the owner's company.",
      { token: otherCompany.token },
    );
    const ownList = await callTool("list_notes", {}, {
      token: ownCompany.token,
    });
    const ownIds = (ownList.body.result?.structuredContent?.notes ?? []).map(
      (note) => note.id,
    );
    expect(ownIds).toEqual([ownNote.id]);
    expect(ownIds).not.toContain(sharedNote.id);
  });

  it("never takes a company or user from tool arguments", async () => {
    // The input schemas are strict, so a caller cannot smuggle an identity
    // through an extra field and have the server honour it.
    const reply = await callTool("create_note", {
      title: "Smuggled",
      content: "Should never be stored.",
      orgId: owner.orgId,
      userId: member.userId,
    });

    expect(reply.body.result?.isError).toBe(true);
    expect(textOf(reply)).toContain("Input validation error");
    expect((await env.NOTES.list({ prefix: ownerPrefix() })).keys).toHaveLength(0);
  });

  it("never takes identity from request metadata", async () => {
    const reply = await rpc(
      "tools/call",
      {
        name: "create_note",
        arguments: { title: "Metadata note", content: "Body text." },
        _meta: {
          identity: {
            userId: member.userId,
            orgId: "another-company",
            role: "owner",
          },
        },
      },
      { token: member.token },
    );

    expect(reply.body.result?.isError).toBeUndefined();
    const note = noteOf(reply);
    // The note still belongs to the caller named by the verified token.
    expect(
      await env.NOTES.get(`${notePrefixFor(member)}${note.id}`),
    ).not.toBeNull();
    expect(await env.NOTES.get(ownerNoteKey(note.id))).toBeNull();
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
    const reply = await callTool("list_company_members", {}, {
      token: admin.token,
    });

    expect(reply.body.result?.isError).toBeUndefined();
    expect(
      reply.body.result?.structuredContent?.members?.length,
    ).toBeGreaterThan(0);
  });

  it("denies a member with a 403-style error and no data", async () => {
    const reply = await callTool("list_company_members", {}, {
      token: member.token,
    });

    expect(reply.status).toBe(200);
    expect(reply.body.error).toBeUndefined();
    expect(reply.body.result?.isError).toBe(true);
    expect(reply.body.result?.structuredContent).toBeUndefined();
    expect(textOf(reply)).toContain("403 Forbidden");
  });

  it("never lists another company's members", async () => {
    const outsider = await createCaller("outsider", "Outsider Trading");

    const reply = await callTool("list_company_members", {});
    const members = reply.body.result?.structuredContent?.members ?? [];
    expect(members.map((row) => row.userId)).not.toContain(outsider.userId);

    const ownReply = await callTool("list_company_members", {}, {
      token: outsider.token,
    });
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
