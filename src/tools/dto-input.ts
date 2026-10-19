import { AllureApiError } from "../errors.js";
import { DTO_SCHEMAS, type DtoName } from "../generated/dto-schemas.js";
import type { McpToolDefinition } from "./types.js";
import type { ToolArgs } from "./utils.js";

// Typed create/update inputs: DTO fields are top-level tool arguments (schema generated from the instance spec);
// the legacy `payload` object is still accepted with the same fields. Top-level fields win over payload fields.

export interface DtoInputOptions {
  dto: DtoName;
  /** Path id argument for updates, e.g. "id". */
  idParam?: string;
  /** Required DTO fields the server fills when omitted, with the source shown to the model. */
  defaults?: Record<string, string>;
  /** Required DTO fields this tool fills itself when omitted (not required from the caller). */
  autoFilled?: Record<string, string>;
  /** Extra per-field descriptions. */
  notes?: Record<string, string>;
}

export function dtoFields(dto: DtoName): string[] {
  return Object.keys(DTO_SCHEMAS[dto].properties);
}

export function dtoRequired(dto: DtoName): string[] {
  return DTO_SCHEMAS[dto].required ?? [];
}

/** One-line summary for the tool description: required fields and how defaults are filled. */
export function dtoRequiredSummary(options: DtoInputOptions): string {
  const parts = dtoRequired(options.dto).map((field) => {
    const source = options.autoFilled?.[field] ?? options.defaults?.[field];
    return source ? `${field} (${source})` : field;
  });
  return parts.length > 0 ? `Required: ${parts.join(", ")}.` : "All fields optional; send only what changes.";
}

export function dtoInputSchema(options: DtoInputOptions): McpToolDefinition["inputSchema"] {
  const schema = DTO_SCHEMAS[options.dto];
  const properties: Record<string, unknown> = {};
  if (options.idParam) {
    properties[options.idParam] = { type: "number", description: "ID of the entity to update." };
  }
  for (const [name, prop] of Object.entries(schema.properties)) {
    const note = options.notes?.[name] ?? options.autoFilled?.[name] ?? options.defaults?.[name];
    properties[name] = note ? { ...prop, description: note } : prop;
  }
  properties.payload = {
    type: "object",
    additionalProperties: true,
    description:
      `Legacy form of the same ${options.dto} fields as one object (${dtoFields(options.dto).join(", ")}). ` +
      "Top-level fields override payload fields. Unknown fields are rejected.",
  };
  return {
    type: "object",
    properties,
    ...(options.idParam ? { required: [options.idParam] } : {}),
    additionalProperties: false,
  };
}

type JsonSchema = Record<string, unknown> & {
  type?: string;
  enum?: unknown[];
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: string[];
};

function typeProblem(value: unknown, schema: JsonSchema, where: string, problems: string[]): void {
  if (value === null) {
    return;
  }
  switch (schema.type) {
    case "string":
      if (typeof value !== "string") problems.push(`${where}: expected string`);
      else if (typeof schema.minLength === "number" && value.length < schema.minLength) problems.push(`${where}: shorter than ${schema.minLength}`);
      else if (typeof schema.maxLength === "number" && value.length > schema.maxLength) problems.push(`${where}: longer than ${schema.maxLength}`);
      break;
    case "integer":
      if (typeof value !== "number" || !Number.isInteger(value)) problems.push(`${where}: expected integer`);
      break;
    case "number":
      if (typeof value !== "number" || Number.isNaN(value)) problems.push(`${where}: expected number`);
      break;
    case "boolean":
      if (typeof value !== "boolean") problems.push(`${where}: expected boolean`);
      break;
    case "array":
      if (!Array.isArray(value)) problems.push(`${where}: expected array`);
      else if (schema.items) value.forEach((item, index) => typeProblem(item, schema.items as JsonSchema, `${where}[${index}]`, problems));
      break;
    case "object":
      if (!value || typeof value !== "object" || Array.isArray(value)) problems.push(`${where}: expected object`);
      else if (schema.properties) objectProblems(value as Record<string, unknown>, schema, where, problems);
      break;
    default:
      break;
  }
  if (schema.enum && !schema.enum.includes(value)) {
    problems.push(`${where}: must be one of ${schema.enum.join(", ")}`);
  }
}

function objectProblems(value: Record<string, unknown>, schema: JsonSchema, where: string, problems: string[]): void {
  const properties = schema.properties ?? {};
  for (const [key, item] of Object.entries(value)) {
    const prop = properties[key];
    const path = where ? `${where}.${key}` : key;
    if (!prop) {
      problems.push(`${path}: unknown field`);
      continue;
    }
    typeProblem(item, prop, path, problems);
  }
}

/** Returns a list of problems (unknown fields, wrong types, bad enum values, missing required fields). */
export function validateDtoBody(dto: DtoName, body: Record<string, unknown>, requireFields = true): string[] {
  const schema = DTO_SCHEMAS[dto] as JsonSchema;
  const problems: string[] = [];
  objectProblems(body, schema, "", problems);
  if (requireFields) {
    for (const field of schema.required ?? []) {
      if (body[field] === undefined || body[field] === null) {
        problems.push(`${field}: required`);
      }
    }
  }
  return problems;
}

export function dtoValidationError(dto: DtoName, method: string, path: string, problems: string[]): AllureApiError {
  return new AllureApiError({
    kind: "validation",
    method,
    path,
    message: `${dto} payload failed validation`,
    fields: problems,
    hint: `Nothing was sent. Allowed fields: ${dtoFields(dto).join(", ")}.`,
  });
}

/**
 * Merges payload + top-level DTO fields and rejects unknown arguments. Validation of types and required fields is
 * left to the caller (after defaults are applied) via validateDtoBody.
 */
export function collectDtoBody(args: ToolArgs, options: DtoInputOptions, method: string, path: string): Record<string, unknown> {
  const fields = new Set(dtoFields(options.dto));
  const problems: string[] = [];
  const payload = args.payload;
  if (payload !== undefined && (!payload || typeof payload !== "object" || Array.isArray(payload))) {
    problems.push("payload: expected object");
  }
  const body: Record<string, unknown> = { ...((payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {}) as Record<string, unknown>) };
  for (const [key, value] of Object.entries(args)) {
    if (key === "payload" || key === options.idParam) {
      continue;
    }
    if (!fields.has(key)) {
      problems.push(`${key}: unknown argument`);
      continue;
    }
    if (value !== undefined) {
      body[key] = value;
    }
  }
  if (problems.length > 0) {
    throw dtoValidationError(options.dto, method, path, problems);
  }
  return body;
}

export function assertValidDto(dto: DtoName, body: Record<string, unknown>, method: string, path: string): void {
  const problems = validateDtoBody(dto, body);
  if (problems.length > 0) {
    throw dtoValidationError(dto, method, path, problems);
  }
}

export function assertHasFields(dto: DtoName, body: Record<string, unknown>, method: string, path: string): void {
  if (Object.keys(body).length === 0) {
    throw dtoValidationError(dto, method, path, ["no fields to update"]);
  }
}

const PROJECT_DEFAULT = "Project ID; defaults to ALLURE_PROJECT_ID when omitted.";
const CUSTOM_FIELDS_NOTE = "Custom field values like { customField: { id }, id, name }.";
const REPLACE_NOTE = "Replaces the whole list on the entity.";

export const CREATE_TEST_CASE: DtoInputOptions = {
  dto: "TestCaseCreateDto",
  defaults: { projectId: PROJECT_DEFAULT },
  notes: { customFields: CUSTOM_FIELDS_NOTE, testLayerId: "Test layer ID (see set_test_case_layer for name lookup).", statusId: "Workflow status ID." },
};
export const UPDATE_TEST_CASE: DtoInputOptions = {
  dto: "TestCasePatchDto",
  idParam: "id",
  notes: {
    customFields: `${CUSTOM_FIELDS_NOTE} ${REPLACE_NOTE} Prefer set_test_case_custom_fields.`,
    tags: REPLACE_NOTE,
    links: REPLACE_NOTE,
    members: REPLACE_NOTE,
  },
};
export const CREATE_LAUNCH: DtoInputOptions = { dto: "LaunchCreateDto", defaults: { projectId: PROJECT_DEFAULT } };
export const UPDATE_LAUNCH: DtoInputOptions = { dto: "LaunchPatchDto", idParam: "id", notes: { tags: REPLACE_NOTE, links: REPLACE_NOTE, issues: REPLACE_NOTE } };
export const CREATE_TEST_RESULT: DtoInputOptions = {
  dto: "TestResultCreateDto",
  notes: { start: "Epoch milliseconds.", stop: "Epoch milliseconds.", duration: "Milliseconds.", customFields: CUSTOM_FIELDS_NOTE },
};
export const UPDATE_TEST_RESULT: DtoInputOptions = {
  dto: "TestResultPatchDto",
  idParam: "id",
  autoFilled: { name: "Test result name. The server requires it in every PATCH; when omitted, the current name is read and sent unchanged." },
  notes: { customFields: `${CUSTOM_FIELDS_NOTE} ${REPLACE_NOTE}`, tags: REPLACE_NOTE, links: REPLACE_NOTE, members: REPLACE_NOTE },
};
export const CREATE_TEST_PLAN: DtoInputOptions = {
  dto: "TestPlanCreateDto",
  defaults: { projectId: PROJECT_DEFAULT },
  notes: { baseRql: "AQL selecting the plan's test cases, e.g. tag = \"smoke\"." },
};
export const UPDATE_TEST_PLAN: DtoInputOptions = { dto: "TestPlanPatchDto", idParam: "id" };

/** Tool → instance route → DTO. The contract test checks each pair against spec/allure-openapi.json. */
export const TYPED_WRITES: Record<string, { method: "POST" | "PATCH"; path: string; options: DtoInputOptions }> = {
  create_test_case: { method: "POST", path: "/testcase", options: CREATE_TEST_CASE },
  update_test_case: { method: "PATCH", path: "/testcase/{id}", options: UPDATE_TEST_CASE },
  create_launch: { method: "POST", path: "/launch", options: CREATE_LAUNCH },
  update_launch: { method: "PATCH", path: "/launch/{id}", options: UPDATE_LAUNCH },
  create_test_result: { method: "POST", path: "/testresult", options: CREATE_TEST_RESULT },
  update_test_result: { method: "PATCH", path: "/testresult/{id}", options: UPDATE_TEST_RESULT },
  create_test_plan: { method: "POST", path: "/testplan", options: CREATE_TEST_PLAN },
  update_test_plan: { method: "PATCH", path: "/testplan/{id}", options: UPDATE_TEST_PLAN },
};
