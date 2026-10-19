import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { AllureApiError } from "./errors.js";

// Write audit: every non-read tool call appends one JSONL line (tool, ids, HTTP write bodies, outcome, verified-write snapshot).
// Path: ALLURE_MCP_AUDIT_LOG, else $XDG_STATE_HOME/allure-testops-mcp/writes.jsonl, else ~/.local/state/allure-testops-mcp/writes.jsonl.

export interface HttpWriteRecord {
  method: string;
  path: string;
  query?: unknown;
  body?: unknown;
  status?: number;
}

interface AuditContext {
  requests: HttpWriteRecord[];
  notes: Record<string, unknown>;
}

export interface AuditEntry {
  ts: string;
  tool: string;
  ids: Record<string, unknown>;
  args: unknown;
  requests: HttpWriteRecord[];
  result: { ok: boolean; kind?: string; message?: string };
  snapshot?: unknown;
  notes?: Record<string, unknown>;
}

const storage = new AsyncLocalStorage<AuditContext>();

const SECRET_KEY = /(token|password|passwd|secret|authorization|api[-_]?key|cookie|credential)/i;
// Keeps one log line readable and bounded; the server-side state is the source of truth, the log is a trail.
const MAX_SECTION_CHARS = 20_000;
const MAX_READ_BYTES = 4 * 1024 * 1024;

export function auditLogPath(): string {
  if (process.env.ALLURE_MCP_AUDIT_LOG) {
    return process.env.ALLURE_MCP_AUDIT_LOG;
  }
  const stateHome = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(stateHome, "allure-testops-mcp", "writes.jsonl");
}

/** Called by the HTTP client for every non-GET request inside an audited tool call; returns the record so status can be filled in. */
export function recordHttpWrite(record: HttpWriteRecord): HttpWriteRecord | undefined {
  const context = storage.getStore();
  if (!context) {
    return undefined;
  }
  context.requests.push(record);
  return record;
}

/** Lets a handler add facts to its audit line (e.g. where an implicit field value came from). */
export function noteAudit(notes: Record<string, unknown>): void {
  const context = storage.getStore();
  if (context) {
    Object.assign(context.notes, notes);
  }
}

export function maskSecrets(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replace(/\b(Bearer|Basic|Api-Token)\s+[^\s"']+/gi, "$1 ***");
  }
  if (Array.isArray(value)) {
    return value.map(maskSecrets);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, SECRET_KEY.test(key) ? "***" : maskSecrets(item)]),
    );
  }
  return value;
}

function bounded(value: unknown): unknown {
  if (value === undefined) {
    return undefined;
  }
  const text = JSON.stringify(value);
  if (text === undefined || text.length <= MAX_SECTION_CHARS) {
    return value;
  }
  return { truncated: true, chars: text.length, preview: text.slice(0, 2000) };
}

function collectIds(args: unknown, result: unknown, tool: string): Record<string, unknown> {
  const ids: Record<string, unknown> = {};
  if (args && typeof args === "object" && !Array.isArray(args)) {
    for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
      const isId = key === "id" || /Ids?$/.test(key);
      const numeric = typeof value === "number" || (Array.isArray(value) && value.every((item) => typeof item === "number"));
      if (isId && numeric) {
        ids[key] = value;
      }
    }
  }
  if (tool.startsWith("create_") && result && typeof result === "object" && typeof (result as { id?: unknown }).id === "number") {
    ids.createdId = (result as { id: number }).id;
  }
  return ids;
}

function snapshotOf(result: unknown): unknown {
  if (!result || typeof result !== "object") {
    return undefined;
  }
  const record = result as Record<string, unknown>;
  if (record.snapshot !== undefined) {
    return record.snapshot;
  }
  if (record.before !== undefined || record.after !== undefined) {
    return { before: record.before, after: record.after };
  }
  return undefined;
}

function appendEntry(entry: AuditEntry): void {
  const path = auditLogPath();
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    appendFileSync(path, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch (error) {
    // The write itself already happened (or failed) on the server; a broken log must not turn it into a tool error.
    console.error(`audit log append failed (${path}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Runs a write tool handler and appends one audit line whatever the outcome; rethrows the handler error. */
export async function runAudited(tool: string, args: unknown, handler: () => Promise<unknown>): Promise<unknown> {
  const context: AuditContext = { requests: [], notes: {} };
  const started = Date.now();
  let result: unknown;
  let failure: unknown;
  try {
    result = await storage.run(context, handler);
    return result;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const verifiedFailure = result && typeof result === "object" && (result as { ok?: unknown }).ok === false;
    const entry: AuditEntry = {
      ts: new Date(started).toISOString(),
      tool,
      ids: collectIds(args, result, tool),
      args: bounded(maskSecrets(args)),
      requests: context.requests.map((record) => ({ ...record, query: maskSecrets(record.query), body: bounded(maskSecrets(record.body)) })),
      result:
        failure !== undefined
          ? {
              ok: false,
              kind: failure instanceof AllureApiError ? failure.kind : "error",
              message: String(maskSecrets(failure instanceof Error ? failure.message : String(failure))).slice(0, 500),
            }
          : verifiedFailure
            ? { ok: false, kind: "partial_failure" }
            : { ok: true },
    };
    const snapshot = failure === undefined ? snapshotOf(result) : undefined;
    if (snapshot !== undefined) {
      entry.snapshot = bounded(snapshot);
    }
    if (Object.keys(context.notes).length > 0) {
      entry.notes = context.notes;
    }
    appendEntry(entry);
  }
}

/** Newest first. Reads only the tail of the log, so a large file stays cheap. */
export function readRecentWrites(limit: number, tool?: string): { path: string; entries: AuditEntry[]; skippedLines: number } {
  const path = auditLogPath();
  if (!existsSync(path)) {
    return { path, entries: [], skippedLines: 0 };
  }
  const fd = openSync(path, "r");
  let text: string;
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, MAX_READ_BYTES);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    text = buffer.toString("utf8");
    if (length < size) {
      // Drop the first, possibly partial line.
      text = text.slice(text.indexOf("\n") + 1);
    }
  } finally {
    closeSync(fd);
  }
  const entries: AuditEntry[] = [];
  let skippedLines = 0;
  const lines = text.split("\n").filter((line) => line.trim().length > 0);
  for (let index = lines.length - 1; index >= 0 && entries.length < limit; index -= 1) {
    try {
      const entry = JSON.parse(lines[index]) as AuditEntry;
      if (!tool || entry.tool === tool) {
        entries.push(entry);
      }
    } catch {
      skippedLines += 1;
    }
  }
  return { path, entries, skippedLines };
}
