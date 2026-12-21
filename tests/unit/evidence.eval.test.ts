import { describe, expect, it } from "vitest";
import { createInsightTools } from "../../src/tools/insights.js";
import { compareResults } from "../../src/tools/launch-results.js";
import { createMockClient } from "./tool-test-helpers.js";

const row = { id: 10, testCaseId: 1, assignee: "Me", status: null };
const other = { ...row, id: 11, testCaseId: 2, assignee: "me" };

async function pending(content: unknown[], totalElements = content.length) {
  const c = createMockClient();
  c.get.mockResolvedValueOnce({ projectId: 5, closed: false })
    .mockResolvedValueOnce({ content, last: true, totalElements });
  return createInsightTools(c as never).handlers.list_unexecuted_results({ launchId: 42, assignee: "Me" });
}

describe("launch evidence", () => {
  it("requires complete coverage before reporting zero pending assignments", async () => {
    expect(await pending([other])).toMatchObject({ pendingState: "none", count: 0, complete: true });
    expect(await pending([other], 2)).toMatchObject({ pendingState: "unknown", count: 0, complete: false });
    expect(await pending([row])).toMatchObject({ pendingState: "found", count: 1, complete: true });
  });

  it("keeps partial matches visible on duplicate or malformed rows", async () => {
    for (const extra of [null, row, { ...other, id: 0 }, { ...other, status: " " }]) {
      expect(await pending([row, extra])).toMatchObject({ pendingState: "unknown", count: 1, items: [{ resultId: 10 }] });
    }
    expect(await pending([{ ...row, testCaseId: undefined }])).toMatchObject({ pendingState: "unknown" });
  });

  it("preserves result identity when API order changes", async () => {
    const second = { ...other, assignee: "Me" };
    expect(await pending([second, row])).toEqual(await pending([row, second]));
    expect(compareResults([row, other], [])).toEqual(compareResults([other, row], []));
  });
});

it("requires 21 unique rows and a valid assignee for the negative conclusion", async () => {
  const all = Array.from({length: 21}, (_, i) => ({...other, id: i+1}));
  expect(await pending(all)).toMatchObject({pendingState: "none", read: 21});
  expect(await pending(all.slice(1), 21)).toMatchObject({pendingState: "unknown", read: 20});
  expect(await pending([{...row, assignee: {login: "Me"}}])).toMatchObject({pendingState: "unknown"});
  expect(await pending([{...row, assignee: " Me "}])).toMatchObject({pendingState: "unknown"});
  expect(await pending([{...row, launchId: 43}])).toMatchObject({pendingState: "unknown"});
});
