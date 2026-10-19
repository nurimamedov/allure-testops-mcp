import type { AllureApiClient } from "../client.js";
import * as api from "../api/attachments.js";
import type { ToolBundle } from "./types.js";
import { asObject, getOptionalBoolean, getOptionalNumber, getRequiredId, pickPagination } from "./utils.js";

// Read-only attachment access: metadata always, text content only as a size-capped preview, binary content never.

export const DEFAULT_ATTACHMENT_BYTES = 8 * 1024;
export const MAX_ATTACHMENT_BYTES = 64 * 1024;
const SNIFF_BYTES = 512;

type AttachmentRow = { id?: number; name?: string; contentType?: string; contentLength?: number; missed?: boolean; entity?: string };

const TEXT_TYPE = /^(text\/|application\/(json|xml|yaml|x-yaml|javascript|x-ndjson|x-sh|sql|graphql|[\w.+-]*\+(json|xml)))/i;
const BINARY_TYPE = /^(image|video|audio|font)\/|^application\/(zip|gzip|x-gzip|x-tar|pdf|vnd\.|x-7z|java-archive|x-msdownload)/i;

function rowsOf(page: unknown): { rows: AttachmentRow[]; total?: number; last?: boolean } {
  const record = (page ?? {}) as { content?: unknown; totalElements?: number; last?: boolean };
  const content = Array.isArray(record.content) ? (record.content as AttachmentRow[]) : [];
  return {
    rows: content.map((row) => ({
      id: row.id,
      name: row.name,
      contentType: row.contentType,
      contentLength: row.contentLength,
      ...(row.missed ? { missed: true } : {}),
    })),
    total: record.totalElements,
    last: record.last,
  };
}

/** Text only when the content type says so, or when an untyped/octet-stream body has no control bytes. */
export function looksLikeText(contentType: string | null, bytes: Uint8Array): boolean {
  if (contentType && TEXT_TYPE.test(contentType)) {
    return true;
  }
  if (contentType && BINARY_TYPE.test(contentType)) {
    return false;
  }
  const sample = bytes.subarray(0, SNIFF_BYTES);
  for (const byte of sample) {
    if (byte === 0 || (byte < 32 && byte !== 9 && byte !== 10 && byte !== 13)) {
      return false;
    }
  }
  return sample.length > 0;
}

export function createAttachmentTools(client: AllureApiClient): ToolBundle {
  const tools = [
    {
      name: "list_test_result_attachments",
      description:
        "List attachments of a test result (metadata only: id, name, contentType, contentLength; missed = file lost in storage). " +
        "includeFixtures adds attachments of its setup/teardown fixtures. Read a text attachment with get_test_result_attachment.",
      inputSchema: {
        type: "object" as const,
        properties: {
          testResultId: { type: "number" },
          includeFixtures: { type: "boolean", description: "Also list fixture (setup/teardown) attachments. Default false." },
          page: { type: "number" },
          size: { type: "number", description: "Page size, default 50." },
          sort: { type: "array", items: { type: "string" } },
        },
        required: ["testResultId"],
      },
    },
    {
      name: "get_test_result_attachment",
      description:
        "Read one test result attachment by attachment id (from list_test_result_attachments). Returns its content type and size, " +
        `plus a text preview of at most maxBytes (default ${DEFAULT_ATTACHMENT_BYTES}, max ${MAX_ATTACHMENT_BYTES}) for text content ` +
        "(logs, JSON, XML). Binary content (images, archives, video) is never returned. fixture: true reads a fixture attachment.",
      inputSchema: {
        type: "object" as const,
        properties: {
          id: { type: "number", description: "Attachment ID." },
          fixture: { type: "boolean", description: "The id belongs to a fixture (setup/teardown) attachment." },
          maxBytes: { type: "number", description: `Text preview cap in bytes (default ${DEFAULT_ATTACHMENT_BYTES}, max ${MAX_ATTACHMENT_BYTES}).` },
        },
        required: ["id"],
      },
    },
  ];

  const handlers = {
    list_test_result_attachments: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const testResultId = getRequiredId(args, "testResultId");
      const query = { ...pickPagination(args) };
      query.size = query.size ?? 50;
      const own = rowsOf(await api.listTestResultAttachments(client, testResultId, query));
      const result: Record<string, unknown> = { testResultId, attachments: own.rows, total: own.total, hasMore: own.last === false };
      if (getOptionalBoolean(args, "includeFixtures")) {
        const fixtures = rowsOf(await api.listTestResultFixtureAttachments(client, testResultId, query));
        result.fixtureAttachments = fixtures.rows;
        result.fixtureTotal = fixtures.total;
      }
      return result;
    },
    get_test_result_attachment: async (rawArgs: unknown) => {
      const args = asObject(rawArgs);
      const id = getRequiredId(args);
      const requested = getOptionalNumber(args, "maxBytes") ?? DEFAULT_ATTACHMENT_BYTES;
      const maxBytes = Math.max(0, Math.min(Math.floor(requested), MAX_ATTACHMENT_BYTES));
      const fixture = getOptionalBoolean(args, "fixture") === true;
      const download = fixture
        ? await api.downloadTestFixtureResultAttachment(client, id, maxBytes)
        : await api.downloadTestResultAttachment(client, id, maxBytes);
      const base = {
        id,
        source: fixture ? "fixture" : "test_result",
        contentType: download.contentType,
        contentLength: download.declaredLength,
      };
      if (!looksLikeText(download.contentType, download.bytes)) {
        return { ...base, content: "omitted: binary content is not returned" };
      }
      const text = new TextDecoder("utf-8", { fatal: false }).decode(download.bytes);
      return {
        ...base,
        text,
        returnedBytes: download.bytes.length,
        truncated: download.truncated,
        ...(download.truncated ? { note: `preview cut at ${maxBytes} bytes; raise maxBytes (max ${MAX_ATTACHMENT_BYTES}) for more` } : {}),
      };
    },
  };

  return { tools, handlers };
}
