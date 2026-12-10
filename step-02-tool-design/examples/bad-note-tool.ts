// DELIBERATELY BAD EXAMPLE — do not copy this into a real server, and never
// import it from src/index.ts. It lives outside src/ so Wrangler never bundles
// it into the Worker. Read TOOL-DESIGN-COMPARISON.md beside the four real
// tools in src/index.ts.
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// A module-level Map is lost whenever the isolate is recycled, and every copy
// of the Worker has its own. It only appears to work during a local demo.
const notes = new Map<string, unknown>();

export function registerBadNotesTool(server: McpServer) {
  server.registerTool(
    // One vague name for four different jobs: the model cannot tell list from
    // get from create from delete, and "notes" is the only searchable word.
    "notes",
    {
      // No description: the model has to guess what the tool does and when.
      inputSchema: z.object({
        // A free string instead of an enum, so typos become runtime surprises.
        action: z.string().optional(),
        // Everything optional: an empty call is valid, and nothing says what
        // each action actually requires.
        id: z.string().optional(),
        data: z.record(z.string(), z.unknown()).optional(),
      }),
      // No outputSchema and no annotations: hosts cannot validate the response
      // or warn the user before a destructive call.
    },
    async (args) => {
      // Storage lives in memory, so a different Worker copy sees nothing.
      if (args.action === "save") {
        notes.set(args.id ?? "note", args.data ?? {});
        return { content: [{ type: "text", text: "ok" }] };
      }

      if (args.action === "delete") {
        notes.delete(args.id ?? "note");
        return { content: [{ type: "text", text: "ok" }] };
      }

      if (args.action === "get") {
        const note = notes.get(args.id ?? "note");
        // Missing data becomes an exception with no guidance.
        if (note === undefined) throw new Error("ERR_404");
        return { content: [{ type: "text", text: JSON.stringify(note) }] };
      }

      // The default dumps every note, full text included, into the context.
      return {
        content: [{ type: "text", text: JSON.stringify([...notes.entries()]) }],
      };
    },
  );
}
