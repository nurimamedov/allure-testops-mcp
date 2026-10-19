import type { AllureApiClient } from "../client.js";
import { compactTrace } from "../compact.js";
import { AllureApiError } from "../errors.js";
import { mapLimit } from "./safe-writes.js";
import type { ToolBundle } from "./types.js";
import { asObject, getOptionalBoolean, getOptionalNumber, getOptionalStringArray, getRequiredId, resolveProjectId } from "./utils.js";

// Read-only aggregate tools: one call instead of dozens of get_* calls with 20 KB responses each.

const INFRA_PATTERN =
  /connect(ion)?\s*(to .* )?(refused|reset|timed out)|Read timed out|ConnectTimeout|SocketTimeout|UnknownHost|No route to host|Name or service not known|JDBCConnectionException|Connection is not available|KeeperErrorCode = ConnectionLoss|\b50[234]\b|Service Unavailable|Bad Gateway|Gateway Time-?out/i;
const ENDPOINT = /Connect to ([\w.-]+:\d+)|([\w.-]+): Name or service not known/;

type ResultRow = { id?: number; name?: string; status?: string | null; testCaseId?: number };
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

async function searchAll<T>(client: AllureApiClient, path: string, query: Record<string, unknown>, cap: number): Promise<{ rows: T[]; total: number }> {
  const rows: T[] = [];
  let total = 0;
  for (let page = 0; rows.length < cap; page += 1) {
    const result = await client.get<Page<T>>(path, { ...(query as Record<string, string | number>), page, size: 500 });
    total = result?.totalElements ?? total;
    rows.push(...(result?.content ?? []));
    if (result?.last !== false || (result?.content ?? []).length === 0) break;
  }
  return { rows: rows.slice(0, cap), total };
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

/** Scenario steps can embed whole markdown documents; keep the first STEP_CHARS of each step. */
export function summarizeScenario(scenario: unknown, full: boolean): unknown {
  if (full) return scenario;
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
        "tag (infra = connect/timeout/5xx, else product_or_test), the message and up to 3 samples. Use this instead of reading results one by one.",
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
      name: "get_case_bundle",
      description:
        "One call for a test case: summary (no HTML), Confluence page ids and Jira keys found in it, scenario, linked issues, " +
        "its result in a given launch and recent history. A manual result with status=null is reported as execution=\"absent\"; " +
        "a 403 is reported as access=\"forbidden\" (no rights), never as missing data.",
      inputSchema: {
        type: "object" as const,
        properties: {
          testCaseId: { type: "number" },
          launchId: { type: "number", description: "Optional launch to take the result from." },
          historySize: { type: "number", description: "Default 5." },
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
      const launch = await client.get<{ id?: number; name?: string; projectId?: number; closed?: boolean }>(`/api/launch/${launchId}`);
      const projectId = getOptionalNumber(args, "projectId") ?? launch?.projectId ?? (await resolveProjectId(args, client));
      const statistic = await client.get<Array<{ status?: string; count?: number }>>(`/api/launch/${launchId}/statistic`);
      const rql = `launch = ${launchId} and status in [${statuses.map((s) => JSON.stringify(s)).join(", ")}]`;
      const { rows, total } = await searchAll<ResultRow>(client, "/api/testresult/__search", { projectId, rql }, maxResults);

      const details = await mapLimit(rows, 8, async (row) => {
        const full = await client.get<{ message?: string | null; trace?: string | null; testCaseId?: number }>(`/api/testresult/${row.id}`);
        return { row, message: full?.message, trace: full?.trace, testCaseId: full?.testCaseId ?? row.testCaseId };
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
          group.samples.push({ resultId: item.row.id, testCaseId: item.testCaseId, name: item.row.name, status: item.row.status });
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
        matching: total,
        analyzed: details.length,
        truncated: total > details.length,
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
            // Infra failures all share the same client stack; only product/test failures need a trace.
            ...(tag === "product_or_test" && group.trace ? { trace: group.trace.slice(0, 800) } : {}),
          };
        }),
        otherGroups: Math.max(0, sorted.length - maxGroups),
      };
    },

    get_case_bundle: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const testCaseId = getRequiredId(args, "testCaseId");
      const launchId = getOptionalNumber(args, "launchId");
      const historySize = getOptionalNumber(args, "historySize") ?? 5;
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

      const [scenario, issues, history, result] = await Promise.all([
        section(async () => summarizeScenario(await client.get(`/api/testcase/${testCaseId}/scenario`), fullScenario)),
        section(() => client.get(`/api/testcase/${testCaseId}/issue`)),
        section(async () => {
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
                  return { launchId, access: "ok", execution: "absent", note: `Launch belongs to project ${launch.projectId}, the case to ${projectId}.` };
                }
                const page = await client.get<Page<ResultRow>>("/api/testresult/__search", {
                  projectId,
                  rql: `launch = ${launchId} and testCase = ${testCaseId}`,
                  size: 10,
                });
                const rows = page?.content ?? [];
                if (rows.length === 0) {
                  return { launchId, access: "ok", execution: "absent", note: "No result for this case in the launch (or the launch is in another project)." };
                }
                const full = await client.get<Record<string, unknown>>(`/api/testresult/${rows[0].id}`);
                const status = (full?.status as string | null | undefined) ?? null;
                return {
                  launchId,
                  access: "ok",
                  execution: status === null ? "absent" : "present",
                  resultId: full?.id,
                  status,
                  manual: full?.manual,
                  message: typeof full?.message === "string" ? full.message.slice(0, 1500) : null,
                  trace: typeof full?.trace === "string" ? compactTrace(full.trace, 6) : null,
                  note: status === null ? "Result exists but has no status (manual / not executed). It is not evidence of pass or fail." : undefined,
                };
              } catch (error) {
                if (error instanceof AllureApiError && error.kind === "forbidden") {
                  return { launchId, access: "forbidden", execution: "unknown", note: "The API token cannot read this launch (likely another project)." };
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
          description: description.length > 1500 ? `${description.slice(0, 1500)}…` : description,
          preconditionChars: precondition.length,
        },
        references: {
          confluencePageIds: [...new Set([...text.matchAll(CONFLUENCE_PAGE)].map((m) => m[1]))],
          jiraKeys: [...new Set([...text.matchAll(JIRA_KEY)].map((m) => m[1]))].filter((key) => !/^(CASE|UTF|ISO)-/.test(key)),
        },
        scenario,
        issues,
        result,
        history,
      };
    },
  };

  return { tools, handlers };
}
