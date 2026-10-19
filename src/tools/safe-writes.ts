import type { AllureApiClient } from "../client.js";
import * as api from "../api/test-cases.js";
import { AllureApiError } from "../errors.js";

// Verified write paths: validate everything first, snapshot, write, read back, report.
// A failed verification returns { ok: false, ... } (rendered as an MCP error) with the snapshot needed to restore by hand.

export const MAX_VERIFIED_TEST_CASES = 200;

type ValueRef = { id?: number; name?: string };
type CfvDto = { id?: number; name?: string; customField?: { id?: number; name?: string } };
type Snapshot = Record<number, Record<number, ValueRef[]>>;

export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

function validationError(path: string, message: string, fields?: string[]): AllureApiError {
  return new AllureApiError({ kind: "validation", method: "CHECK", path, message, fields, hint: "Nothing was changed." });
}

function groupByField(cfv: Array<ValueRef & { customField: { id: number } }>): Map<number, ValueRef[]> {
  const byField = new Map<number, ValueRef[]>();
  for (const entry of cfv) {
    const list = byField.get(entry.customField.id) ?? [];
    list.push({ ...(entry.id !== undefined ? { id: entry.id } : {}), ...(entry.name !== undefined ? { name: entry.name } : {}) });
    byField.set(entry.customField.id, list);
  }
  return byField;
}

/** Checks that every field exists and every value id belongs to its field. Throws before any write. */
async function validateCustomFieldValues(client: AllureApiClient, byField: Map<number, ValueRef[]>): Promise<void> {
  const problems: string[] = [];
  for (const [fieldId, values] of byField) {
    try {
      await client.get(`/api/cf/${fieldId}`);
    } catch (error) {
      problems.push(`customField ${fieldId}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    for (const value of values) {
      if (value.id === undefined) {
        continue;
      }
      try {
        const dto = await client.get<CfvDto>(`/api/cfv/${value.id}`);
        if (dto?.customField?.id !== fieldId) {
          problems.push(`value ${value.id} belongs to customField ${dto?.customField?.id}, not ${fieldId}`);
        }
      } catch (error) {
        problems.push(`value ${value.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  if (problems.length > 0) {
    throw validationError("/api/testcase/bulk/cfv/add", "custom field payload failed validation", problems);
  }
}

async function readValues(client: AllureApiClient, projectId: number, testCaseId: number, fieldIds: number[]) {
  const all = (await api.getTestCaseCustomFields(client, testCaseId, projectId)) as CfvDto[] | undefined;
  const result: Record<number, ValueRef[]> = {};
  for (const fieldId of fieldIds) {
    result[fieldId] = (Array.isArray(all) ? all : [])
      .filter((v) => v.customField?.id === fieldId)
      .map((v) => ({ id: v.id, name: v.name }));
  }
  return result;
}

function valueMatches(expected: ValueRef, actual: ValueRef): boolean {
  return expected.id !== undefined ? expected.id === actual.id : expected.name === actual.name;
}

function compare(expected: ValueRef[], actual: ValueRef[], exact: boolean): boolean {
  const allPresent = expected.every((e) => actual.some((a) => valueMatches(e, a)));
  return exact ? allPresent && actual.length === expected.length : allPresent;
}

export interface CustomFieldWriteReport {
  ok: boolean;
  operation: string;
  mode: "replace" | "add";
  testCases: number;
  verified: number;
  mismatches: Array<{ testCaseId: number; fieldId: number; expected: ValueRef[]; actual: ValueRef[] }>;
  snapshot: Snapshot;
  error?: string;
  note?: string;
}

export async function writeCustomFieldsVerified(
  client: AllureApiClient,
  projectId: number,
  testCaseIds: number[],
  payload: unknown,
  mode: "replace" | "add",
): Promise<CustomFieldWriteReport> {
  if (testCaseIds.length > MAX_VERIFIED_TEST_CASES) {
    throw validationError("/api/testcase/bulk/cfv/add", `at most ${MAX_VERIFIED_TEST_CASES} test cases per verified write`);
  }
  // 1. Validate the whole payload (shape, fields, values) before touching anything.
  const cfv = api.normalizeCustomFieldBulkAddPayload(payload);
  const byField = groupByField(cfv);
  await validateCustomFieldValues(client, byField);
  const fieldIds = [...byField.keys()];

  // 2. Snapshot current values of the affected fields.
  const snapshot: Snapshot = {};
  await mapLimit(testCaseIds, 8, async (id) => {
    snapshot[id] = await readValues(client, projectId, id, fieldIds);
  });

  const report: CustomFieldWriteReport = {
    ok: false,
    operation: "custom_fields",
    mode,
    testCases: testCaseIds.length,
    verified: 0,
    mismatches: [],
    snapshot,
  };

  // 3. Write. Replace = remove the affected fields, then add; add = append only.
  try {
    if (mode === "replace") {
      await api.removeCustomFieldsFromTestCases(client, projectId, testCaseIds, fieldIds);
    }
    await api.bulkSetTestCaseCustomFields(client, projectId, testCaseIds, payload);
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    report.note = "Write failed midway; compare the snapshot with the current values and restore if needed.";
  }

  // 4. Read back and compare, also after a failed write, so the report says what actually happened.
  await mapLimit(testCaseIds, 8, async (id) => {
    const actual = await readValues(client, projectId, id, fieldIds);
    let caseOk = true;
    for (const fieldId of fieldIds) {
      const expected = byField.get(fieldId) ?? [];
      if (!compare(expected, actual[fieldId], mode === "replace")) {
        caseOk = false;
        report.mismatches.push({ testCaseId: id, fieldId, expected, actual: actual[fieldId] });
      }
    }
    if (caseOk) {
      report.verified += 1;
    }
  });

  report.ok = report.error === undefined && report.mismatches.length === 0;
  if (!report.ok && !report.note) {
    report.note = "Partial result: some test cases do not hold the requested values. The snapshot has the previous values.";
  }
  return report;
}

function aqlString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export async function mergeCustomFieldValuesVerified(
  client: AllureApiClient,
  projectId: number,
  customFieldId: number,
  sourceValueId: number,
  targetValueId: number,
): Promise<Record<string, unknown>> {
  if (sourceValueId === targetValueId) {
    throw validationError("/api/cfv", "sourceValueId and targetValueId are the same");
  }
  const field = await client.get<{ name?: string }>(`/api/cf/${customFieldId}`);
  const [source, target] = await Promise.all([
    client.get<CfvDto>(`/api/cfv/${sourceValueId}`),
    client.get<CfvDto>(`/api/cfv/${targetValueId}`),
  ]);
  const problems: string[] = [];
  if (source?.customField?.id !== customFieldId) problems.push(`source value ${sourceValueId} is not a value of field ${customFieldId}`);
  if (target?.customField?.id !== customFieldId) problems.push(`target value ${targetValueId} is not a value of field ${customFieldId}`);
  if (!field?.name || !source?.name) problems.push("field or source value has no name; cannot build the AQL lookup");
  if (problems.length > 0) {
    throw validationError("/api/cfv", "merge request failed validation", problems);
  }

  // Collect every affected test case (all pages, not only the first one).
  const rql = `cf[${aqlString(field.name as string)}] = ${aqlString(source.name as string)}`;
  const testCaseIds: number[] = [];
  for (let page = 0; ; page += 1) {
    const result = (await api.searchTestCases(client, projectId, rql, { page, size: 500 })) as {
      content?: Array<{ id?: number }>;
      last?: boolean;
    };
    for (const row of result?.content ?? []) {
      if (typeof row.id === "number") testCaseIds.push(row.id);
    }
    if (result?.last !== false || (result?.content ?? []).length === 0) break;
  }

  // Append the target value (nothing is removed), verify, and only then delete the source value.
  const verifiedIds: number[] = [];
  const unverified: number[] = [];
  if (testCaseIds.length > 0) {
    await api.bulkSetTestCaseCustomFields(client, projectId, testCaseIds, [
      { customField: { id: customFieldId }, values: [{ id: targetValueId }] },
    ]);
    await mapLimit(testCaseIds, 8, async (id) => {
      const actual = await readValues(client, projectId, id, [customFieldId]);
      (actual[customFieldId].some((v) => v.id === targetValueId) ? verifiedIds : unverified).push(id);
    });
  }

  if (unverified.length > 0) {
    return {
      ok: false,
      merged: false,
      testCasesFound: testCaseIds.length,
      targetAdded: verifiedIds.length,
      unverified,
      sourceDeleted: false,
      note: "Source value kept because some test cases did not receive the target value.",
    };
  }

  await api.deleteCustomFieldValue(client, sourceValueId);
  return {
    ok: true,
    merged: true,
    field: field.name,
    from: { id: sourceValueId, name: source.name },
    into: { id: targetValueId, name: target.name },
    testCasesReassigned: testCaseIds.length,
    sourceDeleted: true,
  };
}

type Named = { id?: number; name?: string };

async function resolveByName(client: AllureApiClient, suggestPath: string, name: string, label: string): Promise<number> {
  const result = await client.get<{ content?: Named[] }>(suggestPath, { query: name, size: 50 });
  const match = (result?.content ?? []).find((item) => item.name?.toLowerCase() === name.toLowerCase());
  if (!match || typeof match.id !== "number") {
    const options = (result?.content ?? []).map((item) => `${item.id}:${item.name}`).join(", ");
    throw validationError(suggestPath, `${label} "${name}" not found`, options ? [`candidates: ${options}`] : undefined);
  }
  return match.id;
}

export async function resolveLayerId(client: AllureApiClient, layerId?: number, layerName?: string): Promise<number> {
  if (layerId !== undefined) return layerId;
  if (layerName) return resolveByName(client, "/api/testlayer/suggest", layerName, "test layer");
  throw validationError("/api/testlayer", 'pass "layerId" or "layerName"');
}

export async function resolveStatusId(client: AllureApiClient, statusId?: number, statusName?: string): Promise<number> {
  if (statusId !== undefined) return statusId;
  if (statusName) return resolveByName(client, "/api/status/suggest", statusName, "status");
  throw validationError("/api/status", 'pass "statusId" or "statusName"');
}

/** PATCH /testresult requires `name` (TestResultPatchDto), so the current name is sent along with the layer. */
export async function setTestResultLayer(client: AllureApiClient, id: number, layerId: number) {
  const before = await client.get<{ name?: string; layer?: Named }>(`/api/testresult/${id}`);
  if (!before?.name) {
    throw validationError(`/api/testresult/${id}`, "test result has no name; PATCH would be rejected");
  }
  await client.patch(`/api/testresult/${id}`, { name: before.name, testLayerId: layerId });
  const after = await client.get<{ layer?: Named }>(`/api/testresult/${id}`);
  return {
    ok: after?.layer?.id === layerId,
    id,
    before: { layer: before.layer ? { id: before.layer.id, name: before.layer.name } : null },
    after: { layer: after?.layer ? { id: after.layer.id, name: after.layer.name } : null },
  };
}

export async function setTestCaseLayer(client: AllureApiClient, id: number, layerId: number) {
  const before = await client.get<{ testLayer?: Named }>(`/api/testcase/${id}`);
  await client.patch(`/api/testcase/${id}`, { testLayerId: layerId });
  const after = await client.get<{ testLayer?: Named }>(`/api/testcase/${id}`);
  return {
    ok: after?.testLayer?.id === layerId,
    id,
    before: { layer: before?.testLayer ? { id: before.testLayer.id, name: before.testLayer.name } : null },
    after: { layer: after?.testLayer ? { id: after.testLayer.id, name: after.testLayer.name } : null },
  };
}

export async function setTestCaseStatus(client: AllureApiClient, id: number, statusId: number) {
  const before = await client.get<{ status?: Named }>(`/api/testcase/${id}`);
  await client.patch(`/api/testcase/${id}`, { statusId });
  const after = await client.get<{ status?: Named }>(`/api/testcase/${id}`);
  return {
    ok: after?.status?.id === statusId,
    id,
    before: { status: before?.status ? { id: before.status.id, name: before.status.name } : null },
    after: { status: after?.status ? { id: after.status.id, name: after.status.name } : null },
  };
}

export async function removeCustomFieldsVerified(
  client: AllureApiClient,
  projectId: number,
  testCaseIds: number[],
  fieldIds: number[],
): Promise<CustomFieldWriteReport> {
  if (testCaseIds.length > MAX_VERIFIED_TEST_CASES) {
    throw validationError("/api/testcase/bulk/cfv/remove", `at most ${MAX_VERIFIED_TEST_CASES} test cases per verified write`);
  }
  const snapshot: Snapshot = {};
  await mapLimit(testCaseIds, 8, async (id) => {
    snapshot[id] = await readValues(client, projectId, id, fieldIds);
  });
  const report: CustomFieldWriteReport = {
    ok: false,
    operation: "remove_custom_fields",
    mode: "replace",
    testCases: testCaseIds.length,
    verified: 0,
    mismatches: [],
    snapshot,
  };
  try {
    await api.removeCustomFieldsFromTestCases(client, projectId, testCaseIds, fieldIds);
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
  }
  await mapLimit(testCaseIds, 8, async (id) => {
    const actual = await readValues(client, projectId, id, fieldIds);
    const leftovers = fieldIds.filter((fieldId) => actual[fieldId].length > 0);
    for (const fieldId of leftovers) {
      report.mismatches.push({ testCaseId: id, fieldId, expected: [], actual: actual[fieldId] });
    }
    if (leftovers.length === 0) report.verified += 1;
  });
  report.ok = report.error === undefined && report.mismatches.length === 0;
  return report;
}
