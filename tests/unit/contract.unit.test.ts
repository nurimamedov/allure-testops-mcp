import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Spec snapshot of the target instance: `npm run spec:refresh` (needs ALLURE_* env) rewrites spec/allure-openapi.json.
const spec = JSON.parse(readFileSync("spec/allure-openapi.json", "utf8")) as {
  info: { version: string };
  paths: Record<string, Record<string, unknown>>;
};

function normalizePath(path: string): string {
  return path.replace(/\$?\{[^}]+\}/g, "{}");
}

function collectCalls(): Array<{ method: string; path: string; file: string }> {
  const calls: Array<{ method: string; path: string; file: string }> = [];
  const dirs = ["src/api", "src/tools"];
  for (const dir of dirs) {
    for (const file of readdirSync(dir).filter((name) => name.endsWith(".ts"))) {
      const source = readFileSync(join(dir, file), "utf8");
      const pattern = /client\.(get|post|patch|put|delete)(?:<[^>]*>)?\(\s*[`"](\/api\/[^`"]+)[`"]/g;
      for (const match of source.matchAll(pattern)) {
        calls.push({ method: match[1], path: match[2], file: `${dir}/${file}` });
      }
    }
  }
  return calls;
}

describe("API contract against instance spec", () => {
  const known = new Set<string>();
  for (const [path, ops] of Object.entries(spec.paths)) {
    for (const method of Object.keys(ops)) {
      known.add(`${method.toUpperCase()} ${normalizePath(path)}`);
    }
  }

  const calls = collectCalls();

  it("finds the client calls it is supposed to check", () => {
    expect(calls.length).toBeGreaterThan(40);
  });

  it(`every route exists in Allure ${spec.info.version}`, () => {
    const missing = calls
      .map((call) => ({ ...call, key: `${call.method.toUpperCase()} ${normalizePath(call.path.replace(/^\/api/, ""))}` }))
      .filter((call) => !known.has(call.key))
      .map((call) => `${call.key} (${call.file})`);
    expect(missing).toEqual([]);
  });
});
