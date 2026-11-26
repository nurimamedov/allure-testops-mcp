import { describe, expect, it } from "vitest";
import { compareResults, readLaunchResults } from "../../src/tools/launch-results.js";
import { createInsightTools } from "../../src/tools/insights.js";
import { createTestResultTools } from "../../src/tools/test-results.js";
import { annotationsFor } from "../../src/server-bootstrap.js";
import { createMockClient } from "./tool-test-helpers.js";

describe("compare_launches", () => {
  it("matches parameter values across result order and keeps absence and unexecuted results distinct", () => {
    const red = { id: 1, testCaseId: 10, status: "failed", parameters: [{name: "color", value: "red"}] };
    const blue = { ...red, id: 2, parameters: [{name: "color", value: "blue"}] };
    const result = compareResults([red, blue, { id: 3, testCaseId: 11 }], [
      {...blue, id: 4, status: "passed"}, {...red, id: 5}, {id: 6, testCaseId: 12},
    ]);
    expect(result.ambiguous).toEqual([]);
    expect(result.transitions).toEqual({ "failed -> failed": 1, "failed -> passed": 1, "not_executed -> absent": 1, "absent -> not_executed": 1 });
    expect(result.changes[0]).toMatchObject({baseResultId: 2, currentResultId: 4});
    expect(annotationsFor("compare_launches").readOnlyHint).toBe(true);
  });

  it("reports duplicate variants, missing IDs and conflicting history keys as ambiguous", () => {
    const first = {id: 1, testCaseId: 10, historyKey: "a"};
    const result = compareResults([first, {id: 3}, {id: 4, testCaseId: 12}, {id: 5, testCaseId: 12}], [{...first, id: 2, historyKey: "b"}]);
    expect(result.ambiguous).toHaveLength(3);
    expect(result.changes).toEqual([]);
    expect(result.transitions).toEqual({});
  });

  it("flags inconsistent pagination and withholds transitions", async () => {
    const client = createMockClient();
    client.get.mockImplementation(async (path: string, query?: Record<string, unknown>) => {
      if (path.startsWith("/api/launch/")) return {projectId: 7, closed: true};
      if (query?.launchId === 1) return {content: [{ id: 10 }], totalElements: 2, last: query?.page === 1};
      return { content: [], last: true, totalElements: 0 };
    });
    const result = await createInsightTools(client as never).handlers.compare_launches({baseId: 1, currentId: 2});
    expect(result).toMatchObject({complete: false, coverage: [{read: 1, total: 2}, {read: 0, total: 0}]});
    expect(result).not.toHaveProperty("changes");
  });

  it("reads every page of final results and sorts by result id", async () => {
    const c = createMockClient();
    c.get.mockResolvedValueOnce({content:[{id: 20}],last:false,totalElements:2})
      .mockResolvedValueOnce({content:[{id: 21}],last:true,totalElements:2});
    const result = await readLaunchResults(c as never, 5);
    expect(result.complete).toBe(true);
    expect(result.rows.map(r => r.id)).toEqual([20,21]);
    expect(c.get).toHaveBeenLastCalledWith("/api/testresult", {launchId:5, page:1, size:100, sort:"id,asc"});
  });
});

describe("attempt evidence", () => {
  it("returns both final variants and skips expensive sections in compact mode", async () => {
    const c = createMockClient();
    c.get.mockImplementation(async (path: string) => {
      if (path === "/api/testcase/5" || path === "/api/launch/7") return {projectId: 7};
      if (path === "/api/testcase/audit") return {content: []};
      if (path === "/api/testresult") return {content: [{id: 1, testCaseId: 5}, {id: 2, testCaseId: 5}], last:true};
      throw new Error(path);
    });
    const result = await createInsightTools(c as never).handlers.get_case_bundle({testCaseId: 5, launchId: 7, compact:true});
    expect(result).toMatchObject({result: {execution:"ambiguous", variants:[{resultId:1},{resultId:2}]}});
    expect(c.get.mock.calls.map(([path]) => path)).not.toContain("/api/testcase/5/scenario");
  });

  it("loads the requested attempt with execution, expected value, attachments and linked retry page", async () => {
    const c = createMockClient();
    c.get.mockImplementation(async (path: string) => {
      if (path === "/api/testresult/13") return {id:13, status:"failed"};
      if (path.endsWith("/execution")) return {steps:[{name:"setup",steps:[{status:"failed",name:'{"action":"call","expected":"200"}',attachments:[{id:15}]}]}]};
      if (path.endsWith("/retries")) return {content:[{id:12}],totalElements:1};
      throw new Error(path);
    });
    const result = await createTestResultTools(c as never).handlers.get_test_result({id:13, includeExecution:true, includeRetries:true, page:0, size:1});
    expect(result).toMatchObject({id:13,execution:{steps:[{steps:[{action:"call",expected:"200",status:"failed",attachments:[{id:15}]}]}]},retries:{content:[{id:12}]}});
    expect(c.get).toHaveBeenCalledWith("/api/testresult/13/retries",expect.objectContaining({page:0,size:1}));
  });
});
