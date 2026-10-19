import { readRecentWrites } from "../audit.js";
import type { ToolBundle } from "./types.js";
import { asObject, getOptionalNumber, getOptionalString } from "./utils.js";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;

export function createAuditTools(): ToolBundle {
  const tools = [
    {
      name: "list_recent_writes",
      description:
        "Show the local write audit log of this MCP server, newest first: one entry per non-read tool call with tool, ids, " +
        "the HTTP write requests sent (secrets masked), outcome (ok / error kind) and the before/after snapshot of verified writes. " +
        "Local file only; it does not query Allure and does not show changes made outside this server.",
      inputSchema: {
        type: "object" as const,
        properties: {
          limit: { type: "number", description: `Entries to return (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}).` },
          tool: { type: "string", description: "Only entries of this tool, e.g. update_test_result." },
        },
      },
    },
  ];

  const handlers = {
    list_recent_writes: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const limit = Math.max(1, Math.min(Math.floor(getOptionalNumber(args, "limit") ?? DEFAULT_LIMIT), MAX_LIMIT));
      return readRecentWrites(limit, getOptionalString(args, "tool"));
    },
  };

  return { tools, handlers };
}
