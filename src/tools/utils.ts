import type { AllureApiClient } from "../client.js";
export type ToolArgs = Record<string, unknown>;

export function asObject(args: unknown): ToolArgs {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return {};
  }
  return args as ToolArgs;
}

export function getRequiredNumber(args: ToolArgs, key: string): number {
  const value = args[key];
  if (typeof value !== "number" || Number.isNaN(value)) {
    throw new Error(`"${key}" must be a number.`);
  }
  return value;
}

export function getOptionalNumber(args: ToolArgs, key: string): number | undefined {
  const value = args[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || Number.isNaN(value)) {
    throw new Error(`"${key}" must be a number when provided.`);
  }
  return value;
}

export function getRequiredString(args: ToolArgs, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`"${key}" must be a non-empty string.`);
  }
  return value;
}

export function getOptionalString(args: ToolArgs, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Error(`"${key}" must be a string when provided.`);
  }
  return value;
}

export function getOptionalBoolean(args: ToolArgs, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw new Error(`"${key}" must be a boolean when provided.`);
  }
  return value;
}

export function getOptionalStringArray(
  args: ToolArgs,
  key: string,
): string[] | undefined {
  const value = args[key];
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`"${key}" must be an array of strings when provided.`);
  }
  return value;
}

export function getRequiredId(args: ToolArgs, key = "id"): number {
  if (args[key] === undefined && (key === "id" || key === "testCaseId")) {
    const other = key === "id" ? "testCaseId" : "id";
    if (other in args) throw new Error(`Expected numeric "${key}" for this tool, received "${other}".`);
  }
  return getRequiredNumber(args, key);
}

interface ProjectSuggestDto {
  id?: number;
  name?: string;
}

interface ProjectSuggestResponse {
  content?: ProjectSuggestDto[];
}

export async function resolveProjectId(
  args: ToolArgs,
  client: AllureApiClient,
): Promise<number> {
  const explicitProjectId = getOptionalNumber(args, "projectId");
  if (explicitProjectId !== undefined) {
    return explicitProjectId;
  }

  const projectName = getOptionalString(args, "projectName");
  if (projectName !== undefined) {
    if (projectName.trim().length === 0) {
      throw new Error("\"projectName\" must be a non-empty string when provided.");
    }

    const suggestResponse = await client.get<ProjectSuggestResponse>(
      "/api/project/suggest",
      { query: projectName },
    );

    const projects = Array.isArray(suggestResponse?.content)
      ? suggestResponse.content
      : [];

    const exactMatch = projects.find(
      (project) =>
        typeof project.name === "string" &&
        typeof project.id === "number" &&
        project.name.toLowerCase() === projectName.toLowerCase(),
    );

    if (!exactMatch || typeof exactMatch.id !== "number") {
      throw new Error(
        `Project "${projectName}" not found. Pass "projectId" explicitly or use an exact project name.`,
      );
    }

    return exactMatch.id;
  }

  if (client.defaultProjectId !== undefined) {
    return client.defaultProjectId;
  }

  throw new Error(
    "Project scope is required. Pass \"projectId\" or \"projectName\", or set ALLURE_PROJECT_ID in env.",
  );
}

export function getObjectPayload(
  args: ToolArgs,
  key = "payload",
): Record<string, unknown> {
  const payload = args[key];
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error(`"${key}" must be an object.`);
  }
  return payload as Record<string, unknown>;
}

export function ensureProjectIdInPayload(
  payload: Record<string, unknown>,
  client: AllureApiClient,
): Record<string, unknown> {
  if (payload.projectId !== undefined) {
    return payload;
  }
  if (client.defaultProjectId !== undefined) {
    return { ...payload, projectId: client.defaultProjectId };
  }
  return payload;
}

export function getOptionalObjectPayload(
  args: ToolArgs,
  key = "payload",
): Record<string, unknown> | undefined {
  const payload = args[key];
  if (payload === undefined) {
    return undefined;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error(`"${key}" must be an object when provided.`);
  }
  return payload as Record<string, unknown>;
}

type QueryValue = string | number | boolean | Array<string | number | boolean>;
type QueryParams = Record<string, QueryValue | undefined>;

export function pickPagination(args: ToolArgs): QueryParams {
  return {
    page: getOptionalNumber(args, "page"),
    size: getOptionalNumber(args, "size"),
    sort: getOptionalStringArray(args, "sort"),
  };
}

// Test case DTOs in lists carry description/precondition (≈5 KB each); lists default to an identity projection.
export const DEFAULT_TEST_CASE_FIELDS = ["id", "name", "automated", "testLayer", "status", "tags", "deleted", "createdDate"];

export function projectPage(page: unknown, fields: string[] | undefined, defaults: string[]): unknown {
  const keep = fields ?? defaults;
  if (keep.includes("*") || !page || typeof page !== "object") {
    return page;
  }
  const record = page as Record<string, unknown>;
  if (!Array.isArray(record.content)) {
    return page;
  }
  return {
    ...record,
    content: record.content.map((item) =>
      item && typeof item === "object"
        ? Object.fromEntries(Object.entries(item as Record<string, unknown>).filter(([key]) => keep.includes(key)))
        : item,
    ),
  };
}

export type TestCaseChange = { changeId?: number; date?: string; user?: string; action?: string; fields: string[] };

/** Edit log rows (GET /testcase/audit) reduced to who changed which fields and when; diffs with old and new text are dropped. */
export function summarizeTestCaseChanges(page: unknown): TestCaseChange[] {
  const rows = Array.isArray(page) ? page : ((page as { content?: unknown[] } | undefined)?.content ?? []);
  return rows.map((raw) => {
    const row = (raw ?? {}) as {
      id?: number;
      timestamp?: number;
      username?: string;
      actionType?: string;
      data?: Array<{ type?: string; diff?: Record<string, unknown> }>;
    };
    const data = Array.isArray(row.data) ? row.data : [];
    const fields = data.flatMap((item) => {
      const keys = Object.keys(item?.diff ?? {});
      return keys.length > 0 ? keys : item?.type ? [item.type] : [];
    });
    return {
      changeId: row.id,
      date: typeof row.timestamp === "number" ? new Date(row.timestamp).toISOString() : undefined,
      user: row.username,
      action: row.actionType,
      fields: [...new Set(fields)],
    };
  });
}
