import type { AllureApiClient } from "../client.js";

type Parameter = { name?: string; value?: string; hidden?: boolean; excluded?: boolean };
export type LaunchResult = {
  id: number; launchId?: number; testCaseId?: number; status?: string | null; name?: string;
  historyKey?: string; parameters?: Parameter[]; message?: string; trace?: string; manual?: boolean; assignee?: string;
};

type ResultPage = { content: LaunchResult[]; totalElements?: number; last?: boolean };

export async function readLaunchResults(client: AllureApiClient, launchId: number) {
  const rows: LaunchResult[] = [];
  const seen = new Set<number>();
  let total: number | undefined;
  let complete = true;
  for (let page = 0; ; page++) {
    const data = await client.get<ResultPage>("/api/testresult", { launchId, page, size: 100, sort: "id,asc" });
    if (!Array.isArray(data?.content)) throw new Error("Invalid launch results page");
    if (data.totalElements !== undefined && (!Number.isSafeInteger(data.totalElements) || data.totalElements < 0)) complete = false;
    if (data.last !== undefined && typeof data.last !== "boolean") complete = false;
    if (total !== undefined && data.totalElements !== undefined && data.totalElements !== total) complete = false;
    total = data.totalElements ?? total;
    const before = rows.length;
    for (const row of data.content) {
      if (!Number.isSafeInteger(row?.id) || row.id <= 0 || seen.has(row.id)) {
        complete = false;
        continue;
      }
      if (row.status != null && (typeof row.status !== "string" || !row.status.trim())) complete = false;
      if (row.launchId !== undefined && row.launchId !== launchId) {
        complete = false;
        continue;
      }
      if (row.assignee != null && (typeof row.assignee !== "string" || !row.assignee.trim() ||
        row.assignee !== row.assignee.trim())) complete = false;
      seen.add(row.id);
      const { id, testCaseId, status, name, historyKey, parameters, manual, message, trace, assignee } = row;
      rows.push({ id, testCaseId, status, name, historyKey, parameters, manual, message, trace, assignee });
    }
    if (data.last === true) break;
    if (data.last === undefined && total === undefined) {
      complete = false;
      break;
    }
    if (total !== undefined && rows.length >= total) {
      if (data.last === false) complete = false;
      break;
    }
    if (rows.length === before) {
      complete = false;
      break;
    }
  }
  rows.sort((a, b) => a.id - b.id);
  return { rows, total: total ?? rows.length, complete: complete && (total === undefined || total === rows.length) };
}

export function visibleParameters(row: LaunchResult) {
  return (row.parameters ?? []).filter(p => !p.hidden);
}

function identity(row: LaunchResult) {
  if (!row.testCaseId) return undefined;
  const parameters = (row.parameters ?? []).filter(p => !p.excluded).map(p => JSON.stringify([p.name, p.value])).sort();
  return JSON.stringify([row.testCaseId, parameters]);
}

export function compareResults(base: LaunchResult[], current: LaunchResult[]) {
  const groups = new Map<string, { base: LaunchResult[]; current: LaunchResult[] }>();
  const ambiguous = [];
  for (const [side, rows] of [["base", base], ["current", current]] as const) {
    for (const row of [...rows].sort((a, b) => a.id - b.id)) {
      const key = identity(row);
      if (!key) {
        ambiguous.push({ side, resultId: row.id, reason: "missing testCaseId" });
        continue;
      }
      const group = groups.get(key) ?? { base: [], current: [] };
      group[side].push(row);
      groups.set(key, group);
    }
  }
  const transitions: Record<string, number> = {};
  const changes = [];
  for (const group of groups.values()) {
    const [before] = group.base;
    const [after] = group.current;
    const row = before ?? after;
    const variant = { testCaseId: row.testCaseId, parameters: visibleParameters(row) };
    if (group.base.length > 1 || group.current.length > 1 ||
        (before?.historyKey && after?.historyKey && before.historyKey !== after.historyKey)) {
      ambiguous.push({ ...variant, baseIds: group.base.map(r => r.id), currentIds: group.current.map(r => r.id) });
      continue;
    }
    const from = before ? before.status ?? "not_executed" : "absent";
    const to = after ? after.status ?? "not_executed" : "absent";
    const transition = from + " -> " + to;
    transitions[transition] = (transitions[transition] ?? 0) + 1;
    if (from !== to) changes.push({ ...variant, from, to, baseResultId: before?.id, currentResultId: after?.id });
  }
  return { transitions, changes, ambiguous };
}
