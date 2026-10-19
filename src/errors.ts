export type AllureErrorKind =
  | "invalid_query"
  | "unsupported_endpoint"
  | "not_found"
  | "forbidden"
  | "auth"
  | "validation"
  | "partial_failure"
  | "server"
  | "http";

export interface AllureApiErrorInit {
  kind: AllureErrorKind;
  method: string;
  path: string;
  status?: number;
  message: string;
  hint?: string;
  fields?: string[];
}

/** Error with a machine-readable kind so callers (and the model) can tell syntax, routing and permission problems apart. */
export class AllureApiError extends Error {
  readonly kind: AllureErrorKind;
  readonly status?: number;
  readonly fields?: string[];

  constructor(init: AllureApiErrorInit) {
    const status = init.status !== undefined ? ` HTTP ${init.status}` : "";
    const fields = init.fields?.length ? ` Fields: ${init.fields.join("; ")}.` : "";
    const hint = init.hint ? ` Hint: ${init.hint}` : "";
    super(`${init.kind}${status}: ${init.method} ${init.path} — ${init.message}.${fields}${hint}`);
    this.name = "AllureApiError";
    this.kind = init.kind;
    this.status = init.status;
    this.fields = init.fields;
  }
}

interface ServerErrorBody {
  message?: string;
  errors?: Array<{ field?: string; defaultMessage?: string; message?: string }>;
}

function parseBody(text: string): ServerErrorBody {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as ServerErrorBody) : {};
  } catch {
    return {};
  }
}

export function classifyHttpError(method: string, path: string, status: number, text: string): AllureApiError {
  const body = parseBody(text);
  const serverMessage = (body.message ?? text).slice(0, 500) || `HTTP ${status}`;
  const fields = (body.errors ?? [])
    .map((e) => [e.field, e.defaultMessage ?? e.message].filter(Boolean).join(": "))
    .filter((e) => e.length > 0);
  const base = { method, path, status, message: serverMessage };

  if (status === 400 && /invalid (aql|query)/i.test(serverMessage)) {
    return new AllureApiError({
      ...base,
      kind: "invalid_query",
      hint: 'AQL syntax: contains is ~= (not ~), lists use [..], custom fields cf["Name"]. See the search tool description for verified examples.',
    });
  }
  if (status === 404 && /no handler found/i.test(serverMessage)) {
    return new AllureApiError({
      ...base,
      kind: "unsupported_endpoint",
      hint: "This route does not exist on this Allure version; the MCP server needs a route fix (npm run test:contract).",
    });
  }
  if (status === 404) {
    return new AllureApiError({ ...base, kind: "not_found", hint: "Check the id; it may also belong to a deleted entity." });
  }
  if (status === 403) {
    return new AllureApiError({
      ...base,
      kind: "forbidden",
      hint: "The API token has no rights for this entity — usually it belongs to another project. This is not the same as 'no data'.",
    });
  }
  if (status === 401) {
    return new AllureApiError({ ...base, kind: "auth", hint: "ALLURE_TOKEN is invalid or expired; issue a new API token." });
  }
  if (status === 409 || status === 422 || /validation/i.test(serverMessage)) {
    return new AllureApiError({
      ...base,
      kind: "validation",
      fields,
      hint: "The payload is missing required fields or has invalid values; nothing was changed.",
    });
  }
  if (status >= 500) {
    return new AllureApiError({ ...base, kind: "server" });
  }
  return new AllureApiError({ ...base, kind: "http", fields });
}
