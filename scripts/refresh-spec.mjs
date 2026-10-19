// Re-download the target instance's OpenAPI spec into spec/allure-openapi.json (paths + DTOs the tools rely on).
// Usage: ALLURE_TESTOPS_URL=... ALLURE_TOKEN=... [ALLURE_API_PREFIX=/api/rs] node scripts/refresh-spec.mjs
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

const keepSchemas = /^(TestResultPatchDto|TestCasePatchDto|TestCaseTreeSelectionDto|TestCaseBulk.*Dto|CustomFieldValueDto)$/;
const methods = new Set(["get", "post", "patch", "put", "delete"]);
const trimmed = {
  info: spec.info,
  servers: spec.servers,
  paths: Object.fromEntries(
    Object.entries(spec.paths).map(([path, ops]) => [path, Object.fromEntries(Object.keys(ops).filter((m) => methods.has(m)).map((m) => [m, {}]))]),
  ),
  components: { schemas: Object.fromEntries(Object.entries(spec.components.schemas).filter(([name]) => keepSchemas.test(name))) },
};
writeFileSync("spec/allure-openapi.json", JSON.stringify(trimmed, null, 1));
console.log(`saved spec for ${spec.info.version}: ${Object.keys(trimmed.paths).length} paths`);
