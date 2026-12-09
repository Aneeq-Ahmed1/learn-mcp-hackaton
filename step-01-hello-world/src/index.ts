import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

// How the server introduces itself to every MCP client (Claude, ChatGPT).
const SERVER_INFO = { name: "learn-mcp-step-01", version: "0.1.0" };

// Stockroom's customers are mostly in Pakistan, so this is the sensible default.
const DEFAULT_TIMEZONE = "Asia/Karachi";

// The factory runs once per request, so every request gets its own server
// instance and nothing about one caller can leak into another.
function createServer(): McpServer {
  const server = new McpServer(SERVER_INFO);

  server.registerTool(
    "greet",
    {
      title: "Greet a person",
      description:
        "Return a friendly greeting for one person. Use it when the user asks you to greet, welcome or say hello to someone by name.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .describe("The person's name, 1 to 80 characters."),
      }),
      outputSchema: z.object({
        greeting: z.string(),
        name: z.string(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}!`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting, name },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Current local time",
      description:
        "Return the current local time in an IANA timezone such as Asia/Karachi or Europe/London. Use it for questions like 'what time is it in Lahore?'. Defaults to Asia/Karachi.",
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe(
            "IANA timezone name, for example Asia/Karachi or Europe/London. Defaults to Asia/Karachi.",
          ),
      }),
      outputSchema: z.object({
        timezone: z.string(),
        iso: z.string(),
        local: z.string(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone }) => {
      const zone = timezone ?? DEFAULT_TIMEZONE;
      const now = new Date();

      let localTime: string;
      try {
        localTime = new Intl.DateTimeFormat("en-GB", {
          timeZone: zone,
          dateStyle: "medium",
          timeStyle: "medium",
        }).format(now);
      } catch {
        // A bad timezone is a user mistake, not a server fault, so say what to
        // send instead of failing the whole call.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Unknown timezone "${zone}". Use an IANA name such as Asia/Karachi or Europe/London.`,
            },
          ],
        };
      }

      return {
        content: [{ type: "text", text: `${localTime} (${zone})` }],
        structuredContent: {
          timezone: zone,
          iso: now.toISOString(),
          local: localTime,
        },
      };
    },
  );

  return server;
}

// Built once when the isolate starts, because it holds no request data.
// It calls the factory above for each incoming request.
const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
