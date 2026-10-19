import type { AllureApiClient } from "../client.js";
import * as api from "../api/launches.js";
import type { ToolBundle } from "./types.js";
import { AQL_EXAMPLES, AQL_SYNTAX } from "./aql.js";
import { mapLimit } from "./safe-writes.js";
import {
  CREATE_LAUNCH,
  UPDATE_LAUNCH,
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
  getOptionalStringArray,
  getObjectPayload,
  getOptionalNumber,
  getOptionalString,
  getRequiredId,
  getRequiredString,
  pickPagination,
  resolveProjectId,
} from "./utils.js";

export function createLaunchTools(
  client: AllureApiClient,
): ToolBundle {
  const tools = [
    {
      name: "list_launches",
      description:
        "List launches for a project, newest first by default. branch filters by the branch in the launch name " +
        "(e.g. \"release/1.19.0\"); withStatistic inlines status counts per launch (no N+1 calls needed).",
      inputSchema: {
        type: "object" as const,
        properties: {
          branch: { type: "string", description: "Branch as it appears in the launch name, e.g. release/1.19.0." },
          withStatistic: { type: "boolean", description: "Add per-status counts to every launch." },
          projectId: { type: "number" },
          projectName: {
            type: "string",
            description: "Project name (alternative to projectId).",
          },
          search: { type: "string" },
          filterId: { type: "number" },
          page: { type: "number" },
          size: { type: "number" },
          sort: { type: "array", items: { type: "string" } },
        },
      },
    },
    {
      name: "search_launches",
      description: "Search launches by AQL. " + AQL_SYNTAX + " Examples: " + AQL_EXAMPLES.launches.join(" | "),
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
      name: "get_launch",
      description: "Get a launch by ID.",
      inputSchema: {
        type: "object" as const,
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "create_launch",
      description:
        "Create a new launch (POST /launch, LaunchCreateDto). Pass DTO fields as arguments. " +
        dtoRequiredSummary(CREATE_LAUNCH) +
        " Unknown fields and wrong types are rejected before any request.",
      inputSchema: dtoInputSchema(CREATE_LAUNCH),
    },
    {
      name: "update_launch",
      description:
        "Update an existing launch (PATCH /launch/{id}, LaunchPatchDto). Send only the fields that change; tags, links and issues replace the whole list.",
      inputSchema: dtoInputSchema(UPDATE_LAUNCH),
    },
    {
      name: "delete_launch",
      description: "Delete a launch by ID.",
      inputSchema: {
        type: "object" as const,
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "close_launch",
      description: "Close an open launch.",
      inputSchema: {
        type: "object" as const,
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "reopen_launch",
      description: "Reopen a closed launch.",
      inputSchema: {
        type: "object" as const,
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "get_launch_statistic",
      description: "Get launch statistics.",
      inputSchema: {
        type: "object" as const,
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "get_launch_progress",
      description: "Get launch progress widget data.",
      inputSchema: {
        type: "object" as const,
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
    {
      name: "add_test_cases_to_launch",
      description: "Add test cases to a launch.",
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
      name: "add_test_plan_to_launch",
      description: "Add a test plan to a launch.",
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
    list_launches: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const projectId = await resolveProjectId(args, client);
      const branch = getOptionalString(args, "branch");
      const pagination = { ...pickPagination(args), sort: getOptionalStringArray(args, "sort") ?? ["createdDate,DESC"] };
      const page = (branch
        ? await api.searchLaunches(client, projectId, `name ~= ${JSON.stringify(branch)}`, pagination)
        : await api.listLaunches(client, projectId, {
            search: getOptionalString(args, "search"),
            filterId: getOptionalNumber(args, "filterId"),
            ...pagination,
          })) as { content?: Array<Record<string, unknown>> };
      if (getOptionalBoolean(args, "withStatistic") !== true || !Array.isArray(page?.content)) {
        return page;
      }
      const content = await mapLimit(page.content, 8, async (launch) => {
        const stats = (await api.getLaunchStatistic(client, launch.id as number)) as Array<{ status?: string; count?: number }>;
        const statistic = Object.fromEntries((Array.isArray(stats) ? stats : []).map((row) => [row.status ?? "unknown", row.count ?? 0]));
        return { ...launch, statistic };
      });
      return { ...page, content };
    },
    search_launches: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const projectId = await resolveProjectId(args, client);
      return api.searchLaunches(client, projectId, getRequiredString(args, "rql"), {
        ...pickPagination(args),
      });
    },
    get_launch: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      return api.getLaunch(client, getRequiredId(args));
    },
    create_launch: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const body = ensureProjectIdInPayload(collectDtoBody(args, CREATE_LAUNCH, "POST", "/api/launch"), client);
      assertValidDto(CREATE_LAUNCH.dto, body, "POST", "/api/launch");
      return api.createLaunch(client, body);
    },
    update_launch: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const id = getRequiredId(args);
      const path = `/api/launch/${id}`;
      const body = collectDtoBody(args, UPDATE_LAUNCH, "PATCH", path);
      assertHasFields(UPDATE_LAUNCH.dto, body, "PATCH", path);
      assertValidDto(UPDATE_LAUNCH.dto, body, "PATCH", path);
      return api.updateLaunch(client, id, body);
    },
    delete_launch: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      return api.deleteLaunch(client, getRequiredId(args));
    },
    close_launch: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      return api.closeLaunch(client, getRequiredId(args));
    },
    reopen_launch: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      return api.reopenLaunch(client, getRequiredId(args));
    },
    get_launch_statistic: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      return api.getLaunchStatistic(client, getRequiredId(args));
    },
    get_launch_progress: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      return api.getLaunchProgress(client, getRequiredId(args));
    },
    add_test_cases_to_launch: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      return api.addTestCasesToLaunch(client, getRequiredId(args), getObjectPayload(args));
    },
    add_test_plan_to_launch: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      return api.addTestPlanToLaunch(client, getRequiredId(args), getObjectPayload(args));
    },
  };

  return { tools, handlers };
}
