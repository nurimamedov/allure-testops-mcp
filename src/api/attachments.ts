import type { AllureApiClient, DownloadResult } from "../client.js";

type QueryValue = string | number | boolean | Array<string | number | boolean>;
type QueryParams = Record<string, QueryValue | undefined>;

export function listTestResultAttachments(client: AllureApiClient, testResultId: number, query: QueryParams): Promise<unknown> {
  return client.get("/api/testresult/attachment", { testResultId, ...query });
}

export function listTestResultFixtureAttachments(client: AllureApiClient, testResultId: number, query: QueryParams): Promise<unknown> {
  return client.get(`/api/testresult/${testResultId}/fixture/attachment`, query);
}

export function downloadTestResultAttachment(client: AllureApiClient, id: number, maxBytes: number): Promise<DownloadResult> {
  return client.download(`/api/testresult/attachment/${id}/content`, undefined, maxBytes);
}

export function downloadTestFixtureResultAttachment(client: AllureApiClient, id: number, maxBytes: number): Promise<DownloadResult> {
  return client.download(`/api/testfixtureresult/attachment/${id}/content`, undefined, maxBytes);
}
