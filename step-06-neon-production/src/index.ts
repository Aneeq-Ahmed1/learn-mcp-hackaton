import {
  getOAuthProtectedResourceMetadataUrl,
  McpServer,
  SERVER_INFO_META_KEY,
  type AuthInfo,
  type ListToolsRequest,
  type ListToolsResult,
  type McpRequestContext,
  type ServerContext,
  type Tool,
} from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { authEnvFrom, createAuth, MCP_PATH, type AuthEnv } from "./auth";
import { safeDatabaseErrorCode } from "./db";
import { handlePage } from "./pages";
import { forTenant } from "./tenant";
import {
  answerBusinessQuestion,
  BUSINESS_QUESTIONS,
  compareDesigns,
  createOrder,
  DEFAULT_ORDER_PAGE_SIZE,
  describeSchema,
  formatSchema,
  getSalesSummary,
  listOrders,
  MAX_ORDER_ITEMS,
  MAX_ORDER_ITEM_QUANTITY,
  MAX_ORDER_PAGE_SIZE,
  SalesToolError,
  SUMMARY_GROUPS,
} from "./sales";

// How the server introduces itself to every MCP client (Claude, ChatGPT).
const SERVER_INFO = { name: "learn-mcp-step-06", version: "0.1.0" };

// Every tool requires an OAuth 2.0 access token for this MCP resource. The
// resource defines no OAuth scopes of its own, so the scheme requests none;
// sign-in scopes belong to the authorization server. ChatGPT reads each
// tool's top-level declaration, and older clients read the _meta mirror.
const TOOL_SECURITY_SCHEMES = [{ type: "oauth2", scopes: [] }];

// A client whose access token is missing or invalid triggers its OAuth
// linking UI from a tool result error that also carries this challenge in
// _meta["mcp/www_authenticate"], alongside the tool's securitySchemes.
const TOOL_AUTH_REQUIRED_TEXT =
  "Authentication required. Connect your account to this MCP server, then try again.";
const TOOL_AUTH_CHALLENGE_DESCRIPTION =
  "Authentication required. Connect your account to this MCP server.";

// The identity resolved by the Worker before an MCP request reaches the server
// factory. The user and company come from the verified access token; the role
// is read from the company's membership row on every request.
type Identity = {
  userId: string;
  orgId: string;
  role: string;
};

// The shapes are shared by the output schemas and the handlers, so the
// advertised contract and the actual response can never drift apart.
const SalesRowSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.null()]),
);

const BusinessQuestionSchema = z.enum(BUSINESS_QUESTIONS);

const SchemaColumnSchema = z.object({
  name: z.string(),
  dataType: z.string(),
  nullable: z.boolean(),
  defaultValue: z.string().nullable(),
});

const SchemaTableSchema = z.object({
  schema: z.string(),
  name: z.string(),
  columns: z.array(SchemaColumnSchema),
  primaryKey: z.array(z.string()),
  uniqueConstraints: z.array(z.array(z.string())),
  foreignKeys: z.array(
    z.object({
      columns: z.array(z.string()),
      referencesTable: z.string(),
      referencesColumns: z.array(z.string()),
    }),
  ),
});

const CompanyMemberSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.string(),
});

const SummaryGroupSchema = z.enum(SUMMARY_GROUPS);

const OrderSummarySchema = z.object({
  order_id: z.string(),
  order_date: z.string(),
  customer_id: z.string(),
  customer_name: z.string(),
  product_count: z.number().int(),
  units: z.number().int(),
  total: z.number(),
});

const ListOrdersInputSchema = z
  .strictObject({
    from_date: z.iso
      .date()
      .optional()
      .describe(
        "Optional earliest order date to include, inclusive, as YYYY-MM-DD.",
      ),
    to_date: z.iso
      .date()
      .optional()
      .describe(
        "Optional latest order date to include, inclusive, as YYYY-MM-DD.",
      ),
    customer_id: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .optional()
      .describe("Optional customer ID to list only that customer's orders."),
    product_id: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .optional()
      .describe("Optional product ID to list only orders containing that product."),
    cursor: z
      .string()
      .min(1)
      .max(300)
      .optional()
      .describe(
        "Opaque next_cursor from a previous list_orders result. Omit to start at the newest order.",
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_ORDER_PAGE_SIZE)
      .optional()
      .describe(
        `Maximum orders to return in one page, from 1 to ${MAX_ORDER_PAGE_SIZE} (default ${DEFAULT_ORDER_PAGE_SIZE}).`,
      ),
  })
  .superRefine((value, ctx) => {
    if (
      value.from_date !== undefined &&
      value.to_date !== undefined &&
      value.from_date > value.to_date
    ) {
      ctx.addIssue({
        code: "custom",
        message: "from_date must be on or before to_date.",
        path: ["from_date"],
      });
    }
  });

const CreateOrderItemSchema = z.strictObject({
  product_id: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe("The product ID to order, for example P-001."),
  quantity: z
    .number()
    .int()
    .min(1)
    .max(MAX_ORDER_ITEM_QUANTITY)
    .describe(
      `How many units to order, a whole number from 1 to ${MAX_ORDER_ITEM_QUANTITY}.`,
    ),
});

const CreateOrderInputSchema = z
  .strictObject({
    customer_id: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .describe("The customer ID placing the order, for example C-001."),
    order_date: z.iso
      .date()
      .optional()
      .describe(
        "Optional order date as YYYY-MM-DD. Defaults to today's date in UTC.",
      ),
    items: z
      .array(CreateOrderItemSchema)
      .min(1)
      .max(MAX_ORDER_ITEMS)
      .describe(
        `One or more product lines to order, at most ${MAX_ORDER_ITEMS} lines, with each product listed once.`,
      ),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    value.items.forEach((item, index) => {
      if (seen.has(item.product_id)) {
        ctx.addIssue({
          code: "custom",
          message: `Duplicate product_id "${item.product_id}". List each product once with its total quantity.`,
          path: ["items", index, "product_id"],
        });
      }
      seen.add(item.product_id);
    });
  });

const CreatedOrderItemSchema = z.object({
  product_id: z.string(),
  product_name: z.string(),
  quantity: z.number().int(),
  unit_price: z.number(),
  line_total: z.number(),
});

const CreatedOrderSchema = z.object({
  order_id: z.string(),
  customer_id: z.string(),
  customer_name: z.string(),
  order_date: z.string(),
  items: z.array(CreatedOrderItemSchema),
  item_count: z.number().int(),
  total_quantity: z.number().int(),
  total: z.number(),
});

// Better Auth stores one or more roles in a comma-separated string. The
// company's creator is "owner", which has every permission an admin has.
function parseRoles(role: string): string[] {
  return role
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function isCompanyAdmin(role: string): boolean {
  const roles = parseRoles(role);
  return roles.includes("admin") || roles.includes("owner");
}

// A recoverable tool error: the model sees what went wrong and what to do
// next, and the call is not treated as a protocol failure.
function toolError(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

// Keep configuration hints for the operator/model, but never echo a driver
// message that might include connection details.
function databaseErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.startsWith("DATABASE_URL")) {
    return error.message;
  }
  return safeDatabaseErrorCode(error);
}

function formatRows(rows: unknown): string {
  return JSON.stringify(rows, null, 2);
}

function identityFromAuthInfo(authInfo: AuthInfo | undefined): Identity | null {
  const identity = authInfo?.extra?.identity;
  if (
    typeof identity !== "object" ||
    identity === null ||
    Array.isArray(identity)
  ) {
    return null;
  }
  const { userId, orgId, role } = identity as Record<string, unknown>;
  if (
    typeof userId !== "string" ||
    userId.length === 0 ||
    typeof orgId !== "string" ||
    orgId.length === 0 ||
    typeof role !== "string" ||
    role.length === 0
  ) {
    return null;
  }
  return { userId, orgId, role };
}

// The SDK builds tools/list itself from the registered tools and has no public
// hook for top-level descriptor fields. Read the handler it registered so we
// can add securitySchemes without duplicating its JSON Schema conversion. The
// _meta mirror is written in the same pass.
type ToolsListHandler = (
  request: ListToolsRequest,
  context: ServerContext,
) => ListToolsResult | Promise<ListToolsResult>;

function toolsListHandlerOf(server: McpServer): ToolsListHandler {
  const handler = (
    server.server as unknown as {
      _getRequestHandler(method: "tools/list"): ToolsListHandler | undefined;
    }
  )._getRequestHandler("tools/list");
  if (handler === undefined) {
    throw new Error("McpServer did not register a tools/list handler.");
  }
  return handler;
}

function exposeOAuthOnTools(server: McpServer): void {
  const listTools = toolsListHandlerOf(server);
  server.server.setRequestHandler("tools/list", async (request, context) => {
    const result = await listTools(request, context);
    const tools: Array<
      Tool & { securitySchemes: typeof TOOL_SECURITY_SCHEMES }
    > = result.tools.map((tool) => ({
      ...tool,
      securitySchemes: TOOL_SECURITY_SCHEMES,
      _meta: {
        ...tool._meta,
        securitySchemes: TOOL_SECURITY_SCHEMES,
      },
    }));
    return { ...result, tools };
  });
}

// The factory runs once per request, so every request gets its own server
// instance and nothing about one caller can leak into another. The Worker
// verifies the access token and resolves the caller's identity before calling
// the handler; every tool below closes over that identity, never over tool
// arguments. The env import is resolved per request by the Workers runtime,
// so tools read the same bindings the Worker was invoked with.
function createServer(ctx: McpRequestContext): McpServer {
  const identity = identityFromAuthInfo(ctx.authInfo);
  if (!identity) {
    // Only verified requests reach this factory. If that ever changes, fail
    // closed rather than serving data without a company and user.
    throw new Error("MCP request is missing a verified user and company.");
  }

  const server = new McpServer(SERVER_INFO);

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database schema",
      description:
        "Explain how the sales database is designed: returns every table's columns, primary key, unique constraints and foreign keys. Use it when the user asks about the schema, tables, keys, relationships or normalization. It returns schema metadata only, never customer or order rows, and it never accepts SQL.",
      inputSchema: z.strictObject({}),
      outputSchema: z.object({
        tables: z.array(SchemaTableSchema),
        count: z.number().int(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const tables = await forTenant(identity, (client) =>
          describeSchema(client),
        );
        return {
          content: [{ type: "text", text: formatSchema(tables) }],
          structuredContent: { tables, count: tables.length },
        };
      } catch (error) {
        return toolError(
          `Could not describe the schema (${databaseErrorMessage(error)}). Try again in a moment.`,
        );
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales business question",
      description:
        "Answer a sales question for the signed-in user's company using one of ten fixed, parameterized questions: monthly_revenue, top_products, best_customers, sales_by_category, average_order_value, orders_per_customer, revenue_by_city, product_units_sold, customer_last_order or monthly_order_counts. Use it when the user asks about sales, revenue, products, customers or orders. It never accepts SQL from the model and always scopes results to the caller's company.",
      inputSchema: z.strictObject({
        question: BusinessQuestionSchema.describe(
          "Which named business question to answer. Choose the closest match to what the user asked.",
        ),
      }),
      outputSchema: z.object({
        question: BusinessQuestionSchema,
        rows: z.array(SalesRowSchema),
        count: z.number().int(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ question }) => {
      try {
        const rows = await forTenant(identity, (client) =>
          answerBusinessQuestion(client, identity.orgId, question),
        );
        const text =
          rows.length === 0
            ? `No rows returned for "${question}" in this company. The company may not have any seeded sales data yet.`
            : `Results for "${question}" (${rows.length} row(s)):\n${formatRows(rows)}`;
        return {
          content: [{ type: "text", text }],
          structuredContent: { question, rows, count: rows.length },
        };
      } catch (error) {
        return toolError(
          `Could not answer the business question (${databaseErrorMessage(error)}). Try again in a moment.`,
        );
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat spreadsheet with the normalized design",
      description:
        "Run one of the ten named business questions against both the legacy flat spreadsheet table (staging.flat_sales) and the normalized 3NF tables, and report whether the results differ and which anomalies the flat design causes, such as repeated facts or one customer appearing in two cities. Use it when the user asks why normalization matters or why the old spreadsheet gave inconsistent answers. Never accepts SQL and always scopes results to the caller's company.",
      inputSchema: z.strictObject({
        question: BusinessQuestionSchema.describe(
          "Which named business question to compare between the flat and normalized designs.",
        ),
      }),
      outputSchema: z.object({
        question: BusinessQuestionSchema,
        matches: z.boolean(),
        flat: z.array(SalesRowSchema),
        normalized: z.array(SalesRowSchema),
        differences: z.array(z.string()),
        anomalies: z.array(z.string()),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ question }) => {
      try {
        const comparison = await forTenant(identity, (client) =>
          compareDesigns(client, identity.orgId, question),
        );
        const lines = [
          `Comparison for "${question}": the flat table and normalized tables ${
            comparison.matches
              ? "return the same rows"
              : "return different results"
          }.`,
          ...comparison.differences.map((difference) => `Difference: ${difference}`),
          "Anomalies:",
          ...comparison.anomalies.map((anomaly) => `- ${anomaly}`),
          `Flat rows: ${formatRows(comparison.flat)}`,
          `Normalized rows: ${formatRows(comparison.normalized)}`,
        ];
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: {
            question: comparison.question,
            matches: comparison.matches,
            flat: comparison.flat,
            normalized: comparison.normalized,
            differences: comparison.differences,
            anomalies: comparison.anomalies,
          },
        };
      } catch (error) {
        return toolError(
          `Could not compare the designs (${databaseErrorMessage(error)}). Try again in a moment.`,
        );
      }
    },
  );

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "List orders for the signed-in user's company, newest first, with optional date range, customer and product filters and cursor pagination. Returns one small page of order summaries with customer name, product count, units and order total, plus next_cursor when more orders remain. Pass next_cursor back as cursor for the next page. Use it when the user wants to page through orders or find orders by date, customer ID or product ID. It never accepts SQL and always scopes results to the caller's company.",
      inputSchema: ListOrdersInputSchema,
      outputSchema: z.object({
        orders: z.array(OrderSummarySchema),
        count: z.number().int(),
        next_cursor: z.string().nullable(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (input) => {
      try {
        const result = await forTenant(identity, (client) =>
          listOrders(client, identity.orgId, input),
        );
        const text =
          result.count === 0
            ? "No orders matched these filters for this company."
            : [
                `Orders (${result.count} shown, newest first):`,
                formatRows(result.orders),
                ...(result.next_cursor
                  ? [`Next page cursor: ${result.next_cursor}`]
                  : []),
              ].join("\n");
        return {
          content: [{ type: "text", text }],
          structuredContent: result,
        };
      } catch (error) {
        if (error instanceof SalesToolError) return toolError(error.message);
        return toolError(
          `Could not list orders (${databaseErrorMessage(error)}). Try again in a moment.`,
        );
      }
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Get a sales summary",
      description:
        "Summarize sales for the signed-in user's company, grouped by month, product or customer. Month returns each month's revenue and order count; product returns the top products by revenue with units sold; customer returns the top customers by total spent. Use it when the user asks for an overview or top performers instead of listing individual orders. It never accepts SQL and always scopes results to the caller's company.",
      inputSchema: z.strictObject({
        group_by: SummaryGroupSchema.describe(
          "How to group the sales totals: month, product or customer.",
        ),
      }),
      outputSchema: z.object({
        group_by: SummaryGroupSchema,
        rows: z.array(SalesRowSchema),
        count: z.number().int(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ group_by }) => {
      try {
        const summary = await forTenant(identity, (client) =>
          getSalesSummary(client, identity.orgId, group_by),
        );
        const text =
          summary.count === 0
            ? `No sales data to summarize by ${group_by} for this company. The company may not have any seeded sales data yet.`
            : `Sales summary by ${group_by} (${summary.count} row(s)):\n${formatRows(summary.rows)}`;
        return {
          content: [{ type: "text", text }],
          structuredContent: summary,
        };
      } catch (error) {
        return toolError(
          `Could not summarize sales (${databaseErrorMessage(error)}). Try again in a moment.`,
        );
      }
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Create a new sales order for the signed-in user's company in one transaction: validates the customer and every product, inserts the order and its lines together, and copies each product's current price into the order line as the historical sale price. If any line is invalid nothing is saved. Use it when the user asks to record or place an order; supply the existing customer ID, optional date and each product ID with quantity. It never accepts SQL, never takes a company ID, and returns a recoverable error for validation or unknown-ID failures.",
      inputSchema: CreateOrderInputSchema,
      outputSchema: CreatedOrderSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const order = await forTenant(identity, (client) =>
          createOrder(client, identity.orgId, input),
        );
        const lines = [
          `Created order ${order.order_id} for ${order.customer_name} on ${order.order_date}.`,
          ...order.items.map(
            (item) =>
              `- ${item.product_name} (${item.product_id}): ${item.quantity} x ${item.unit_price.toFixed(2)} = ${item.line_total.toFixed(2)}`,
          ),
          `Total: ${order.total.toFixed(2)} (${order.item_count} line(s), ${order.total_quantity} unit(s))`,
        ];
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: order,
        };
      } catch (error) {
        if (error instanceof SalesToolError) return toolError(error.message);
        return toolError(
          `Could not create the order (${databaseErrorMessage(error)}). Try again in a moment.`,
        );
      }
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List every member of the current company and their role. Admin-only: callers with the member role receive a 403-style error. Use it when a company admin asks who belongs to their company or who has the admin role. It takes no arguments and never lists another company's members.",
      inputSchema: z.strictObject({}),
      outputSchema: z.object({
        members: z.array(CompanyMemberSchema),
        count: z.number().int(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      // The role was read from the membership table for this request. Check
      // it again on every call: a hidden tool is never access control, and a
      // member can call this tool directly by name.
      if (!isCompanyAdmin(identity.role)) {
        return toolError(
          "403 Forbidden: list_company_members is only available to company admins. Ask a company admin to list members.",
        );
      }

      try {
        // Scope the query to the verified company from the access token; no
        // argument or request field can choose a different company.
        const result = await env.AUTH_DB.prepare(
          'select m.userId as userId, u.name as name, u.email as email, m.role as role from member m join user u on u.id = m.userId where m.organizationId = ? order by u.email asc',
        )
          .bind(identity.orgId)
          .all<{
            userId: string;
            name: string;
            email: string;
            role: string;
          }>();

        const members = (result.results ?? []).map((row) => ({
          userId: row.userId,
          name: row.name,
          email: row.email,
          role: row.role,
        }));

        const text =
          members.length === 0
            ? "No members found for this company."
            : `${members.length} member${members.length === 1 ? "" : "s"} in this company.`;

        return {
          content: [{ type: "text", text }],
          structuredContent: { members, count: members.length },
        };
      } catch {
        return toolError(
          "Could not list company members right now. Try again in a moment.",
        );
      }
    },
  );

  // All tools are registered now, so the SDK's tools/list handler exists and
  // can be extended with each tool's OAuth declaration.
  exposeOAuthOnTools(server);

  return server;
}

// Built once when the isolate starts, because it holds no request data.
// It calls the factory above for each incoming request. `legacy: "reject"`
// keeps the endpoint on the current 2026-07-28 protocol only, as
// @better-auth/mcp recommends.
const handler = createMcpHandler(createServer, {
  route: MCP_PATH,
  legacy: "reject",
});

// Exported so the test suite can inspect the handler if needed; the Worker's
// public surface stays the default export below.
export { handler };

type Membership = {
  role: string;
};

async function findMembership(
  db: D1Database,
  userId: string,
  orgId: string,
): Promise<Membership | null> {
  return db
    .prepare(
      "select m.role as role from member m join user u on u.id = m.userId where m.userId = ? and m.organizationId = ? limit 1",
    )
    .bind(userId, orgId)
    .first<Membership>();
}

function mcpErrorResponse(
  status: number,
  code: number,
  message: string,
  headers: Record<string, string> = {},
): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code, message },
      id: null,
    }),
    {
      status,
      headers: { "content-type": "application/json; charset=utf-8", ...headers },
    },
  );
}

function methodNotAllowedResponse(): Response {
  return mcpErrorResponse(405, -32000, "Method not allowed.", {
    Allow: "POST",
  });
}

function forbiddenResponse(message: string): Response {
  return mcpErrorResponse(403, -32000, message);
}

function invalidAuthEnvResponse(error: unknown): Response {
  // A misconfigured deploy should say which variable to fix instead of
  // failing as an opaque crash. authEnvFrom's messages name the variable and
  // never include the secret's value.
  const message =
    error instanceof Error
      ? error.message
      : "The Worker's Better Auth environment is invalid.";
  return new Response(message, {
    status: 500,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

function bearerTokenOf(request: Request): string {
  const match = /^Bearer\s+(.+)$/i.exec(
    request.headers.get("authorization") ?? "",
  );
  return match?.[1]?.trim() ?? "";
}

function scopesFromClaim(scope: unknown): string[] {
  if (typeof scope === "string") {
    return scope.split(/\s+/).filter((entry) => entry.length > 0);
  }
  if (Array.isArray(scope)) {
    return scope.filter(
      (entry): entry is string => typeof entry === "string" && entry.length > 0,
    );
  }
  return [];
}

// Extracts the JSON-RPC id only when this POST is a tools/call request, so
// every other method keeps the transport-level 401 challenge unchanged.
async function toolCallIdOf(
  request: Request,
): Promise<{ id: string | number | null } | null> {
  try {
    const body = (await request.json()) as unknown;
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return null;
    }
    const { method, id } = body as Record<string, unknown>;
    if (method !== "tools/call") {
      return null;
    }
    if (typeof id !== "string" && typeof id !== "number" && id !== null) {
      return null;
    }
    return { id };
  } catch {
    return null;
  }
}

function bearerChallenge(metadataUrl: string): string {
  return `Bearer resource_metadata="${metadataUrl}", error="invalid_token", error_description="${TOOL_AUTH_CHALLENGE_DESCRIPTION}"`;
}

// A missing or invalid token on a tool call becomes a normal JSON-RPC tool
// error carrying the OAuth challenge, which is what triggers a client's
// account-linking UI for that tool. The HTTP status is 200 because the client
// must read the result rather than treat the call as a transport failure.
function unauthenticatedToolCallResponse(
  id: string | number | null,
  resource: string,
): Response {
  const metadataUrl = getOAuthProtectedResourceMetadataUrl(new URL(resource));
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: TOOL_AUTH_REQUIRED_TEXT }],
        isError: true,
        resultType: "complete",
        _meta: {
          "mcp/www_authenticate": [bearerChallenge(metadataUrl)],
          [SERVER_INFO_META_KEY]: SERVER_INFO,
        },
      },
    }),
    {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
    },
  );
}

// Everything the MCP handler sees about the caller comes from the verified
// token and the membership row: the raw token is kept only for the SDK's
// AuthInfo, and the identity is passed in an internal field no tool argument
// can reach.
function authInfoFor(
  request: Request,
  claims: Record<string, unknown>,
  identity: Identity,
  resource: string,
): AuthInfo | null {
  const clientId =
    typeof claims.azp === "string" && claims.azp.length > 0
      ? claims.azp
      : typeof claims.client_id === "string" && claims.client_id.length > 0
        ? claims.client_id
        : "";
  if (clientId.length === 0) {
    return null;
  }

  const authInfo: AuthInfo = {
    token: bearerTokenOf(request),
    clientId,
    scopes: scopesFromClaim(claims.scope),
    resource: new URL(resource),
    extra: { identity },
  };
  if (typeof claims.exp === "number" && Number.isFinite(claims.exp)) {
    authInfo.expiresAt = claims.exp;
  }
  return authInfo;
}

export default {
  async fetch(request, env, _ctx) {
    const { pathname } = new URL(request.url);

    if (pathname === MCP_PATH) {
      // The modern MCP route is POST only. Reject other methods before doing
      // any auth or MCP work, so no legacy session route is exposed.
      if (request.method !== "POST") {
        return methodNotAllowedResponse();
      }

      let authEnv: AuthEnv;
      try {
        authEnv = authEnvFrom(env);
      } catch (error) {
        return invalidAuthEnvResponse(error);
      }

      const auth = createAuth(authEnv);
      const resource = `${authEnv.BETTER_AUTH_URL}${MCP_PATH}`;
      const protect = requireMcpAuth(
        auth,
        async (authenticatedRequest, claims) => {
          const userId = typeof claims.sub === "string" ? claims.sub : "";
          if (userId.length === 0) {
            return forbiddenResponse(
              "Your access token does not identify a user. Reconnect to continue.",
            );
          }

          // The company comes only from the verified token's org_id claim,
          // which the authorization server set from the company chosen at
          // consent time; no request field or tool argument can change it.
          const orgId = typeof claims.org_id === "string" ? claims.org_id : "";
          if (orgId.length === 0) {
            return forbiddenResponse(
              "Your access token is not linked to a company. Reconnect and choose a company.",
            );
          }

          // Re-read the membership and role on every request, so a removal or
          // demotion takes effect on the next call rather than when the token
          // expires.
          let membership: Membership | null;
          try {
            membership = await findMembership(authEnv.AUTH_DB, userId, orgId);
          } catch {
            return mcpErrorResponse(
              500,
              -32603,
              "Could not check your company membership. Try again in a moment.",
            );
          }
          if (
            !membership ||
            typeof membership.role !== "string" ||
            membership.role.length === 0
          ) {
            return forbiddenResponse(
              "You are not a member of this company. Reconnect and choose another company.",
            );
          }

          const identity: Identity = {
            userId,
            orgId,
            role: membership.role,
          };
          const authInfo = authInfoFor(
            authenticatedRequest,
            claims as Record<string, unknown>,
            identity,
            resource,
          );
          if (!authInfo) {
            return forbiddenResponse(
              "Your access token is missing its client identity. Reconnect to continue.",
            );
          }

          return handler.fetch(authenticatedRequest, { authInfo });
        },
        { resource },
      );
      // Clone before auth runs: on a 401 we re-read the body to see whether
      // this was a tool call that needs the tool-level OAuth challenge.
      const requestForInspection = request.clone();
      const response = await protect(request);
      if (response.status !== 401) {
        return response;
      }
      const toolCall = await toolCallIdOf(requestForInspection);
      return toolCall
        ? unauthenticatedToolCallResponse(toolCall.id, resource)
        : response;
    }

    // Everything else is Better Auth: its own endpoints, the OAuth discovery
    // documents the mcp() plugin adds, and the redirects they point at. The
    // instance is built per request because a Worker's bindings only exist
    // while a request is being served.
    let authEnv: AuthEnv;
    try {
      authEnv = authEnvFrom(env);
    } catch (error) {
      return invalidAuthEnvResponse(error);
    }

    // One auth instance per request serves both the Worker's own pages and
    // Better Auth's endpoints, so the pages do not build a second instance.
    const auth = createAuth(authEnv);
    const page = await handlePage(request, auth, authEnv);
    if (page) return page;
    return auth.handler(request);
  },
} satisfies ExportedHandler<Env>;
