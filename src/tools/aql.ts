// AQL syntax verified against Allure TestOps 4.22.1 (allure.example.com, 2026-10-19).
// The server answers 400 "invalid AQL" without details, so the hints below are the only guidance a caller gets.

export const AQL_SYNTAX =
  "AQL (verified on this instance): contains is `~=` (plain `~` is invalid); " +
  "equality `=` / `!=`; lists use square brackets: `id in [1, 2]`, `tag in [\"smoke\"]` (parentheses are invalid); " +
  "custom fields by NAME only: `cf[\"Section1\"] = \"x\"`, unset: `cf[\"Section1\"] is null` (or `is empty`); " +
  "`cf[57]` by id is invalid; combine with `and` / `or` / `not`. " +
  "Test case fields: name, id, tag, layer (e.g. layer = \"Automated\"), status (e.g. status = \"Active\"), createdDate (epoch ms). " +
  "Launch fields: name, createdDate. Test result fields: launch, status (\"failed\", \"broken\", \"passed\", ...), testCase.";

export const AQL_EXAMPLES = {
  testCases: [
    'name ~= "продукт"',
    'name ~= "продукт" and tag = "1.13.0"',
    'id in [885905, 566481]',
    'cf["Section1"] is null',
    'layer = "Automated" and status = "Active"',
  ],
  launches: ['name ~= "release/1.19.0"', "createdDate > 1792400000000"],
  testResults: ['launch = 736131 and status = "failed"', "launch = 736131 and testCase in [885905, 566481]"],
};

/**
 * Rewrites forms that are always invalid on this server into their valid equivalent
 * and rejects forms that cannot be fixed mechanically.
 */
export function normalizeAql(raw: string): string {
  const query = raw.trim();
  if (query.length === 0) {
    throw new Error("invalid_query: AQL query is empty. " + AQL_SYNTAX);
  }
  if (/\bcf\[\s*\d+\s*\]/.test(query)) {
    throw new Error(
      'invalid_query: custom fields must be referenced by name, e.g. cf["Feature"], not by numeric id. ' + AQL_SYNTAX,
    );
  }
  // Rewrite only outside string literals so values like "a~b" stay intact.
  const contains = query
    .split(/("(?:\\.|[^"\\])*")/)
    .map((part, index) => (index % 2 === 1 ? part : part.replace(/(^|[^~!<>=])~(?!=)/g, "$1~=")))
    .join("");
  return contains.replace(
    /\bin\s*\(((?:\s*(?:"(?:\\.|[^"\\])*"|[\w.-]+)\s*,?)*)\)/g,
    (_match, items: string) => `in [${items.trim()}]`,
  );
}
