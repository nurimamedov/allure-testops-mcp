// Regenerates src/generated/dto-schemas.ts from spec/allure-openapi.json (no network).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { renderDtoSchemaModule, REQUEST_DTOS } from "./dto-schema-gen.mjs";

const spec = JSON.parse(readFileSync("spec/allure-openapi.json", "utf8"));
mkdirSync("src/generated", { recursive: true });
writeFileSync("src/generated/dto-schemas.ts", renderDtoSchemaModule(spec));
console.log(`generated ${REQUEST_DTOS.length} DTO schemas for ${spec.info.version}`);
