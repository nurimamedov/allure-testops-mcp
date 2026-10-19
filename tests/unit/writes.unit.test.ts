import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TokenManager } from "../../src/auth.js";
import { AllureApiClient } from "../../src/client.js";
import { buildToolRegistry } from "../../src/server-bootstrap.js";
import { maskSecrets } from "../../src/audit.js";
import { createLaunchTools } from "../../src/tools/launches.js";
import { createTestCaseTools } from "../../src/tools/test-cases.js";
import { createTestResultTools } from "../../src/tools/test-results.js";
import { createAttachmentTools, looksLikeText } from "../../src/tools/attachments.js";
import { createMockClient, getToolSchema } from "./tool-test-helpers.js";

type Call = { method: string; url: string; body?: unknown };
type Route = (call: Call) => Response | undefined;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Real client over a stubbed fetch: records every request, answers the token exchange, routes the rest. */
function liveClient(route: Route): { client: AllureApiClient; calls: Call[] } {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/uaa/oauth/token")) {
      return json({ access_token: "secret-access", expires_in: 3600 });
    }
    const call: Call = { method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    return route(call) ?? json({ status: 404, message: "No handler found" }, 404);
  });
  const tokenManager = new TokenManager({ baseUrl: "https://allure.test", apiToken: "api-token" });
  return { client: new AllureApiClient({ baseUrl: "https://allure.test", tokenManager, defaultProjectId: 7 }), calls };
}

describe("typed create/update inputs", () => {
  it("expose DTO fields with types, enums and the legacy payload", () => {
    const results = createTestResultTools(createMockClient() as never);
    const create = getToolSchema(results.tools, "create_test_result");
    expect(create.additionalProperties).toBe(false);
    expect(create.properties?.status).toEqual({ type: "string", enum: ["failed", "broken", "passed", "skipped", "unknown"] });
    expect(create.properties?.launchId).toEqual({ type: "integer" });
    expect((create.properties?.payload as { description: string }).description).toContain("launchId, testCaseId, name");
    expect(results.tools.find((tool) => tool.name === "create_test_result")?.description).toContain("Required: launchId, name, status.");

    const cases = createTestCaseTools(createMockClient(7) as never);
    expect(cases.tools.find((tool) => tool.name === "create_test_case")?.description).toContain(
      "Required: name, projectId (Project ID; defaults to ALLURE_PROJECT_ID when omitted.)",
    );
    const update = getToolSchema(results.tools, "update_test_result");
    expect(update.required).toEqual(["id"]);
    expect((update.properties?.name as { description: string }).description).toContain("current name is read");
  });

  it("merge payload and top-level fields, top-level wins, projectId defaults", async () => {
    const client = createMockClient(7);
    client.post.mockResolvedValue({ id: 1 });
    await createLaunchTools(client as never).handlers.create_launch({ name: "top", autoclose: true, payload: { name: "legacy", external: false } });
    expect(client.post).toHaveBeenCalledWith("/api/launch", { name: "top", autoclose: true, external: false, projectId: 7 });
  });

  it.each([
    [{ name: "x", stauts: "passed", launchId: 1 }, "stauts: unknown argument"],
    [{ payload: { name: "x", status: "passed", launchId: 1, foo: 1 } }, "foo: unknown field"],
    [{ name: "x", status: "green", launchId: 1 }, "status: must be one of failed, broken, passed, skipped, unknown"],
    [{ name: "x", status: "passed", launchId: "7" }, "launchId: expected integer"],
    [{ name: "x", launchId: 1 }, "status: required"],
    [{ name: "x", status: "passed", launchId: 1, tags: [{ id: 1, label: "a" }] }, "tags[0].label: unknown field"],
  ])("reject %j before any request", async (args, problem) => {
    const client = createMockClient();
    await expect(createTestResultTools(client as never).handlers.create_test_result(args)).rejects.toThrow(problem);
    expect(client.post).not.toHaveBeenCalled();
  });

  it("reject an update with nothing to change", async () => {
    const client = createMockClient();
    await expect(createTestCaseTools(client as never).handlers.update_test_case({ id: 5 })).rejects.toThrow("no fields to update");
    expect(client.patch).not.toHaveBeenCalled();
  });
});

describe("update_test_result name handling", () => {
  it("reads and keeps the current name when it is omitted", async () => {
    const client = createMockClient();
    client.get.mockResolvedValue({ id: 9, name: "Current name" });
    client.patch.mockResolvedValue({ id: 9 });
    await createTestResultTools(client as never).handlers.update_test_result({ id: 9, description: "d" });
    expect(client.get).toHaveBeenCalledWith("/api/testresult/9");
    expect(client.patch).toHaveBeenCalledWith("/api/testresult/9", { description: "d", name: "Current name" });
  });

  it("sends the given name without a read", async () => {
    const client = createMockClient();
    client.patch.mockResolvedValue({ id: 9 });
    await createTestResultTools(client as never).handlers.update_test_result({ id: 9, payload: { name: "New" } });
    expect(client.get).not.toHaveBeenCalled();
    expect(client.patch).toHaveBeenCalledWith("/api/testresult/9", { name: "New" });
  });

  it("refuses when there is no name to keep", async () => {
    const client = createMockClient();
    client.get.mockResolvedValue({ id: 9 });
    await expect(createTestResultTools(client as never).handlers.update_test_result({ id: 9, testLayerId: 3 })).rejects.toThrow(
      "current test result has no name",
    );
    expect(client.patch).not.toHaveBeenCalled();
  });
});

describe("write audit log", () => {
  let dir: string;
  let logPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "allure-audit-"));
    logPath = join(dir, "state", "writes.jsonl");
    vi.stubEnv("ALLURE_MCP_AUDIT_LOG", logPath);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  const lines = () =>
    readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));

  it("records the real PATCH body, status, ids and name source; reads are not logged", async () => {
    const { client } = liveClient((call) => {
      if (call.method === "GET" && call.url.endsWith("/api/rs/testresult/9")) return json({ id: 9, name: "Kept" });
      if (call.method === "PATCH") return json({ id: 9, name: "Kept" });
      return undefined;
    });
    vi.stubEnv("ALLURE_API_PREFIX", "/api/rs");
    const { handlers } = buildToolRegistry(client);
    await handlers.get("get_test_result")!({ id: 9 });
    await handlers.get("update_test_result")!({ id: 9, description: "why" });

    const [entry] = lines();
    expect(lines()).toHaveLength(1);
    expect(entry).toMatchObject({
      tool: "update_test_result",
      ids: { id: 9 },
      requests: [{ method: "PATCH", path: "/api/testresult/9", body: { description: "why", name: "Kept" }, status: 200 }],
      result: { ok: true },
      notes: { nameSource: "current" },
    });
    expect(Date.parse(entry.ts)).not.toBeNaN();
  });

  it("records error kinds, including validation failures that never reached the server", async () => {
    const { client, calls } = liveClient((call) =>
      call.method === "POST" ? json({ message: "Validation error", errors: [{ field: "name", defaultMessage: "must not be blank" }] }, 409) : undefined,
    );
    const { handlers } = buildToolRegistry(client);
    await expect(handlers.get("create_launch")!({ name: "L" })).rejects.toThrow("validation");
    await expect(handlers.get("create_launch")!({ nmae: "L" })).rejects.toThrow("nmae: unknown argument");
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);

    const [server, local] = lines();
    expect(server.result).toMatchObject({ ok: false, kind: "validation" });
    expect(server.requests).toEqual([{ method: "POST", path: "/api/launch", body: { name: "L", projectId: 7 }, status: 409 }]);
    expect(local.result).toMatchObject({ ok: false, kind: "validation" });
    expect(local.requests).toEqual([]);
  });

  it("keeps the before/after snapshot of verified writes and marks failed verification", async () => {
    let layer = { id: 1, name: "Manual" };
    const { client } = liveClient((call) => {
      if (call.method === "GET") return json({ id: 4, name: "R", layer });
      if (call.method === "PATCH") {
        layer = { id: 99, name: "Other" };
        return json({});
      }
      return undefined;
    });
    const { handlers } = buildToolRegistry(client);
    await handlers.get("set_test_result_layer")!({ id: 4, layerId: 5 });
    const [entry] = lines();
    expect(entry.result).toEqual({ ok: false, kind: "partial_failure" });
    expect(entry.snapshot).toEqual({ before: { layer: { id: 1, name: "Manual" } }, after: { layer: { id: 99, name: "Other" } } });
  });

  it("list_recent_writes returns newest first with limit and tool filter", async () => {
    const { client } = liveClient((call) => (call.method === "POST" ? json({ id: 70 }) : undefined));
    const { handlers, tools } = buildToolRegistry(client);
    await handlers.get("create_launch")!({ name: "a" });
    await handlers.get("close_launch")!({ id: 70 });
    await handlers.get("create_launch")!({ name: "b" });
    expect(tools.find((tool) => tool.name === "list_recent_writes")?.annotations?.readOnlyHint).toBe(true);

    const all = (await handlers.get("list_recent_writes")!({ limit: 2 })) as { entries: Array<{ tool: string; args: { name?: string } }> };
    expect(all.entries.map((entry) => [entry.tool, entry.args.name])).toEqual([
      ["create_launch", "b"],
      ["close_launch", undefined],
    ]);
    const created = (await handlers.get("list_recent_writes")!({ tool: "create_launch" })) as { entries: Array<{ ids: unknown }> };
    expect(created.entries).toHaveLength(2);
    expect(created.entries[0].ids).toEqual({ createdId: 70 });
  });

  it("list_recent_writes on a missing log is empty, not an error", async () => {
    const { handlers } = buildToolRegistry(liveClient(() => undefined).client);
    expect(await handlers.get("list_recent_writes")!({})).toEqual({ path: logPath, entries: [], skippedLines: 0 });
  });
});

describe("maskSecrets", () => {
  it("masks secret-looking keys and bearer values at any depth", () => {
    expect(
      maskSecrets({ name: "x", apiToken: "t", nested: [{ password: "p", note: "Authorization: Bearer abc.def" }], links: [{ url: "u" }] }),
    ).toEqual({ name: "x", apiToken: "***", nested: [{ password: "***", note: "Authorization: Bearer ***" }], links: [{ url: "u" }] });
  });
});

describe("attachments", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("lists result and fixture attachment metadata", async () => {
    const client = createMockClient();
    client.get.mockImplementation(async (path: string) =>
      path === "/api/testresult/attachment"
        ? { content: [{ id: 1, name: "log.txt", contentType: "text/plain", contentLength: 10, entity: "test_result", missed: false }], totalElements: 1, last: true }
        : { content: [{ id: 2, name: "setup.json", contentType: "application/json", contentLength: 3, missed: true }], totalElements: 1 },
    );
    const result = await createAttachmentTools(client as never).handlers.list_test_result_attachments({ testResultId: 5, includeFixtures: true });
    expect(client.get).toHaveBeenCalledWith("/api/testresult/attachment", { testResultId: 5, page: undefined, size: 50, sort: undefined });
    expect(client.get).toHaveBeenCalledWith("/api/testresult/5/fixture/attachment", { page: undefined, size: 50, sort: undefined });
    expect(result).toEqual({
      testResultId: 5,
      attachments: [{ id: 1, name: "log.txt", contentType: "text/plain", contentLength: 10 }],
      total: 1,
      hasMore: false,
      fixtureAttachments: [{ id: 2, name: "setup.json", contentType: "application/json", contentLength: 3, missed: true }],
      fixtureTotal: 1,
    });
  });

  it("returns a capped text preview", async () => {
    const body = "line\n".repeat(40);
    const { client, calls } = liveClient(() => new Response(body, { headers: { "content-type": "text/plain;charset=UTF-8", "content-length": "200" } }));
    const result = await createAttachmentTools(client).handlers.get_test_result_attachment({ id: 3, maxBytes: 12 });
    expect(calls[0].url).toBe("https://allure.test/api/testresult/attachment/3/content");
    expect(result).toMatchObject({ id: 3, contentType: "text/plain;charset=UTF-8", contentLength: 200, text: "line\nline\nli", returnedBytes: 12, truncated: true });
  });

  it("returns a whole small text without truncation, from the fixture route", async () => {
    const { client, calls } = liveClient(() => new Response('{"a":1}', { headers: { "content-type": "application/json" } }));
    const result = await createAttachmentTools(client).handlers.get_test_result_attachment({ id: 8, fixture: true });
    expect(calls[0].url).toBe("https://allure.test/api/testfixtureresult/attachment/8/content");
    expect(result).toMatchObject({ source: "fixture", text: '{"a":1}', truncated: false });
  });

  it("never returns binary content", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]);
    const { client } = liveClient(() => new Response(png, { headers: { "content-type": "image/png", "content-length": "8" } }));
    const result = await createAttachmentTools(client).handlers.get_test_result_attachment({ id: 4 });
    expect(result).toEqual({ id: 4, source: "test_result", contentType: "image/png", contentLength: 8, content: "omitted: binary content is not returned" });
  });

  it("sniffs untyped bodies", () => {
    expect(looksLikeText("application/octet-stream", new TextEncoder().encode("plain log\n"))).toBe(true);
    expect(looksLikeText(null, new Uint8Array([1, 2, 3]))).toBe(false);
    expect(looksLikeText("application/zip", new TextEncoder().encode("PK"))).toBe(false);
  });
});
