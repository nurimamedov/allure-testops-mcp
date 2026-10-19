import { AllureApiClient } from "./client.js";
import { createInsightTools } from "./tools/insights.js";
import { createLaunchTools } from "./tools/launches.js";
import { createTestCaseTools } from "./tools/test-cases.js";
import { createTestPlanTools } from "./tools/test-plans.js";
import { createTestResultTools } from "./tools/test-results.js";
import { McpToolAnnotations, McpToolDefinition, ToolHandler } from "./tools/types.js";

const READ_ONLY = /^(get_|list_|search_|triage_)/;
// Writes that remove or overwrite existing data (as opposed to adding to it).
const DESTRUCTIVE = /^(delete_|merge_|rename_|remove_|bulk_set_|set_test_case_tags|set_test_case_issues|close_launch|update_)/;

export function annotationsFor(name: string): McpToolAnnotations {
  if (READ_ONLY.test(name)) {
    return { readOnlyHint: true, openWorldHint: false };
  }
  return { readOnlyHint: false, destructiveHint: DESTRUCTIVE.test(name), openWorldHint: false };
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
  ];

  const tools: McpToolDefinition[] = [];
  const handlers = new Map<string, ToolHandler>();
  for (const bundle of bundles) {
    tools.push(...bundle.tools.map((tool) => ({ ...tool, annotations: tool.annotations ?? annotationsFor(tool.name) })));
    for (const [name, handler] of Object.entries(bundle.handlers)) {
      handlers.set(name, handler);
    }
  }

  return { tools, handlers };
}
