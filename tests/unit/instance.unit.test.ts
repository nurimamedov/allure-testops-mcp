import { describe, expect, it, vi } from "vitest";
import { normalizeAql } from "../../src/tools/aql.js";
import { classifyHttpError } from "../../src/errors.js";
import { compact, compactTrace } from "../../src/compact.js";
import { classifyFailure, createInsightTools, normalizeMessage, rootCause } from "../../src/tools/insights.js";
import { DEFAULT_TEST_CASE_FIELDS, projectPage } from "../../src/tools/utils.js";
import { annotationsFor } from "../../src/server-bootstrap.js";
import { createMockClient } from "./tool-test-helpers.js";

describe("normalizeAql", () => {
  it("rewrites plain ~ to ~= outside string literals", () => {
    expect(normalizeAql('name ~ "a~b"')).toBe('name ~= "a~b"');
    expect(normalizeAql('name ~= "x"')).toBe('name ~= "x"');
    expect(normalizeAql('not name ~ "x" and tag = "y"')).toBe('not name ~= "x" and tag = "y"');
  });

  it("rewrites parenthesised lists to brackets", () => {
    expect(normalizeAql("launch = 1 and testCase in (1, 2)")).toBe("launch = 1 and testCase in [1, 2]");
    expect(normalizeAql('tag in ("a (b)", "c")')).toBe('tag in ["a (b)", "c"]');
  });

  it("keeps grouping parentheses", () => {
    expect(normalizeAql('(name ~= "a" or name ~= "b") and tag = "x"')).toBe('(name ~= "a" or name ~= "b") and tag = "x"');
  });

  it("rejects custom fields by numeric id and empty queries", () => {
    expect(() => normalizeAql("cf[57] = 1")).toThrow("invalid_query");
    expect(() => normalizeAql("  ")).toThrow("invalid_query");
  });
});

describe("classifyHttpError", () => {
  it.each([
    [400, '{"status":400,"message":"invalid AQL","errors":[]}', "invalid_query"],
    [404, '{"status":404,"message":"No handler found for GET /rs/project/7/cf"}', "unsupported_endpoint"],
    [404, '{"status":404,"message":"Test case not found"}', "not_found"],
    [403, '{"status":403,"message":"Forbidden"}', "forbidden"],
    [401, "", "auth"],
    [502, "<html>", "server"],
  ])("HTTP %i → %s", (status, body, kind) => {
    expect(classifyHttpError("GET", "/api/x", status, body).kind).toBe(kind);
  });

  it("lists validation fields", () => {
    const error = classifyHttpError(
      "PATCH",
      "/api/testresult/1",
      409,
      '{"message":"Validation error","errors":[{"field":"name","defaultMessage":"must not be null"}]}',
    );
    expect(error.kind).toBe("validation");
    expect(error.message).toContain("name: must not be null");
  });
});

describe("compact", () => {
  it("collapses Spring pages, drops Html twins, converts dates, strips nested audit fields", () => {
    const out = compact({
      content: [
        {
          id: 1,
          description: "md",
          descriptionHtml: "<p>md</p>",
          createdDate: 1792414515676,
          status: null,
          layer: { id: 5, name: "Automated", createdBy: "Olga", createdDate: 1 },
        },
      ],
      pageable: {},
      totalElements: 77,
      number: 0,
      size: 3,
      last: false,
    });
    expect(out).toEqual({
      items: [{ id: 1, description: "md", createdDate: "2026-10-19T12:55:15.676Z", status: null, layer: { id: 5, name: "Automated" } }],
      total: 77,
      page: 0,
      size: 3,
      hasMore: true,
    });
  });

  it("keeps the first frames when no application packages are configured", () => {
    vi.stubEnv("ALLURE_APP_PACKAGES", "");
    const trace = ["java.lang.IllegalStateException: boom", "\tat a.B.c(B.java:1)", "\tat d.E.f(E.java:2)"].join("\n");
    expect(compactTrace(trace, 1)).toBe("java.lang.IllegalStateException: boom\nat a.B.c(B.java:1)\n… 1 frames omitted (fullTrace: true for all)");
    vi.unstubAllEnvs();
  });

  it("cuts traces to the head line and application frames", () => {
    vi.stubEnv("ALLURE_APP_PACKAGES", "com.example");
    const trace = [
      "org.apache.http.conn.ConnectTimeoutException: Connect to host:16180 timed out",
      "\tat org.apache.http.Foo.bar(Foo.java:1)",
      "\tat com.example.test.Util.create(Util.kt:224)",
      "\tat org.junit.Runner.run(Runner.java:1)",
    ].join("\n");
    expect(compactTrace(trace)).toBe(
      "org.apache.http.conn.ConnectTimeoutException: Connect to host:16180 timed out\nat com.example.test.Util.create(Util.kt:224)\n… 2 frames omitted (fullTrace: true for all)",
    );
    vi.unstubAllEnvs();
  });
});

describe("triage helpers", () => {
  it("normalizes per-method messages into one cause and tags infra", () => {
    const message =
      "Упали методы (2 из 2):\n• CASE 2. Проверка\nConnect to app-tests.example.com:16180 timed out\n• CASE 1. Другое\nConnect to app-tests.example.com:16180 timed out";
    const normalized = normalizeMessage(message);
    expect(normalized).toBe("Connect to app-tests.example.com:16180 timed out");
    expect(classifyFailure(normalized)).toBe("infra");
    expect(classifyFailure("expected HTTP 503 but got 200")).toBe("product_or_test");
    expect(classifyFailure("expected status 200 but was 400")).toBe("product_or_test");
    expect(normalizeMessage("order 123456 failed at 2026-10-19T12:00:00Z")).toBe("order <n> failed at <ts>");
  });

  it("triage_launch groups results by normalized message", async () => {
    const client = createMockClient(7);
    client.get.mockImplementation(async (path: string) => {
      if (path === "/api/launch/7") return { id: 7, name: "L", projectId: 7 };
      if (path === "/api/launch/7/statistic") return [{ status: "failed", count: 3 }];
      if (path === "/api/testresult/__search") return { totalElements: 36 };
      if (path === "/api/testresult") return { content: [
        { id: 1, status: "failed", message: "Connect to h:1 timed out", trace: "connection error" },
        { id: 2, status: "failed", message: "Connect to h:1 timed out" },
        { id: 3, status: "failed", message: "expected HTTP 503 but got 200" },
        { id: 4, status: "passed" },
      ], last: true, totalElements: 4 };
      throw new Error(path);
    });
    const result = (await createInsightTools(client as never).handlers.triage_launch({ launchId: 7 })) as {
      groups: Array<{ count: number; tag: string }>;
    };
    expect(result).toMatchObject({ matching: 3, analyzed: 3, attempts: { nonFinalMatching: 33 }, complete: true });
    expect(result.groups[0]).toMatchObject({ trace: "connection error" });
    expect(result.groups[1]).toMatchObject({ samples: [{ evidence: "expected HTTP 503 but got 200", actualHttpStatus: 200 }] });
    expect(result.groups.map((g) => [g.count, g.tag])).toEqual([
      [2, "infra"],
      [1, "product_or_test"],
    ]);
  });

  it("get_case_bundle reports forbidden launches and absent execution distinctly", async () => {
    const client = createMockClient(7);
    const { AllureApiError } = await import("../../src/errors.js");
    client.get.mockImplementation(async (path: string, query?: Record<string, unknown>) => {
      if (path === "/api/testcase/5") return { id: 5, projectId: 7, name: "PROJ-8390 case", description: "[spec](https://confluence.example.com/pages/viewpage.action?pageId=100200300)" };
      if (path === "/api/testresult") {
        if (query?.launchId === 9) throw new AllureApiError({ kind: "forbidden", method: "GET", path, status: 403, message: "Forbidden" });
        return { content: [{ id: 50, testCaseId: 5, manual: true, status: null }], last: true };
      }
      if (path === "/api/testresult/50") return { id: 50, status: null, manual: true };
      if (path === "/api/testcase/audit")
        return { content: [{ id: 901, timestamp: 0, username: "Analyst.Name", actionType: "update", data: [{ diff: { scenario: {} } }] }] };
      return { content: [] };
    });
    const tools = createInsightTools(client as never).handlers;
    const forbidden = (await tools.get_case_bundle({ testCaseId: 5, launchId: 9 })) as Record<string, any>;
    expect(forbidden.result.access).toBe("forbidden");
    expect(forbidden.references).toEqual({ confluencePageIds: ["100200300"], jiraKeys: ["PROJ-8390"] });
    expect(forbidden.lastChange).toMatchObject({ changeId: 901, fields: ["scenario"] });
    expect(client.get).toHaveBeenCalledWith("/api/testcase/audit", { testCaseId: 5, size: 1, sort: "timestamp,desc" });
    const absent = (await tools.get_case_bundle({ testCaseId: 5, launchId: 1 })) as Record<string, any>;
    expect(absent.result).toMatchObject({ access: "ok", execution: "absent", status: null, manual: true });
  });
});

describe("rootCause", () => {
  it("prefers the infra signature over wrapper lines", () => {
    expect(rootCause("Operation failed after 3 attempts | Connect to h.example:16180 timed out")).toBe("Connect to h.example:16180 timed out");
    expect(rootCause("Connect to h.example:16180 timed out | org.hibernate.exception.JDBCConnectionException: x")).toBe(
      "Connect to h.example:16180 timed out",
    );
  });

  it("skips wrappers and keeps assertion failures as product_or_test", () => {
    const message =
      "Multiple Failures (1 failure) | org.opentest4j.AssertionFailedError: [dateFrom: разница между <ts> и <ts> > 20 секунд] | Expecting value to be close";
    expect(rootCause(message)).toBe("org.opentest4j.AssertionFailedError: [dateFrom: разница между <ts> и <ts> > 20 секунд]");
    expect(classifyFailure(message)).toBe("product_or_test");
  });
});

describe("projectPage", () => {
  it("keeps identity fields by default and everything with *", () => {
    const page = { content: [{ id: 1, name: "a", description: "long", precondition: "long", status: { id: -3 } }], totalElements: 1 };
    expect(projectPage(page, undefined, DEFAULT_TEST_CASE_FIELDS)).toEqual({ content: [{ id: 1, name: "a", status: { id: -3 } }], totalElements: 1 });
    expect(projectPage(page, ["*"], DEFAULT_TEST_CASE_FIELDS)).toBe(page);
    expect(projectPage(page, ["id", "description"], DEFAULT_TEST_CASE_FIELDS)).toEqual({ content: [{ id: 1, description: "long" }], totalElements: 1 });
  });
});

describe("annotationsFor", () => {
  it("marks reads, additive writes and destructive writes", () => {
    expect(annotationsFor("get_test_result").readOnlyHint).toBe(true);
    expect(annotationsFor("triage_launch").readOnlyHint).toBe(true);
    expect(annotationsFor("create_launch")).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(annotationsFor("delete_test_case").destructiveHint).toBe(true);
    expect(annotationsFor("merge_custom_field_values").destructiveHint).toBe(true);
  });
});

vi.restoreAllMocks();
