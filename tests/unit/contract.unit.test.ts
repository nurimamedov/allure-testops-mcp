import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without type declarations
import { renderDtoSchemaModule } from "../../scripts/dto-schema-gen.mjs";
import { dtoFields, TYPED_WRITES } from "../../src/tools/dto-input.js";

// Spec snapshot of the target instance: `npm run spec:refresh` (needs ALLURE_* env) rewrites spec/allure-openapi.json.
const spec = JSON.parse(readFileSync("spec/allure-openapi.json", "utf8")) as {
  info: { version: string };
  paths: Record<string, Record<string, { requestBody?: string }>>;
  components: { schemas: Record<string, { properties?: Record<string, { readOnly?: boolean }> }> };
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
      const pattern = /client\.(get|post|patch|put|delete|download)(?:<[^>]*>)?\(\s*[`"](\/api\/[^`"]+)[`"]/g;
      for (const match of source.matchAll(pattern)) {
        calls.push({ method: match[1] === "download" ? "get" : match[1], path: match[2], file: `${dir}/${file}` });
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

describe("typed write tools against instance DTOs", () => {
  it("src/generated/dto-schemas.ts is generated from the current spec snapshot", () => {
    expect(readFileSync("src/generated/dto-schemas.ts", "utf8")).toBe(renderDtoSchemaModule(spec));
  });

  it.each(Object.entries(TYPED_WRITES))("%s sends the DTO its route expects", (_tool, write) => {
    const operation = spec.paths[write.path]?.[write.method.toLowerCase()];
    expect(operation).toBeDefined();
    expect(operation?.requestBody).toBe(write.options.dto);
    const writable = Object.entries(spec.components.schemas[write.options.dto].properties ?? {})
      .filter(([, prop]) => !prop.readOnly)
      .map(([name]) => name);
    expect(dtoFields(write.options.dto)).toEqual(writable);
  });
});
