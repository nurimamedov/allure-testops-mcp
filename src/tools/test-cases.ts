import type { AllureApiClient } from "../client.js";
import * as api from "../api/test-cases.js";
import type { ToolBundle } from "./types.js";
import { AQL_EXAMPLES, AQL_SYNTAX } from "./aql.js";
import {
  MAX_VERIFIED_TEST_CASES,
  mergeCustomFieldValuesVerified,
  removeCustomFieldsVerified,
  resolveLayerId,
  resolveStatusId,
  setTestCaseLayer,
  setTestCaseStatus,
  writeCustomFieldsVerified,
} from "./safe-writes.js";
import {
  CREATE_TEST_CASE,
  UPDATE_TEST_CASE,
  assertHasFields,
  assertValidDto,
  collectDtoBody,
  dtoInputSchema,
  dtoRequiredSummary,
} from "./dto-input.js";
import {
  asObject,
  ensureProjectIdInPayload,
  getOptionalBoolean,
  getOptionalNumber,
  getOptionalString,
  getOptionalStringArray,
  DEFAULT_TEST_CASE_FIELDS,
  projectPage,
  getRequiredId,
  getRequiredNumber,
  getRequiredString,
  pickPagination,
  resolveProjectId,
  summarizeTestCaseChanges,
} from "./utils.js";

type ToolObject = Record<string, unknown>;
type BulkTag = { id?: number; name?: string };
type BulkExternalLink = { url: string; name?: string; type?: string };

function asArray(value: unknown): unknown[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new Error("Expected an array.");
  }
  return value;
}

function getBulkIdList(
  args: ToolObject,
  singleKey: string,
  multipleKey: string,
  entityLabel: string,
): number[] {
  const ids: number[] = [];

  const single = args[singleKey];
  if (single !== undefined) {
    if (typeof single !== "number" || Number.isNaN(single)) {
      throw new Error(`"${singleKey}" must be a number when provided.`);
    }
    ids.push(single);
  }

  const multiple = args[multipleKey];
  if (multiple !== undefined) {
    const values = asArray(multiple);
    if (!values || values.some((item) => typeof item !== "number" || Number.isNaN(item))) {
      throw new Error(`"${multipleKey}" must be an array of numbers when provided.`);
    }
    ids.push(...(values as number[]));
  }

  if (ids.length === 0) {
    throw new Error(
      `Either "${singleKey}" or "${multipleKey}" must be provided with at least one ${entityLabel} ID.`,
    );
  }

  return [...new Set(ids)];
}

function normalizeBulkTags(args: ToolObject): BulkTag[] {
  const items: unknown[] = [];
  if (args.tag !== undefined) {
    items.push(args.tag);
  }
  if (args.tags !== undefined) {
    const tags = asArray(args.tags);
    if (!tags) {
      throw new Error("\"tags\" must be an array when provided.");
    }
    items.push(...tags);
  }

  if (items.length === 0) {
    throw new Error("Either \"tag\" or \"tags\" must be provided with at least one tag.");
  }

  return items.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`"tags[${index}]" must be an object.`);
    }
    const row = item as ToolObject;
    const id = typeof row.id === "number" ? row.id : undefined;
    const name = typeof row.name === "string" ? row.name : undefined;
    if (id === undefined && (name === undefined || name.trim().length === 0)) {
      throw new Error(`"tags[${index}]" must include at least one of "id" or non-empty "name".`);
    }
    return {
      ...(id !== undefined ? { id } : {}),
      ...(name !== undefined ? { name } : {}),
    };
  });
}

function normalizeBulkExternalLinks(args: ToolObject): BulkExternalLink[] {
  const items: unknown[] = [];
  if (args.link !== undefined) {
    items.push(args.link);
  }
  if (args.links !== undefined) {
    const links = asArray(args.links);
    if (!links) {
      throw new Error("\"links\" must be an array when provided.");
    }
    items.push(...links);
  }

  if (items.length === 0) {
    throw new Error("Either \"link\" or \"links\" must be provided with at least one external link.");
  }

  return items.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`"links[${index}]" must be an object.`);
    }
    const row = item as ToolObject;
    const url = typeof row.url === "string" ? row.url.trim() : "";
    if (url.length === 0) {
      throw new Error(`"links[${index}].url" must be a non-empty string.`);
    }
    const name = row.name;
    if (name !== undefined && typeof name !== "string") {
      throw new Error(`"links[${index}].name" must be a string when provided.`);
    }
    const type = row.type;
    if (type !== undefined && typeof type !== "string") {
      throw new Error(`"links[${index}].type" must be a string when provided.`);
    }
    return {
      url,
      ...(typeof name === "string" ? { name } : {}),
      ...(typeof type === "string" ? { type } : {}),
    };
  });
}

export function createTestCaseTools(
  client: AllureApiClient,
): ToolBundle {
  const tools = [
    {
      name: "list_test_cases",
      description: "List test cases for a project.",
      inputSchema: {
        type: "object" as const,
        properties: {
          projectId: { type: "number" },
          projectName: {
            type: "string",
            description: "Project name (alternative to projectId).",
          },
          search: { type: "string" },
          filterId: { type: "number" },
          fields: {
            type: "array",
            items: { type: "string" },
            description: 'Fields per test case; default id, name, automated, testLayer, status, tags, deleted, createdDate. ["*"] = full DTO (≈5 KB each).',
          },
          page: { type: "number" },
          size: { type: "number" },
          sort: { type: "array", items: { type: "string" } },
        },
      },
    },
    {
      name: "search_test_cases",
      description:
        "Search test cases by AQL. " + AQL_SYNTAX +
        " Examples: " + AQL_EXAMPLES.testCases.join(" | ") +
        ". Use page/size for pagination.",
      inputSchema: {
        type: "object" as const,
        properties: {
          projectId: { type: "number" },
          projectName: {
            type: "string",
            description: "Project name (alternative to projectId).",
          },
          rql: {
            type: "string",
            description:
              'AQL query, e.g. name ~= "login" and tag = "smoke". Plain ~ is auto-rewritten to ~=.',
          },
          fields: {
            type: "array",
            items: { type: "string" },
            description: 'Fields per test case; default id, name, automated, testLayer, status, tags, deleted, createdDate. ["*"] = full DTO (≈5 KB each).',
          },
          page: { type: "number", description: "Page number (0-based)." },
          size: { type: "number", description: "Page size (default varies by server)." },
          sort: { type: "array", items: { type: "string" } },
        },
        required: ["rql"],
      },
    },
    {
      name: "get_test_case",
      description: "Get a test case including precondition. Pass id, not testCaseId.",
      inputSchema: {
        type: "object" as const,
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "create_test_case",
      description:
        "Create a new test case (POST /testcase, TestCaseCreateDto). Pass DTO fields as arguments. " +
        dtoRequiredSummary(CREATE_TEST_CASE) +
        " Unknown fields and wrong types are rejected before any request.",
      inputSchema: dtoInputSchema(CREATE_TEST_CASE),
    },
    {
      name: "update_test_case",
      description:
        "Update an existing test case (PATCH /testcase/{id}, TestCasePatchDto). Send only the fields that change. " +
        "WARNING: customFields, tags, links and members REPLACE the whole list — anything not included is removed. " +
        "To update a single custom field safely, use set_test_case_custom_fields or " +
        "bulk_set_test_case_custom_fields instead; for layer/status prefer set_test_case_layer / set_test_case_status.",
      inputSchema: dtoInputSchema(UPDATE_TEST_CASE),
    },
    {
      name: "delete_test_case",
      description: "Delete a test case by ID.",
      inputSchema: {
        type: "object" as const,
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "add_test_case_tags_bulk",
      description:
        "Add one or multiple tags to one or multiple test cases using bulk API.",
      inputSchema: {
        type: "object" as const,
        properties: {
          projectId: { type: "number" },
          projectName: {
            type: "string",
            description: "Project name (alternative to projectId).",
          },
          testCaseId: { type: "number" },
          testCaseIds: { type: "array", items: { type: "number" } },
          tag: { type: "object", additionalProperties: true },
          tags: { type: "array", items: { type: "object" } },
        },
      },
    },
    {
      name: "remove_test_case_tags_bulk",
      description:
        "Remove one or multiple tags from one or multiple test cases using bulk API.",
      inputSchema: {
        type: "object" as const,
        properties: {
          projectId: { type: "number" },
          projectName: {
            type: "string",
            description: "Project name (alternative to projectId).",
          },
          testCaseId: { type: "number" },
          testCaseIds: { type: "array", items: { type: "number" } },
          tagId: { type: "number" },
          tagIds: { type: "array", items: { type: "number" } },
        },
      },
    },
    {
      name: "add_test_case_external_links_bulk",
      description:
        "Add one or multiple external links to one or multiple test cases using bulk API.",
      inputSchema: {
        type: "object" as const,
        properties: {
          projectId: { type: "number" },
          projectName: {
            type: "string",
            description: "Project name (alternative to projectId).",
          },
          testCaseId: { type: "number" },
          testCaseIds: { type: "array", items: { type: "number" } },
          link: { type: "object", additionalProperties: true },
          links: { type: "array", items: { type: "object" } },
        },
      },
    },
    {
      name: "get_test_case_overview",
      description: "Get test case overview data.",
      inputSchema: {
        type: "object" as const,
        properties: { testCaseId: { type: "number" } },
        required: ["testCaseId"],
      },
    },
    {
      name: "get_test_case_history",
      description: "Get test case run history.",
      inputSchema: {
        type: "object" as const,
        properties: {
          id: { type: "number" },
          page: { type: "number" },
          size: { type: "number" },
          sort: { type: "array", items: { type: "string" } },
        },
        required: ["id"],
      },
    },
    {
      name: "get_test_case_scenario",
      description: "Get the full scenario by id. To limit output, pass offset or limit for a slice of top-level steps with explicit coverage.",
      inputSchema: {
        type: "object" as const,
        properties: {
          id: { type: "number" },
          offset: { type: "integer", minimum: 0, description: "First top-level step (zero-based)." },
          limit: { type: "integer", minimum: 1, maximum: 100, description: "Steps per slice, default 10 when offset is set." },
        },
        required: ["id"],
      },
    },
    {
      name: "get_test_case_changes",
      description:
        "Edit log of a test case, newest first: changeId, date, user, action and the changed fields (scenario = steps). " +
        "changes[0].changeId is the version marker of the card: lastModifiedDate does not move on step-only edits. " +
        "This is not the run history (get_test_case_history) and not this server's write log (list_recent_writes).",
      inputSchema: {
        type: "object" as const,
        properties: {
          testCaseId: { type: "number" },
          size: { type: "number", description: "Number of latest changes, 1-50. Default 1." },
        },
        required: ["testCaseId"],
      },
    },
    {
      name: "get_test_case_tags",
      description: "Get tags assigned to a test case.",
      inputSchema: {
        type: "object" as const,
        properties: { testCaseId: { type: "number" } },
        required: ["testCaseId"],
      },
    },
    {
      name: "set_test_case_tags",
      description: "Set tags for a test case.",
      inputSchema: {
        type: "object" as const,
        properties: {
          testCaseId: { type: "number" },
          payload: { type: "array", items: { type: "object" } },
        },
        required: ["testCaseId", "payload"],
      },
    },
    {
      name: "get_test_case_issues",
      description: "Get linked issues for a test case.",
      inputSchema: {
        type: "object" as const,
        properties: { testCaseId: { type: "number" } },
        required: ["testCaseId"],
      },
    },
    {
      name: "set_test_case_issues",
      description: "Set linked issues for a test case.",
      inputSchema: {
        type: "object" as const,
        properties: {
          testCaseId: { type: "number" },
          payload: { type: "array", items: { type: "object" } },
        },
        required: ["testCaseId", "payload"],
      },
    },
    {
      name: "restore_test_case",
      description: "Restore a deleted test case.",
      inputSchema: {
        type: "object" as const,
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "list_project_custom_fields",
      description: "List custom fields configured for a project.",
      inputSchema: {
        type: "object" as const,
        properties: {
          projectId: { type: "number" },
          projectName: {
            type: "string",
            description: "Project name (alternative to projectId).",
          },
          query: { type: "string" },
          page: { type: "number" },
          size: { type: "number" },
          sort: { type: "array", items: { type: "string" } },
        },
      },
    },
    {
      name: "list_custom_field_values",
      description: "List values for a custom field in a project.",
      inputSchema: {
        type: "object" as const,
        properties: {
          projectId: { type: "number" },
          projectName: {
            type: "string",
            description: "Project name (alternative to projectId).",
          },
          customFieldId: { type: "number" },
          query: { type: "string" },
          global: { type: "boolean" },
          testCaseSearch: { type: "string" },
          page: { type: "number" },
          size: { type: "number" },
          sort: { type: "array", items: { type: "string" } },
        },
        required: ["customFieldId"],
      },
    },
    {
      name: "get_test_case_custom_fields",
      description: "Get custom field values for a test case.",
      inputSchema: {
        type: "object" as const,
        properties: {
          testCaseId: { type: "number" },
          projectId: { type: "number" },
          projectName: {
            type: "string",
            description: "Project name (alternative to projectId).",
          },
        },
        required: ["testCaseId"],
      },
    },
    {
      name: "set_test_case_custom_fields",
      description:
        "Add custom field values for a test case via bulk API. " +
        "NOTE: This ADDS values without removing existing ones. For multi-select fields, " +
        "the test case may end up with both old and new values. " +
        "To replace values, use remove_test_case_custom_fields first, then this tool. " +
        "Or use bulk_set_test_case_custom_fields with mode=\"replace\". " +
        "Supports grouped values [{ customField: { id }, values: [{ id|name }] }] " +
        "and flat values [{ id|name, customField: { id } }].",
      inputSchema: {
        type: "object" as const,
        properties: {
          testCaseId: { type: "number" },
          projectId: { type: "number" },
          projectName: {
            type: "string",
            description: "Project name (alternative to projectId).",
          },
          payload: { type: "array", items: { type: "object" } },
        },
        required: ["testCaseId", "payload"],
      },
    },
    {
      name: "remove_test_case_custom_fields",
      description:
        "Remove custom field values from one or multiple test cases via bulk API. " +
        "Pass the custom field IDs whose values should be cleared from the specified test cases.",
      inputSchema: {
        type: "object" as const,
        properties: {
          projectId: { type: "number" },
          projectName: {
            type: "string",
            description: "Project name (alternative to projectId).",
          },
          testCaseId: { type: "number", description: "Single test case ID." },
          testCaseIds: { type: "array", items: { type: "number" }, description: "Multiple test case IDs." },
          customFieldId: { type: "number", description: "Single custom field ID to clear." },
          customFieldIds: { type: "array", items: { type: "number" }, description: "Multiple custom field IDs to clear." },
        },
      },
    },
    {
      name: "bulk_set_test_case_custom_fields",
      description:
        "Set custom field values on multiple test cases at once. " +
        "When mode is \"replace\" (default), existing values for the specified fields are removed " +
        "before adding new ones, preventing unintended data accumulation. " +
        "Verified write: the payload, fields and value ids are validated before any change, current values are snapshotted, " +
        "and every test case is read back; the result reports ok, mismatches and the snapshot for manual restore. " +
        `At most ${MAX_VERIFIED_TEST_CASES} test cases per call. ` +
        "When mode is \"add\", values are added without removing existing ones. " +
        "Payload format: [{ customField: { id }, values: [{ id|name }] }] or " +
        "[{ id|name, customField: { id } }].",
      inputSchema: {
        type: "object" as const,
        properties: {
          projectId: { type: "number" },
          projectName: {
            type: "string",
            description: "Project name (alternative to projectId).",
          },
          testCaseId: { type: "number", description: "Single test case ID." },
          testCaseIds: { type: "array", items: { type: "number" }, description: "Multiple test case IDs." },
          mode: {
            type: "string",
            enum: ["replace", "add"],
            description: "\"replace\" (default): removes existing values for the specified fields before adding. \"add\": appends without removing.",
          },
          payload: { type: "array", items: { type: "object" } },
        },
        required: ["payload"],
      },
    },
    {
      name: "delete_custom_field_value",
      description:
        "Delete a custom field value definition. The value must not be in use by any test cases. " +
        "Use this to clean up orphaned values after reorganizing test cases.",
      inputSchema: {
        type: "object" as const,
        properties: {
          valueId: { type: "number", description: "The ID of the custom field value to delete." },
        },
        required: ["valueId"],
      },
    },
    {
      name: "rename_custom_field_value",
      description:
        "Rename a custom field value. All test cases using this value will automatically reflect the new name.",
      inputSchema: {
        type: "object" as const,
        properties: {
          valueId: { type: "number", description: "The ID of the custom field value to rename." },
          name: { type: "string", description: "The new name for the value." },
        },
        required: ["valueId", "name"],
      },
    },
    {
      name: "set_test_case_layer",
      description: "Set a test case's test layer by id or exact name (e.g. \"Automated\"); reads back and reports before/after.",
      inputSchema: {
        type: "object" as const,
        properties: {
          testCaseId: { type: "number" },
          layerId: { type: "number" },
          layerName: { type: "string", description: "Exact layer name, resolved via /testlayer/suggest." },
        },
        required: ["testCaseId"],
      },
    },
    {
      name: "set_test_case_status",
      description: "Set a test case's workflow status by id or exact name (e.g. \"Active\"); reads back and reports before/after.",
      inputSchema: {
        type: "object" as const,
        properties: {
          testCaseId: { type: "number" },
          statusId: { type: "number" },
          statusName: { type: "string", description: "Exact status name, resolved via /status/suggest." },
        },
        required: ["testCaseId"],
      },
    },
    {
      name: "merge_custom_field_values",
      description:
        "Merge two custom field values: add the target value to every test case that has the source value (all pages), " +
        "verify each test case, and delete the source value only if all were verified. Nothing is removed before that.",
      inputSchema: {
        type: "object" as const,
        properties: {
          projectId: { type: "number" },
          projectName: {
            type: "string",
            description: "Project name (alternative to projectId).",
          },
          customFieldId: { type: "number", description: "The custom field ID (e.g. -2 for Feature)." },
          sourceValueId: { type: "number", description: "The value to merge FROM (will be deleted)." },
          targetValueId: { type: "number", description: "The value to merge INTO (will be kept)." },
        },
        required: ["customFieldId", "sourceValueId", "targetValueId"],
      },
    },
    {
      name: "search_test_cases_by_missing_field",
      description:
        "Find test cases where a specific custom field is not set. " +
        "Convenience wrapper that builds the RQL query cf[\"FieldName\"] is empty.",
      inputSchema: {
        type: "object" as const,
        properties: {
          projectId: { type: "number" },
          projectName: {
            type: "string",
            description: "Project name (alternative to projectId).",
          },
          fieldName: { type: "string", description: "The custom field name (e.g. \"Feature\", \"Suite\")." },
          additionalRql: {
            type: "string",
            description: "Optional extra RQL filter to combine with the missing-field condition using AND.",
          },
          page: { type: "number", description: "Page number (0-based)." },
          size: { type: "number", description: "Page size." },
          sort: { type: "array", items: { type: "string" } },
        },
        required: ["fieldName"],
      },
    },
  ];

  const handlers = {
    list_test_cases: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const projectId = await resolveProjectId(args, client);
      const page = await api.listTestCases(client, projectId, {
        search: getOptionalString(args, "search"),
        filterId: getOptionalNumber(args, "filterId"),
        ...pickPagination(args),
      });
      return projectPage(page, getOptionalStringArray(args, "fields"), DEFAULT_TEST_CASE_FIELDS);
    },
    search_test_cases: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const projectId = await resolveProjectId(args, client);
      const page = await api.searchTestCases(client, projectId, getRequiredString(args, "rql"), {
        ...pickPagination(args),
      });
      return projectPage(page, getOptionalStringArray(args, "fields"), DEFAULT_TEST_CASE_FIELDS);
    },
    get_test_case: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      return api.getTestCase(client, getRequiredId(args));
    },
    create_test_case: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const body = ensureProjectIdInPayload(collectDtoBody(args, CREATE_TEST_CASE, "POST", "/api/testcase"), client);
      assertValidDto(CREATE_TEST_CASE.dto, body, "POST", "/api/testcase");
      return api.createTestCase(client, body);
    },
    update_test_case: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const id = getRequiredId(args);
      const path = `/api/testcase/${id}`;
      const body = collectDtoBody(args, UPDATE_TEST_CASE, "PATCH", path);
      assertHasFields(UPDATE_TEST_CASE.dto, body, "PATCH", path);
      assertValidDto(UPDATE_TEST_CASE.dto, body, "PATCH", path);
      return api.updateTestCase(client, id, body);
    },
    delete_test_case: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      return api.deleteTestCase(client, getRequiredId(args));
    },
    add_test_case_tags_bulk: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const projectId = await resolveProjectId(args, client);
      const testCaseIds = getBulkIdList(args, "testCaseId", "testCaseIds", "test case");
      const tags = normalizeBulkTags(args);
      return api.addTagsToTestCases(client, projectId, testCaseIds, tags);
    },
    remove_test_case_tags_bulk: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const projectId = await resolveProjectId(args, client);
      const testCaseIds = getBulkIdList(args, "testCaseId", "testCaseIds", "test case");
      const tagIds = getBulkIdList(args, "tagId", "tagIds", "tag");
      return api.removeTagsFromTestCases(client, projectId, testCaseIds, tagIds);
    },
    add_test_case_external_links_bulk: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const projectId = await resolveProjectId(args, client);
      const testCaseIds = getBulkIdList(args, "testCaseId", "testCaseIds", "test case");
      const links = normalizeBulkExternalLinks(args);
      return api.addExternalLinksToTestCases(client, projectId, testCaseIds, links);
    },
    get_test_case_overview: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      return api.getTestCaseOverview(client, getRequiredId(args, "testCaseId"));
    },
    get_test_case_history: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      return api.getTestCaseHistory(client, getRequiredId(args), pickPagination(args));
    },
    get_test_case_scenario: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const id = getRequiredId(args);
      if (args.offset === undefined && args.limit === undefined) return api.getTestCaseScenario(client, id);
      const offset = getOptionalNumber(args, "offset") ?? 0;
      const limit = getOptionalNumber(args, "limit") ?? 10;
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        throw new Error("Expected integer offset >= 0 and integer limit 1..100.");
      }
      const data = await api.getTestCaseScenario(client, id) as { steps?: unknown[] } | null;
      if (!Array.isArray(data?.steps)) throw new Error("Expected scenario.steps for a partial read.");
      const steps = data.steps.slice(offset, offset + limit);
      const total = data.steps.length;
      const hasMore = offset + steps.length < total;
      return { steps, offset, total, hasMore, truncated: offset > 0 || hasMore,
        nextOffset: hasMore ? offset + steps.length : null };
    },
    get_test_case_changes: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const testCaseId = getRequiredId(args, "testCaseId");
      const size = Math.min(Math.max(Math.trunc(getOptionalNumber(args, "size") ?? 1), 1), 50);
      return { testCaseId, changes: summarizeTestCaseChanges(await api.getTestCaseChanges(client, testCaseId, size)) };
    },
    get_test_case_tags: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      return api.getTestCaseTags(client, getRequiredId(args, "testCaseId"));
    },
    set_test_case_tags: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      return api.setTestCaseTags(client, getRequiredId(args, "testCaseId"), args.payload);
    },
    get_test_case_issues: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      return api.getTestCaseIssues(client, getRequiredId(args, "testCaseId"));
    },
    set_test_case_issues: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      return api.setTestCaseIssues(client, getRequiredId(args, "testCaseId"), args.payload);
    },
    restore_test_case: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      return api.restoreTestCase(client, getRequiredId(args));
    },
    list_project_custom_fields: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const projectId = await resolveProjectId(args, client);
      return api.listProjectCustomFields(client, projectId, {
        query: getOptionalString(args, "query"),
        ...pickPagination(args),
      });
    },
    list_custom_field_values: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const projectId = await resolveProjectId(args, client);
      return api.listCustomFieldValues(
        client,
        projectId,
        getRequiredId(args, "customFieldId"),
        {
        query: getOptionalString(args, "query"),
        global: getOptionalBoolean(args, "global"),
        testCaseSearch: getOptionalString(args, "testCaseSearch"),
        ...pickPagination(args),
        },
      );
    },
    get_test_case_custom_fields: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const projectId = await resolveProjectId(args, client);
      return api.getTestCaseCustomFields(client, getRequiredId(args, "testCaseId"), projectId);
    },
    set_test_case_custom_fields: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const projectId = await resolveProjectId(args, client);
      const testCaseId = getRequiredId(args, "testCaseId");
      return writeCustomFieldsVerified(client, projectId, [testCaseId], args.payload, "add");
    },
    remove_test_case_custom_fields: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const projectId = await resolveProjectId(args, client);
      const testCaseIds = getBulkIdList(args, "testCaseId", "testCaseIds", "test case");
      const customFieldIds = getBulkIdList(args, "customFieldId", "customFieldIds", "custom field");
      return removeCustomFieldsVerified(client, projectId, testCaseIds, customFieldIds);
    },
    bulk_set_test_case_custom_fields: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const projectId = await resolveProjectId(args, client);
      const testCaseIds = getBulkIdList(args, "testCaseId", "testCaseIds", "test case");
      const mode = getOptionalString(args, "mode") ?? "replace";
      if (mode !== "replace" && mode !== "add") {
        throw new Error('"mode" must be "replace" or "add".');
      }
      return writeCustomFieldsVerified(client, projectId, testCaseIds, args.payload, mode);
    },
    delete_custom_field_value: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      return api.deleteCustomFieldValue(client, getRequiredId(args, "valueId"));
    },
    rename_custom_field_value: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      return api.renameCustomFieldValue(
        client,
        getRequiredId(args, "valueId"),
        getRequiredString(args, "name"),
      );
    },
    set_test_case_layer: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const layerId = await resolveLayerId(client, getOptionalNumber(args, "layerId"), getOptionalString(args, "layerName"));
      return setTestCaseLayer(client, getRequiredId(args, "testCaseId"), layerId);
    },
    set_test_case_status: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const statusId = await resolveStatusId(client, getOptionalNumber(args, "statusId"), getOptionalString(args, "statusName"));
      return setTestCaseStatus(client, getRequiredId(args, "testCaseId"), statusId);
    },
    merge_custom_field_values: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const projectId = await resolveProjectId(args, client);
      const customFieldId = getRequiredNumber(args, "customFieldId");
      const sourceValueId = getRequiredNumber(args, "sourceValueId");
      const targetValueId = getRequiredNumber(args, "targetValueId");

      return mergeCustomFieldValuesVerified(client, projectId, customFieldId, sourceValueId, targetValueId);
    },
    search_test_cases_by_missing_field: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const projectId = await resolveProjectId(args, client);
      const fieldName = getRequiredString(args, "fieldName");
      const additionalRql = getOptionalString(args, "additionalRql");

      let rql = `cf["${fieldName}"] is empty`;
      if (additionalRql) {
        rql = `${rql} and ${additionalRql}`;
      }

      const page = await api.searchTestCases(client, projectId, rql, {
        ...pickPagination(args),
      });
      return projectPage(page, getOptionalStringArray(args, "fields"), DEFAULT_TEST_CASE_FIELDS);
    },
  };

  return { tools, handlers };
}
