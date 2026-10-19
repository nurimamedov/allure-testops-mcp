import { TokenManager } from "./auth.js";
import { recordHttpWrite } from "./audit.js";
import { AllureApiError, classifyHttpError } from "./errors.js";

type QueryValue = string | number | boolean | Array<string | number | boolean>;
type QueryParams = Record<string, QueryValue | undefined | null>;

export interface DownloadResult {
  contentType: string | null;
  declaredLength: number | undefined;
  bytes: Uint8Array;
  truncated: boolean;
}

export interface AllureApiClientOptions {
  baseUrl: string;
  tokenManager: TokenManager;
  defaultProjectId?: number;
}

export class AllureApiClient {
  private readonly baseUrl: string;
  private readonly tokenManager: TokenManager;
  readonly defaultProjectId: number | undefined;
  private readonly maxGetRetries = 2;
  private readonly requestTimeoutMs = 30000;

  constructor(options: AllureApiClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.tokenManager = options.tokenManager;
    this.defaultProjectId = options.defaultProjectId;
  }

  async get<T>(path: string, query?: QueryParams): Promise<T> {
    return this.request<T>("GET", path, undefined, query);
  }

  async post<T>(
    path: string,
    body?: unknown,
    query?: QueryParams,
  ): Promise<T> {
    return this.request<T>("POST", path, body, query);
  }

  async patch<T>(
    path: string,
    body?: unknown,
    query?: QueryParams,
  ): Promise<T> {
    return this.request<T>("PATCH", path, body, query);
  }

  async put<T>(path: string, body?: unknown, query?: QueryParams): Promise<T> {
    return this.request<T>("PUT", path, body, query);
  }

  async delete<T = unknown>(path: string, query?: QueryParams): Promise<T> {
    return this.request<T>("DELETE", path, undefined, query);
  }

  /**
   * GET a binary/text body without buffering it whole: reads at most maxBytes (0 = headers only) and cancels the rest.
   * Never parses JSON; callers decide whether the bytes are safe to show.
   */
  async download(path: string, query: QueryParams | undefined, maxBytes: number): Promise<DownloadResult> {
    const response = await this.send("GET", path, undefined, query);
    const contentType = response.headers.get("content-type");
    const lengthHeader = response.headers.get("content-length");
    const declaredLength = lengthHeader !== null && lengthHeader !== "" ? Number(lengthHeader) : undefined;
    const chunks: Uint8Array[] = [];
    let received = 0;
    let truncated = false;
    const reader = response.body?.getReader();
    if (reader) {
      try {
        for (;;) {
          if (received >= maxBytes) {
            // Budget used up: one more read tells whether anything was left behind.
            truncated = maxBytes > 0 && !(await reader.read()).done;
            break;
          }
          const { done, value } = await reader.read();
          if (done) break;
          const room = maxBytes - received;
          if (value.length > room) {
            chunks.push(value.subarray(0, room));
            received += room;
            truncated = true;
            break;
          }
          chunks.push(value);
          received += value.length;
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    }
    const bytes = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return { contentType, declaredLength: Number.isNaN(declaredLength) ? undefined : declaredLength, bytes, truncated };
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    query?: QueryParams,
  ): Promise<T> {
    const response = await this.send(method, path, body, query);

    if (response.status === 204) {
      return undefined as T;
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      return (await response.json()) as T;
    }

    throw new AllureApiError({
      kind: "unsupported_endpoint",
      method,
      path,
      status: response.status,
      message: `returned non-JSON content (${contentType})`,
      hint: "Check ALLURE_API_PREFIX (this instance serves the API under /api/rs).",
    });
  }

  /** Sends one request with re-auth on 401 and GET retries; returns the OK response or throws a classified error. */
  private async send(method: string, path: string, body: unknown, query: QueryParams | undefined): Promise<Response> {
    let accessToken = await this.tokenManager.getAccessToken();
    const url = this.buildUrl(path, query);
    const retries = method === "GET" ? this.maxGetRetries : 0;
    let reauthenticated = false;
    const audit = method === "GET" ? undefined : recordHttpWrite({ method, path, ...(query ? { query } : {}), body });

    for (let attempt = 0; attempt <= retries; attempt += 1) {
      let response: Response;
      try {
        response = await fetch(url, {
          method,
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${accessToken}`,
            ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(this.requestTimeoutMs),
        });

      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (attempt < retries && this.isRetryableNetworkError(message)) {
          await this.wait(300 * (attempt + 1));
          continue;
        }
        throw error;
      }

      if (!response.ok) {
        const text = await response.text();
        if (response.status === 401 && !reauthenticated) {
          // Access token expired or was revoked server-side: exchange again once, then replay.
          reauthenticated = true;
          this.tokenManager.invalidate();
          accessToken = await this.tokenManager.getAccessToken();
          attempt -= 1;
          continue;
        }
        if (attempt < retries && [502, 503, 504].includes(response.status)) {
          await this.wait(300 * (attempt + 1));
          continue;
        }
        if (audit) audit.status = response.status;
        throw classifyHttpError(method, path, response.status, text);
      }

      if (audit) audit.status = response.status;
      return response;
    }

    throw new Error(`Allure API ${method} ${path} failed after retries.`);
  }

  private buildUrl(path: string, query?: QueryParams): string {
    const normalizedPath = path.startsWith("/") ? path : `/${path}`;
    const apiPath = normalizedPath.replace(/^\/api(?=\/)/, process.env.ALLURE_API_PREFIX ?? "/api");
    const url = new URL(`${this.baseUrl}${apiPath}`);

    if (!query) {
      return url.toString();
    }

    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) {
        continue;
      }

      if (Array.isArray(value)) {
        for (const item of value) {
          url.searchParams.append(key, String(item));
        }
      } else {
        url.searchParams.append(key, String(value));
      }
    }

    return url.toString();
  }

  private isRetryableNetworkError(message: string): boolean {
    const lower = message.toLowerCase();
    return (
      lower.includes("fetch failed") ||
      lower.includes("timed out") ||
      lower.includes("econnreset") ||
      lower.includes("eai_again")
    );
  }

  private async wait(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }
}
