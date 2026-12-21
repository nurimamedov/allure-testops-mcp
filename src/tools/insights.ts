import type { AllureApiClient } from "../client.js";
import { compactTrace } from "../compact.js";
import { AllureApiError } from "../errors.js";
import { compareResults, readLaunchResults, visibleParameters } from "./launch-results.js";
import type { ToolBundle } from "./types.js";
import { getTestCaseChanges } from "../api/test-cases.js";
import {
  asObject,
  getOptionalBoolean,
  getOptionalNumber,
  getOptionalString,
  getOptionalStringArray,
  getRequiredId,
  resolveProjectId,
  summarizeTestCaseChanges,
} from "./utils.js";

// Read-only aggregate tools: one call instead of dozens of get_* calls with 20 KB responses each.

const INFRA_PATTERN =
  /connect(ion)?\s*(to .* )?(refused|reset|timed out)|Read timed out|ConnectTimeout|SocketTimeout|UnknownHost|No route to host|Name or service not known|JDBCConnectionException|Connection is not available|KeeperErrorCode = ConnectionLoss/i;
const ENDPOINT = /Connect to ([\w.-]+:\d+)|([\w.-]+): Name or service not known/;

type Page<T> = { content?: T[]; last?: boolean; totalElements?: number };

/** Collapses volatile parts of a failure message so equal causes group together. */
export function normalizeMessage(message: string | null | undefined): string {
  if (!message) {
    return "(no message)";
  }
  const lines = message
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("•") && !/^Упали методы/i.test(line));
  const unique = [...new Set(lines.length > 0 ? lines : [message.split("\n")[0]])];
  return unique
    .join(" | ")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z?/g, "<ts>")
    .replace(/(?<![:\w])\d{4,}(?!\w)/g, "<n>")
    .slice(0, 300);
}

// Wrapper lines that only say "something below failed"; the cause is in another segment.
const WRAPPER = /^(Operation failed after \d+ attempts|Multiple Failures \(\d+ failures?\)|org\.opentest4j\.MultipleFailuresError\b.*|Сравнение ответов .*\(\d+ failures?\)|\[CASE\d+[^\]]*\].*)$/i;

/**
 * Picks the segment that explains the failure: an infrastructure signature if present, otherwise the first
 * non-wrapper segment. "Operation failed after 3 attempts | Connect to h:16180 timed out" → the connect timeout.
 */
export function rootCause(normalized: string): string {
  const segments = normalized.split(" | ").map((part) => part.trim()).filter(Boolean);
  const infra = segments.find((part) => INFRA_PATTERN.test(part));
  if (infra) {
    return infra.replace(/^.*?(Connect to [\w.-]+:\d+ timed out).*$/, "$1");
  }
  return segments.find((part) => !WRAPPER.test(part)) ?? segments[0] ?? normalized;
}

export function classifyFailure(normalized: string): "infra" | "product_or_test" {
  return INFRA_PATTERN.test(rootCause(normalized)) ? "infra" : "product_or_test";
}

async function section<T>(fn: () => Promise<T>): Promise<T | { error: string; kind: string }> {
  try {
    return await fn();
  } catch (error) {
    return {
      kind: error instanceof AllureApiError ? error.kind : "error",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

const STEP_CHARS = 300;

function stepText(step: Record<string, unknown>): string {
  const raw = typeof step.name === "string" ? step.name : typeof step.keyword === "string" ? step.keyword : "";
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return [parsed.action, parsed.expected].filter((v) => typeof v === "string").join(" → ") || raw;
  } catch {
    return raw;
  }
}

function exposeScenarioSteps(value: unknown, isStep = false): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const record = { ...value } as Record<string, unknown>;
  if (isStep) {
    for (const raw of [record.name, record.keyword]) {
      if (typeof raw !== "string") continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      for (const key of ["action", "expected"]) {
        if (!Object.hasOwn(record, key) && typeof parsed[key] === "string") record[key] = parsed[key];
      }
    }
  }
  if (Array.isArray(record.steps)) {
    record.steps = record.steps.map(step => exposeScenarioSteps(step, true));
  }
  return record;
}

/** Scenario steps can embed whole markdown documents; keep the first STEP_CHARS of each step. */
export function summarizeScenario(scenario: unknown, full: boolean): unknown {
  if (full) return exposeScenarioSteps(scenario);
  const steps = Array.isArray((scenario as { steps?: unknown[] })?.steps) ? ((scenario as { steps: Array<Record<string, unknown>> }).steps) : [];
  const totalChars = JSON.stringify(scenario ?? null).length;
  return {
    stepCount: steps.length,
    totalChars,
    steps: steps.slice(0, 30).map((step, index) => {
      const text = stepText(step).replace(/\s+/g, " ").trim();
      const nested = Array.isArray(step.steps) ? step.steps.length : 0;
      return `${index + 1}. ${text.length > STEP_CHARS ? `${text.slice(0, STEP_CHARS)}…` : text}${nested ? ` (+${nested} substeps)` : ""}`;
    }),
    ...(totalChars > 4000 ? { note: "Trimmed; pass fullScenario: true for the full text." } : {}),
  };
}

const CONFLUENCE_PAGE = /https?:\/\/confluence\.[^\s)\]]*pageId=(\d+)/g;
const JIRA_KEY = /\b([A-Z][A-Z0-9]+-\d+)\b/g;

export function createInsightTools(client: AllureApiClient): ToolBundle {
  const tools = [
    {
      name: "triage_launch",
      description:
        "Group a launch's failed/broken results by normalized failure message in one call. Each group has count, " +
        "a symptom hint (infra for connection errors), message, and up to 3 result IDs for exact evidence. Final results only; other matching AQL records are counted separately. For verified retries use get_test_result with includeRetries.",
      inputSchema: {
        type: "object" as const,
        properties: {
          launchId: { type: "number" },
          statuses: { type: "array", items: { type: "string" }, description: 'Default ["failed", "broken"].' },
          maxGroups: { type: "number", description: "Default 20." },
          maxResults: { type: "number", description: "Results to analyze, default 1000." },
          projectId: { type: "number" },
        },
        required: ["launchId"],
      },
    },
    {
      name: "list_unexecuted_results",
      description: "Read final results without status in one launch, optionally for an exact assignee login. Check complete before concluding none are pending. No retry history or caching.",
      inputSchema: {
        type: "object" as const,
        properties: {
          launchId: { type: "number" },
          assignee: { type: "string", description: "Exact TestOps login, case-sensitive. Omit for all assignees." },
        },
        required: ["launchId"],
      },
    },
    {
      name: "compare_launches",
      description: "Compare final results in two explicit launches of the same project. Reports status transitions, missing cases and ambiguous variants.",
      inputSchema: {
        type: "object" as const,
        properties: { baseId: { type: "number" }, currentId: { type: "number" } },
        required: ["baseId", "currentId"],
      },
    },
    {
      name: "get_case_bundle",
      description:
        "One call for a test case: summary (no HTML), Confluence page ids and Jira keys found in it, scenario, linked issues, " +
        "lastChange (changeId = version marker of the card, moves on step edits too), " +
        "its final result (hasResult, assignee) and recent history. Use includePrecondition for full setup. A manual result with status=null is reported as execution=\"absent\"; " +
        "a 403 is reported as access=\"forbidden\" (no rights), never as missing data.",
      inputSchema: {
        type: "object" as const,
        properties: {
          testCaseId: { type: "number" },
          launchId: { type: "number", description: "Optional launch to take the result from." },
          historySize: { type: "number", description: "Default 5." },
          compact: { type: "boolean", description: "Skip scenario, issue list and history. Keep card identity, references, change marker and selected launch result." },
          includePrecondition: { type: "boolean", description: "Include complete precondition text, also in compact mode." },
          fullScenario: { type: "boolean", description: "Return scenario steps untrimmed (can be 30K+ chars)." },
          projectId: { type: "number" },
        },
        required: ["testCaseId"],
      },
    },
  ];

  const handlers = {
    triage_launch: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const launchId = getRequiredId(args, "launchId");
      const statuses = getOptionalStringArray(args, "statuses") ?? ["failed", "broken"];
      const maxGroups = getOptionalNumber(args, "maxGroups") ?? 20;
      const maxResults = getOptionalNumber(args, "maxResults") ?? 1000;
      if (!Number.isSafeInteger(maxGroups) || maxGroups < 0 || !Number.isSafeInteger(maxResults) || maxResults < 0) {
        throw new Error("maxGroups and maxResults must be nonnegative integers");
      }
      const launch = await client.get<{ id?: number; name?: string; projectId?: number; closed?: boolean }>(`/api/launch/${launchId}`);
      const projectId = getOptionalNumber(args, "projectId") ?? launch?.projectId ?? (await resolveProjectId(args, client));
      if (launch.projectId !== undefined && launch.projectId !== projectId) throw new Error("Launch belongs to a different project");
      const statistic = await client.get<Array<{ status?: string; count?: number }>>(`/api/launch/${launchId}/statistic`);
      const results = await readLaunchResults(client, launchId);
      const final = results.rows.filter(row => statuses.includes(row.status ?? "unknown"));
      const details = final.slice(0, maxResults);
      const statisticCount = statistic.filter(s => statuses.includes(s.status ?? "unknown")).reduce((sum, s) => sum + (s.count ?? 0), 0);
      const rql = `launch = ${launchId} and status in [${statuses.map(s => JSON.stringify(s)).join(", ")}]`;
      const attempts = await section(async () => {
        const page = await client.get<Page<unknown>>("/api/testresult/__search", { projectId, rql, page: 0, size: 1 });
        const all = page.totalElements;
        const nonFinal = all !== undefined && results.complete && statisticCount === final.length && all >= final.length
          ? all - final.length : null;
        return { allMatching: all, nonFinalMatching: nonFinal };
      });

      type Group = { count: number; samples: Array<Record<string, unknown>>; trace?: string; variants: Map<string, number> };
      const groups = new Map<string, Group>();
      for (const item of details) {
        const message = normalizeMessage(item.message ?? item.trace?.split("\n")[0]);
        const key = rootCause(message);
        const group: Group = groups.get(key) ?? { count: 0, samples: [], variants: new Map<string, number>() };
        group.count += 1;
        group.variants.set(message, (group.variants.get(message) ?? 0) + 1);
        if (group.samples.length < 3) {
          const evidence = (item.message || item.trace || "").split("\n").find(line => line.includes(key)) ?? message;
          const http = evidence.match(/(?:HTTP|status(?: code)?)\s*[<:= ]*\d{3}>?\s+(?:but\s+)?(?:got|was|received)\s*[<:= ]*(\d{3})\b/i);
          group.samples.push({ resultId: item.id, testCaseId: item.testCaseId, name: item.name, status: item.status,
            evidence: evidence.slice(0, 600), ...(http ? { actualHttpStatus: Number(http[1]) } : {}) });
        }
        if (!group.trace && item.trace) {
          group.trace = compactTrace(item.trace, 4);
        }
        groups.set(key, group);
      }
      const sorted = [...groups.entries()].sort((a, b) => b[1].count - a[1].count);
      const byTag: Record<string, number> = {};
      const byEndpoint: Record<string, number> = {};
      for (const [message, group] of sorted) {
        const tag = classifyFailure(message);
        byTag[tag] = (byTag[tag] ?? 0) + group.count;
        const endpoint = message.match(ENDPOINT);
        if (endpoint) {
          const key = endpoint[1] ?? endpoint[2];
          byEndpoint[key] = (byEndpoint[key] ?? 0) + group.count;
        }
      }
      return {
        launch: { id: launchId, name: launch?.name, closed: launch?.closed },
        statistic,
        matching: final.length,
        attempts,
        complete: results.complete && statisticCount === final.length,
        analyzed: details.length,
        truncated: !results.complete || final.length > details.length,
        summary: { byTag, unreachableEndpoints: byEndpoint, distinctCauses: sorted.length },
        groups: sorted.slice(0, maxGroups).map(([message, group]) => {
          const tag = classifyFailure(message);
          const variants = [...group.variants.entries()].filter(([text]) => text !== message).sort((a, b) => b[1] - a[1]);
          return {
            count: group.count,
            tag,
            message,
            ...(variants.length > 0
              ? { variants: variants.slice(0, 3).map(([text, count]) => ({ count, message: text.slice(0, 200) })), variantCount: variants.length }
              : {}),
            samples: group.samples,
            ...(group.trace ? { trace: group.trace.slice(0, 800) } : {}),
          };
        }),
        otherGroups: Math.max(0, sorted.length - maxGroups),
      };
    },

    list_unexecuted_results: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const launchId = getRequiredId(args, "launchId");
      const assignee = getOptionalString(args, "assignee");
      if (assignee !== undefined && !assignee.trim()) throw new Error("Expected a non-empty assignee login.");
      const launch = await client.get<{ projectId: number; closed: boolean }>(`/api/launch/${launchId}`);
      const page = await readLaunchResults(client, launchId);
      const items = page.rows.filter(row => row.status == null && (assignee === undefined || row.assignee === assignee))
        .map(row => ({ resultId: row.id, testCaseId: row.testCaseId, name: row.name, manual: row.manual,
          status: null, assignee: row.assignee ?? null, parameters: visibleParameters(row) }));
      const complete = page.complete && items.every(item => Number.isSafeInteger(item.testCaseId) && (item.testCaseId ?? 0) > 0);
      return { launchId, projectId: launch.projectId, closed: launch.closed, complete,
        pendingState: !complete ? "unknown" : items.length ? "found" : "none",
        read: page.rows.length, total: page.total, count: items.length, items };
    },

    compare_launches: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const ids = [getRequiredId(args, "baseId"), getRequiredId(args, "currentId")];
      const launches = await Promise.all(ids.map(id => client.get<{ projectId: number; closed: boolean }>(`/api/launch/${id}`)));
      if (launches[0].projectId !== launches[1].projectId) throw new Error("Launches belong to different projects");
      const results = await Promise.all(ids.map(id => readLaunchResults(client, id)));
      const coverage = results.map((r, index) => ({
        launchId: ids[index], closed: launches[index].closed, read: r.rows.length, total: r.total, complete: r.complete,
      }));
      const complete = results.every(r => r.complete);
      return { coverage, complete, ...(complete ? compareResults(results[0].rows, results[1].rows) : {}) };
    },

    get_case_bundle: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const testCaseId = getRequiredId(args, "testCaseId");
      const launchId = getOptionalNumber(args, "launchId");
      const historySize = getOptionalNumber(args, "historySize") ?? 5;
      const compact = getOptionalBoolean(args, "compact") === true;
      const includePrecondition = getOptionalBoolean(args, "includePrecondition") === true;
      const fullScenario = getOptionalBoolean(args, "fullScenario") === true;

      const testCase = await client.get<Record<string, unknown>>(`/api/testcase/${testCaseId}`);
      const description = typeof testCase?.description === "string" ? testCase.description : "";
      const precondition = typeof testCase?.precondition === "string" ? testCase.precondition : "";
      const name = typeof testCase?.name === "string" ? testCase.name : "";
      const projectId = (typeof testCase?.projectId === "number" ? testCase.projectId : undefined) ?? (await resolveProjectId(args, client));
      const ref = (value: unknown) => {
        const v = value as { id?: number; name?: string } | undefined;
        return v ? { id: v.id, name: v.name } : null;
      };

      const [scenario, issues, lastChange, history, result] = await Promise.all([
        compact ? undefined : section(async () => summarizeScenario(await client.get(`/api/testcase/${testCaseId}/scenario`), fullScenario)),
        compact ? undefined : section(() => client.get(`/api/testcase/${testCaseId}/issue`)),
        section(async () => summarizeTestCaseChanges(await getTestCaseChanges(client, testCaseId, 1))[0] ?? null),
        compact ? undefined : section(async () => {
          const page = await client.get<Page<Record<string, unknown>>>(`/api/testcase/${testCaseId}/history`, { page: 0, size: historySize });
          return (page?.content ?? []).map((row) => ({
            resultId: row.id,
            launch: ref(row.launch),
            status: row.status ?? null,
            manual: row.manual,
            message: typeof row.message === "string" ? normalizeMessage(row.message) : null,
            date: typeof row.createdDate === "number" ? new Date(row.createdDate).toISOString() : undefined,
          }));
        }),
        launchId === undefined
          ? Promise.resolve(undefined)
          : (async () => {
              try {
                // Check the launch itself first: a search in the wrong project returns 0 rows, not 403.
                const launch = await client.get<{ projectId?: number; name?: string }>(`/api/launch/${launchId}`);
                if (typeof launch?.projectId === "number" && launch.projectId !== projectId) {
                  return { launchId, access: "ok", execution: "absent", hasResult: false, note: `Launch belongs to project ${launch.projectId}, the case to ${projectId}.` };
                }
                const final = await readLaunchResults(client, launchId);
                const rows = final.rows.filter(row => row.testCaseId === testCaseId);
                if (!final.complete || rows.length > 1) {
                  return { launchId, access: "ok", execution: final.complete ? "ambiguous" : "unknown", complete: final.complete,
                    hasResult: rows.length ? true : null,
                    variants: rows.map(row => ({ resultId: row.id, assignee: row.assignee ?? null, status: row.status ?? null, parameters: visibleParameters(row) })) };
                }
                if (!rows.length) return { launchId, access: "ok", execution: "absent", hasResult: false, note: "No final result for this case in the launch." };
                const [full] = rows;
                const status = full.status ?? null;
                return {
                  launchId,
                  access: "ok",
                  execution: status === null ? "absent" : "present",
                  hasResult: true,
                  assignee: full.assignee ?? null,
                  resultId: full.id,
                  status,
                  manual: full?.manual,
                  message: typeof full?.message === "string" ? full.message.slice(0, 1500) : null,
                  trace: typeof full?.trace === "string" ? compactTrace(full.trace, 6) : null,
                  note: status === null ? "Result exists but has no status (manual / not executed). It is not evidence of pass or fail." : undefined,
                };
              } catch (error) {
                if (error instanceof AllureApiError && error.kind === "forbidden") {
                  return { launchId, access: "forbidden", execution: "unknown", hasResult: null, note: "The API token cannot read this launch (likely another project)." };
                }
                throw error;
              }
            })(),
      ]);

      const text = `${name}\n${description}\n${precondition}`;
      return {
        testCase: {
          id: testCaseId,
          projectId,
          name,
          status: ref(testCase?.status),
          layer: ref(testCase?.testLayer),
          automated: testCase?.automated,
          deleted: testCase?.deleted,
          tags: Array.isArray(testCase?.tags) ? (testCase.tags as Array<{ name?: string }>).map((t) => t.name) : [],
          links: testCase?.links,
          description: compact ? undefined : description.length > 1500 ? `${description.slice(0, 1500)}…` : description,
          preconditionChars: precondition.length,
          ...(includePrecondition ? { precondition } : {}),
        },
        references: {
          prerequisiteCaseIds: [...new Set([...precondition.matchAll(/\/test-cases\/(\d+)\b/g)].map(m => Number(m[1])))],
          confluencePageIds: [...new Set([...text.matchAll(CONFLUENCE_PAGE)].map((m) => m[1]))],
          jiraKeys: [...new Set([...text.matchAll(JIRA_KEY)].map((m) => m[1]))].filter((key) => !/^(CASE|UTF|ISO)-/.test(key)),
        },
        lastChange,
        scenario,
        issues,
        result,
        history,
      };
    },
  };

  return { tools, handlers };
}
