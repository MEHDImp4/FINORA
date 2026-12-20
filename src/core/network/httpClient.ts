import { fetch as expoFetch } from "expo/fetch";
import { carriesCredentialHeaders, hasCredentialQuery, httpOrigin, sameHttpOrigin } from "./credentialOrigin";
import {
  NetworkError,
  AuthenticationError,
  ServerUnavailableError,
  SecurityError,
  FinoraError
} from "../errors";
import { logger, sanitizeData } from "./logger";

export type RetryPolicy = "safe" | "none" | "explicit";

export interface RequestOptions extends RequestInit {
  timeoutMs?: number;
  retries?: number;
  retryPolicy?: RetryPolicy;
  retrySafe?: boolean;
  params?: Record<string, string | number | boolean | undefined>;
}

/** HTTP methods considered idempotent/safe to retry automatically on network errors. */
const SAFE_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export interface HttpClientConfig {
  baseUrl?: string;
  defaultHeaders?: Record<string, string>;
  defaultTimeoutMs?: number;
  defaultRetries?: number;
}

export class HttpClient {
  private baseUrl: string;
  private defaultHeaders: Record<string, string>;
  private defaultTimeoutMs: number;
  private defaultRetries: number;

  constructor(config: HttpClientConfig = {}) {
    this.baseUrl = config.baseUrl || "";
    this.defaultHeaders = {
      Accept: "application/json",
      "Content-Type": "application/json",
      ...(config.defaultHeaders || {})
    };
    this.defaultTimeoutMs = config.defaultTimeoutMs ?? 15000;
    this.defaultRetries = config.defaultRetries ?? 2;
  }

  public setBaseUrl(url: string): void {
    this.baseUrl = url.replace(/\/+$/, "");
  }

  public setDefaultHeader(key: string, value: string): void {
    this.defaultHeaders[key] = value;
  }

  public removeDefaultHeader(key: string): void {
    delete this.defaultHeaders[key];
  }

  /** Validate the target before sending any credentials (including URL tokens). */
  private assertSameOriginIfAuthenticated(url: string, authenticated: boolean): void {
    if (authenticated && !sameHttpOrigin(url, this.baseUrl)) {
      throw new SecurityError(
        "Cross-origin authenticated request blocked. Target origin is not the configured origin.",
        httpOrigin(url) ?? undefined
      );
    }
  }

  private buildUrl(endpoint: string, params?: Record<string, string | number | boolean | undefined>): string {
    const isAbsolute = endpoint.startsWith("http://") || endpoint.startsWith("https://");
    const fullPath = isAbsolute ? endpoint : `${this.baseUrl}/${endpoint.replace(/^\/+/, "")}`;

    if (!params) {
      return fullPath;
    }

    const url = new URL(fullPath);
    for (const [key, val] of Object.entries(params)) {
      if (val !== undefined && val !== null) {
        url.searchParams.append(key, String(val));
      }
    }
    return url.toString();
  }

  public async request<T = unknown>(endpoint: string, options: RequestOptions = {}): Promise<T> {
    const {
      timeoutMs = this.defaultTimeoutMs,
      retries,
      retryPolicy = "safe",
      retrySafe = false,
      params,
      headers: customHeaders,
      ...fetchOptions
    } = options;

    const method = (fetchOptions.method || "GET").toUpperCase();
    const isSafeMethod = SAFE_HTTP_METHODS.has(method);

    let effectiveRetries: number;
    if (retryPolicy === "none") {
      effectiveRetries = 0;
    } else if (retryPolicy === "explicit" || retrySafe) {
      effectiveRetries = retries !== undefined ? retries : this.defaultRetries;
    } else {
      // Default: "safe" policy -> only safe HTTP methods (GET, HEAD, OPTIONS) retry by default
      effectiveRetries = isSafeMethod ? (retries !== undefined ? retries : this.defaultRetries) : 0;
    }

    const url = this.buildUrl(endpoint, params);
    const headers: Record<string, string> = { ...this.defaultHeaders };
    // HeadersInit may be an object, Headers instance or tuple array. Normalize
    // before checking credentials, otherwise the guard can miss header names.
    if (customHeaders) {
      new Headers(customHeaders).forEach((value, key) => {
        for (const existing of Object.keys(headers)) {
          if (existing.toLowerCase() === key) delete headers[existing];
        }
        headers[key] = value;
      });
    }

    const authenticated = carriesCredentialHeaders(headers) || hasCredentialQuery(url);
    this.assertSameOriginIfAuthenticated(url, authenticated);

    let attempt = 0;
    let lastError: Error | null = null;

    while (attempt <= effectiveRetries) {
      attempt++;
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout>;
      const timeoutError = new NetworkError(`Request timed out after ${timeoutMs}ms`, {
        endpoint: url, isTimeout: true
      });
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(timeoutError);
          controller.abort();
        }, timeoutMs);
      });
      // Race every asynchronous read against the SAME per-attempt deadline,
      // even when a transport does not honor AbortSignal during body reads.
      const withinDeadline = <R>(operation: Promise<R>): Promise<R> =>
        Promise.race([operation, deadline]);

      try {
        logger.debug(`[HTTP] ${method} ${url}`, { headers });

        // React Native global fetch historically ignores redirect mode. Expo's
        // native fetch enforces manual redirects on both Android and iOS.
        const response = await withinDeadline((authenticated ? expoFetch : fetch)(url, {
          ...fetchOptions,
          headers,
          signal: controller.signal,
          ...(authenticated ? { redirect: "manual" as const, credentials: "omit" as const } : {})
        }));

        if (authenticated && (
          response.type === "opaqueredirect" || response.redirected ||
          (response.status >= 300 && response.status < 400 && response.status !== 304)
        )) {
          throw new SecurityError("Authenticated HTTP redirect blocked.");
        }

        if (!response.ok) {
          const status = response.status;
          let rawText = "";
          let errorBody: unknown;
          try {
            rawText = await withinDeadline(response.text());
            try {
              errorBody = JSON.parse(rawText);
            } catch {
              errorBody = rawText;
            }
          } catch (error) {
            if (error === timeoutError || controller.signal.aborted) throw timeoutError;
            errorBody = "Failed to read response body";
          }

          logger.warn(`[HTTP ERROR ${status}] ${url}`, sanitizeData(errorBody));

          if (status === 401 || status === 403) {
            throw new AuthenticationError(`Authentication failed (${status})`);
          }

          if (status === 503 || status === 502 || status === 504) {
            if (attempt <= effectiveRetries) {
              clearTimeout(timer!);
              const delay = Math.min(1000 * Math.pow(2, attempt - 1), 5000);
              await new Promise((r) => setTimeout(r, delay));
              continue;
            }
            throw new ServerUnavailableError(`Server unavailable (${status})`, url);
          }

          let detailMessage = `HTTP request failed with status ${status}`;
          if (typeof errorBody === "string" && errorBody.trim().length > 0) {
            detailMessage = `${detailMessage}: ${errorBody.trim()}`;
          } else if (
            typeof errorBody === "object" &&
            errorBody !== null &&
            "message" in errorBody &&
            typeof (errorBody as { message: unknown }).message === "string"
          ) {
            detailMessage = `${detailMessage}: ${(errorBody as { message: string }).message}`;
          }

          throw new NetworkError(detailMessage, {
            statusCode: status,
            endpoint: url
          });
        }

        // Return empty for 204 No Content
        if (response.status === 204) {
          return {} as T;
        }

        const data = (await withinDeadline(response.json())) as T;
        return data;
      } catch (err: unknown) {
        clearTimeout(timer!);

        if (err instanceof FinoraError) {
          throw err;
        }

        const isAbort = controller.signal.aborted || (err as Error)?.name === "AbortError";
        if (isAbort) {
          throw new NetworkError(`Request timed out after ${timeoutMs}ms`, {
            endpoint: url,
            isTimeout: true
          });
        }

        lastError = err as Error;

        if (attempt <= effectiveRetries) {
          const delay = Math.min(500 * Math.pow(2, attempt - 1), 3000);
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }
      } finally {
        clearTimeout(timer!);
      }
    }

    throw new ServerUnavailableError(
      lastError?.message || "Failed to connect to server after retries",
      url
    );
  }

  public get<T = unknown>(endpoint: string, options?: RequestOptions): Promise<T> {
    return this.request<T>(endpoint, { ...options, method: "GET" });
  }

  public post<T = unknown>(endpoint: string, body?: unknown, options?: RequestOptions): Promise<T> {
    return this.request<T>(endpoint, {
      ...options,
      method: "POST",
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
  }

  public put<T = unknown>(endpoint: string, body?: unknown, options?: RequestOptions): Promise<T> {
    return this.request<T>(endpoint, {
      ...options,
      method: "PUT",
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
  }

  public delete<T = unknown>(endpoint: string, options?: RequestOptions): Promise<T> {
    return this.request<T>(endpoint, { ...options, method: "DELETE" });
  }
}

export function createHttpClient(config?: HttpClientConfig): HttpClient {
  return new HttpClient(config);
}

export const httpClient = createHttpClient();
