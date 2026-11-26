// Output compaction: Allure DTOs carry markdown+HTML twins, epoch-ms dates, Spring paging metadata and
// 150-line Java traces. The model needs none of that by default.

export interface CompactOptions {
  fullTrace?: boolean;
  traceFrames?: number;
}

// Frames from these packages are kept, e.g. ALLURE_APP_PACKAGES="com.acme,org.acme".
// Without it the first stack frames are kept as they are.
function appFrame(): RegExp {
  const packages = (process.env.ALLURE_APP_PACKAGES ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  if (packages.length === 0) return /^\s*at /;
  return new RegExp(`\\b(?:${packages.map((p) => p.replace(/\./g, "\\.")).join("|")})\\.`);
}

export function compactTrace(trace: string, frames = 8): string {
  const lines = trace.split("\n");
  const head = lines[0] ?? "";
  const causes = lines.filter((line) => /^\s*Caused by:/.test(line));
  const frame = appFrame();
  const app = lines.filter((line) => frame.test(line)).slice(0, frames);
  const omitted = lines.length - 1 - causes.length - app.length;
  return [head, ...causes, ...app.map((line) => line.trim()), omitted > 0 ? `… ${omitted} frames omitted (fullTrace: true for all)` : ""]
    .filter((line) => line.length > 0)
    .join("\n");
}

function isSpringPage(value: Record<string, unknown>): boolean {
  return Array.isArray(value.content) && "totalElements" in value && ("pageable" in value || "last" in value);
}

export function compact(value: unknown, options: CompactOptions = {}, depth = 0): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => compact(item, options, depth));
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  const record = value as Record<string, unknown>;
  if (isSpringPage(record)) {
    return {
      items: compact(record.content, options, depth),
      total: record.totalElements,
      page: record.number,
      size: record.size,
      hasMore: record.last === false,
    };
  }
  // Reference objects nested in a DTO (layer, status, customField, ...) keep only their identity.
  const isReference = depth > 0 && "id" in record && "name" in record;
  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(record)) {
    // Keep nulls: status=null on a manual result means "not executed" and must stay visible.
    if (raw === undefined) {
      continue;
    }
    if (key.endsWith("Html") && typeof record[key.slice(0, -4)] === "string") {
      continue;
    }
    if (/Date$/.test(key) && typeof raw === "number" && raw > 1e11) {
      out[key] = new Date(raw).toISOString();
      continue;
    }
    if (key === "trace" && typeof raw === "string" && !options.fullTrace) {
      out[key] = compactTrace(raw, options.traceFrames);
      continue;
    }
    if (isReference && /^(createdBy|lastModifiedBy|createdDate|lastModifiedDate|color)$/.test(key)) {
      continue;
    }
    out[key] = compact(raw, options, depth + 1);
  }
  return out;
}

export function formatCompact(value: unknown, options: CompactOptions = {}): string {
  if (value === undefined) {
    return "OK";
  }
  if (typeof value === "string") {
    return value;
  }
  return JSON.stringify(compact(value, options));
}
