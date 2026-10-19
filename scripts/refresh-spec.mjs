// Re-download the target instance's OpenAPI spec into spec/allure-openapi.json (paths + DTOs the tools rely on).
// Usage: ALLURE_TESTOPS_URL=... ALLURE_TOKEN=... [ALLURE_API_PREFIX=/api/rs] node scripts/refresh-spec.mjs
// Then `npm run schemas:generate` rebuilds src/generated/dto-schemas.ts from the snapshot.
import { writeFileSync } from "node:fs";

const base = process.env.ALLURE_TESTOPS_URL?.replace(/\/+$/, "");
const token = process.env.ALLURE_TOKEN;
if (!base || !token) throw new Error("ALLURE_TESTOPS_URL and ALLURE_TOKEN are required");
const prefix = process.env.ALLURE_API_PREFIX ?? "/api";

const form = new URLSearchParams({ grant_type: "apitoken", scope: "openid", token });
const auth = await (await fetch(`${base}/api/uaa/oauth/token`, { method: "POST", headers: { Accept: "application/json" }, body: form })).json();
const response = await fetch(`${base}${prefix}/v3/api-docs`, { headers: { Authorization: `Bearer ${auth.access_token}` } });
if (!response.ok) throw new Error(`spec download failed: HTTP ${response.status}`);
const spec = await response.json();

// Request DTOs of the typed write tools, attachment rows, and the DTOs used by the verified bulk writes.
const rootSchemas = [
  "TestCaseCreateDto",
  "TestCasePatchDto",
  "LaunchCreateDto",
  "LaunchPatchDto",
  "TestResultCreateDto",
  "TestResultPatchDto",
  "TestPlanCreateDto",
  "TestPlanPatchDto",
  "TestResultAttachmentRowDto",
  "TestFixtureResultAttachmentRowDto",
];
const extraSchemas = /^(TestCaseTreeSelectionDto|TestCaseBulk.*Dto|CustomFieldValueDto)$/;
const refName = (ref) => ref.replace("#/components/schemas/", "");

const keep = new Set(Object.keys(spec.components.schemas).filter((name) => extraSchemas.test(name)));
const visited = new Set();
const stack = [...rootSchemas];
while (stack.length > 0) {
  const name = stack.pop();
  if (visited.has(name)) continue;
  visited.add(name);
  if (!spec.components.schemas[name]) throw new Error(`schema ${name} is missing in ${spec.info.version}`);
  keep.add(name);
  for (const match of JSON.stringify(spec.components.schemas[name]).matchAll(/#\/components\/schemas\/(\w+)/g)) {
    stack.push(match[1]);
  }
}

// Each operation keeps only the name of its JSON request body DTO: enough for the contract test to tie tools to DTOs.
const methods = new Set(["get", "post", "patch", "put", "delete"]);
function trimOperation(op) {
  const ref = op.requestBody?.content?.["application/json"]?.schema?.$ref;
  return ref ? { requestBody: refName(ref) } : {};
}
const trimmed = {
  info: spec.info,
  servers: spec.servers,
  paths: Object.fromEntries(
    Object.entries(spec.paths).map(([path, ops]) => [
      path,
      Object.fromEntries(Object.entries(ops).filter(([m]) => methods.has(m)).map(([m, op]) => [m, trimOperation(op)])),
    ]),
  ),
  components: {
    schemas: Object.fromEntries(Object.entries(spec.components.schemas).filter(([name]) => keep.has(name)).sort(([a], [b]) => a.localeCompare(b))),
  },
};
writeFileSync("spec/allure-openapi.json", JSON.stringify(trimmed, null, 1));
console.log(`saved spec for ${spec.info.version}: ${Object.keys(trimmed.paths).length} paths, ${keep.size} schemas`);
