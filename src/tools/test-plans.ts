import type { AllureApiClient } from "../client.js";
import * as api from "../api/test-plans.js";
import type { ToolBundle } from "./types.js";
import {
  CREATE_TEST_PLAN,
  UPDATE_TEST_PLAN,
  assertHasFields,
  assertValidDto,
  collectDtoBody,
  dtoInputSchema,
  dtoRequiredSummary,
} from "./dto-input.js";
import {
  asObject,
  ensureProjectIdInPayload,
  getOptionalString,
  getRequiredId,
  pickPagination,
  resolveProjectId,
} from "./utils.js";

export function createTestPlanTools(
  client: AllureApiClient,
): ToolBundle {
  const tools = [
    {
      name: "list_test_plans",
      description: "List test plans for a project.",
      inputSchema: {
        type: "object" as const,
        properties: {
          projectId: { type: "number" },
          projectName: {
            type: "string",
            description: "Project name (alternative to projectId).",
          },
          search: { type: "string" },
          page: { type: "number" },
          size: { type: "number" },
          sort: { type: "array", items: { type: "string" } },
        },
      },
    },
    {
      name: "get_test_plan",
      description: "Get a test plan by ID.",
      inputSchema: {
        type: "object" as const,
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "create_test_plan",
      description:
        "Create a new test plan (POST /testplan, TestPlanCreateDto). Pass DTO fields as arguments. " +
        dtoRequiredSummary(CREATE_TEST_PLAN) +
        " Unknown fields and wrong types are rejected before any request.",
      inputSchema: dtoInputSchema(CREATE_TEST_PLAN),
    },
    {
      name: "update_test_plan",
      description: "Update an existing test plan (PATCH /testplan/{id}, TestPlanPatchDto). Send only the fields that change.",
      inputSchema: dtoInputSchema(UPDATE_TEST_PLAN),
    },
    {
      name: "delete_test_plan",
      description: "Delete a test plan by ID.",
      inputSchema: {
        type: "object" as const,
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "run_test_plan",
      description: "Run a test plan by ID.",
      inputSchema: {
        type: "object" as const,
        properties: {
          id: { type: "number" },
          payload: { type: "object", additionalProperties: true },
        },
        required: ["id"],
      },
    },
  ];

  const handlers = {
    list_test_plans: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const projectId = await resolveProjectId(args, client);
      return api.listTestPlans(client, projectId, {
        search: getOptionalString(args, "search"),
        ...pickPagination(args),
      });
    },
    get_test_plan: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      return api.getTestPlan(client, getRequiredId(args));
    },
    create_test_plan: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const body = ensureProjectIdInPayload(collectDtoBody(args, CREATE_TEST_PLAN, "POST", "/api/testplan"), client);
      assertValidDto(CREATE_TEST_PLAN.dto, body, "POST", "/api/testplan");
      return api.createTestPlan(client, body);
    },
    update_test_plan: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const id = getRequiredId(args);
      const path = `/api/testplan/${id}`;
      const body = collectDtoBody(args, UPDATE_TEST_PLAN, "PATCH", path);
      assertHasFields(UPDATE_TEST_PLAN.dto, body, "PATCH", path);
      assertValidDto(UPDATE_TEST_PLAN.dto, body, "PATCH", path);
      return api.updateTestPlan(client, id, body);
    },
    delete_test_plan: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      return api.deleteTestPlan(client, getRequiredId(args));
    },
    run_test_plan: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const payload = args.payload;
      if (
        payload !== undefined &&
        (typeof payload !== "object" || payload === null || Array.isArray(payload))
      ) {
        throw new Error("\"payload\" must be an object when provided.");
      }
      return api.runTestPlan(
        client,
        getRequiredId(args),
        payload as Record<string, unknown> | undefined,
      );
    },
  };

  return { tools, handlers };
}
