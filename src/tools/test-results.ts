import type { AllureApiClient } from "../client.js";
import * as api from "../api/test-results.js";
import type { ToolBundle } from "./types.js";
import { resolveLayerId, setTestResultLayer } from "./safe-writes.js";
import { AQL_EXAMPLES, AQL_SYNTAX } from "./aql.js";
import { noteAudit } from "../audit.js";
import {
  CREATE_TEST_RESULT,
  UPDATE_TEST_RESULT,
  assertHasFields,
  assertValidDto,
  collectDtoBody,
  dtoInputSchema,
  dtoRequiredSummary,
  dtoValidationError,
} from "./dto-input.js";
import {
  asObject,
  getObjectPayload,
  getOptionalNumber,
  getOptionalString,
  getRequiredId,
  getRequiredString,
  pickPagination,
  resolveProjectId,
} from "./utils.js";

export function createTestResultTools(
  client: AllureApiClient,
): ToolBundle {
  const tools = [
    {
      name: "list_test_results",
      description: "List test results for a launch.",
      inputSchema: {
        type: "object" as const,
        properties: {
          launchId: { type: "number" },
          search: { type: "string" },
          filterId: { type: "number" },
          page: { type: "number" },
          size: { type: "number" },
          sort: { type: "array", items: { type: "string" } },
        },
        required: ["launchId"],
      },
    },
    {
      name: "search_test_results",
      description: "Search test results by AQL. " + AQL_SYNTAX + " Examples: " + AQL_EXAMPLES.testResults.join(" | "),
      inputSchema: {
        type: "object" as const,
        properties: {
          projectId: { type: "number" },
          projectName: {
            type: "string",
            description: "Project name (alternative to projectId).",
          },
          rql: { type: "string" },
          page: { type: "number" },
          size: { type: "number" },
          sort: { type: "array", items: { type: "string" } },
        },
        required: ["rql"],
      },
    },
    {
      name: "get_test_result",
      description: "Get a test result by ID. Output is compact: no *Html twins, ISO dates, trace cut to app frames unless fullTrace is true.",
      inputSchema: {
        type: "object" as const,
        properties: { id: { type: "number" }, fullTrace: { type: "boolean", description: "Return the whole stack trace." } },
        required: ["id"],
      },
    },
    {
      name: "create_test_result",
      description:
        "Create a new test result (POST /testresult, TestResultCreateDto). Pass DTO fields as arguments. " +
        dtoRequiredSummary(CREATE_TEST_RESULT) +
        " Unknown fields and wrong types are rejected before any request.",
      inputSchema: dtoInputSchema(CREATE_TEST_RESULT),
    },
    {
      name: "update_test_result",
      description:
        "Update an existing test result (PATCH /testresult/{id}, TestResultPatchDto). Send only the fields that change. " +
        "\"name\" is required by the server in every PATCH: pass it to rename, or omit it and the current name is read and sent unchanged " +
        "(the audit log records which). Status is not patchable here; use resolve_test_result. For layer changes prefer set_test_result_layer.",
      inputSchema: dtoInputSchema(UPDATE_TEST_RESULT),
    },
    {
      name: "set_test_result_layer",
      description:
        "Set a test result's test layer by id or exact name. Sends the current name along (PATCH /testresult requires name), " +
        "then reads back and reports before/after.",
      inputSchema: {
        type: "object" as const,
        properties: {
          id: { type: "number", description: "Test result ID." },
          layerId: { type: "number" },
          layerName: { type: "string", description: "Exact layer name, e.g. \"Automated\"." },
        },
        required: ["id"],
      },
    },
    {
      name: "get_test_result_history",
      description: "Get history for a test result.",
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
      name: "assign_test_result",
      description: "Assign a test result. payload must include username.",
      inputSchema: {
        type: "object" as const,
        properties: {
          id: { type: "number" },
          payload: { type: "object", additionalProperties: true },
        },
        required: ["id", "payload"],
      },
    },
    {
      name: "resolve_test_result",
      description: "Resolve a test result. payload must include status.",
      inputSchema: {
        type: "object" as const,
        properties: {
          id: { type: "number" },
          payload: { type: "object", additionalProperties: true },
        },
        required: ["id", "payload"],
      },
    },
  ];

  const handlers = {
    list_test_results: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      return api.listTestResults(client, getRequiredId(args, "launchId"), {
        search: getOptionalString(args, "search"),
        filterId: getOptionalNumber(args, "filterId"),
        ...pickPagination(args),
      });
    },
    search_test_results: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const projectId = await resolveProjectId(args, client);
      return api.searchTestResults(client, projectId, getRequiredString(args, "rql"), {
        ...pickPagination(args),
      });
    },
    get_test_result: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      return api.getTestResult(client, getRequiredId(args));
    },
    create_test_result: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const body = collectDtoBody(args, CREATE_TEST_RESULT, "POST", "/api/testresult");
      assertValidDto(CREATE_TEST_RESULT.dto, body, "POST", "/api/testresult");
      return api.createTestResult(client, body);
    },
    update_test_result: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const id = getRequiredId(args);
      const path = `/api/testresult/${id}`;
      const body = collectDtoBody(args, UPDATE_TEST_RESULT, "PATCH", path);
      assertHasFields(UPDATE_TEST_RESULT.dto, body, "PATCH", path);
      if (body.name === undefined) {
        // TestResultPatchDto.name is required; keep the current name instead of making the caller look it up.
        const current = (await api.getTestResult(client, id)) as { name?: unknown } | undefined;
        if (typeof current?.name !== "string" || current.name.length === 0) {
          throw dtoValidationError(UPDATE_TEST_RESULT.dto, "PATCH", path, ["name: required, and the current test result has no name to keep"]);
        }
        body.name = current.name;
        noteAudit({ nameSource: "current" });
      } else {
        noteAudit({ nameSource: "argument" });
      }
      assertValidDto(UPDATE_TEST_RESULT.dto, body, "PATCH", path);
      return api.updateTestResult(client, id, body);
    },
    set_test_result_layer: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const layerId = await resolveLayerId(client, getOptionalNumber(args, "layerId"), getOptionalString(args, "layerName"));
      return setTestResultLayer(client, getRequiredId(args, "id"), layerId);
    },
    get_test_result_history: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      return api.getTestResultHistory(client, getRequiredId(args), pickPagination(args));
    },
    assign_test_result: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      return api.assignTestResult(client, getRequiredId(args), getObjectPayload(args));
    },
    resolve_test_result: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      return api.resolveTestResult(client, getRequiredId(args), getObjectPayload(args));
    },
  };

  return { tools, handlers };
}
