import { runAudited } from "./audit.js";
import { AllureApiClient } from "./client.js";
import { createAttachmentTools } from "./tools/attachments.js";
import { createAuditTools } from "./tools/audit.js";
import { createInsightTools } from "./tools/insights.js";
import { createLaunchTools } from "./tools/launches.js";
import { createTestCaseTools } from "./tools/test-cases.js";
import { createTestPlanTools } from "./tools/test-plans.js";
import { createTestResultTools } from "./tools/test-results.js";
import { McpToolAnnotations, McpToolDefinition, ToolHandler } from "./tools/types.js";

const READ_ONLY = /^(get_|list_|search_|triage_|compare_)/;
// Writes that remove or overwrite existing data (as opposed to adding to it).
const DESTRUCTIVE = /^(delete_|merge_|rename_|remove_|bulk_set_|set_test_case_tags|set_test_case_issues|close_launch|update_)/;
// Writes where repeating the same call leaves the same state (PATCH/replace semantics), unlike create_/add_/run_.
const IDEMPOTENT = /^(update_|set_|bulk_set_|remove_|close_launch|reopen_launch|restore_test_case|assign_test_result|resolve_test_result)/;

export function annotationsFor(name: string): McpToolAnnotations {
  if (READ_ONLY.test(name)) {
    return { readOnlyHint: true, openWorldHint: false };
  }
  return { readOnlyHint: false, destructiveHint: DESTRUCTIVE.test(name), idempotentHint: IDEMPOTENT.test(name), openWorldHint: false };
}

export function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

export function buildToolRegistry(
  client: AllureApiClient,
): { tools: McpToolDefinition[]; handlers: Map<string, ToolHandler> } {
  const bundles = [
    createTestCaseTools(client),
    createLaunchTools(client),
    createTestResultTools(client),
    createTestPlanTools(client),
    createInsightTools(client),
    createAttachmentTools(client),
    createAuditTools(),
  ];

  const tools: McpToolDefinition[] = [];
  const handlers = new Map<string, ToolHandler>();
  for (const bundle of bundles) {
    const annotated = bundle.tools.map((tool) => ({ ...tool, annotations: tool.annotations ?? annotationsFor(tool.name) }));
    tools.push(...annotated);
    for (const [name, handler] of Object.entries(bundle.handlers)) {
      const readOnly = annotated.find((tool) => tool.name === name)?.annotations.readOnlyHint === true;
      // Every non-read call leaves one line in the write audit log, whatever the outcome.
      handlers.set(name, readOnly ? handler : (args: unknown) => runAudited(name, args, () => handler(args)));
    }
  }

  return { tools, handlers };
}
