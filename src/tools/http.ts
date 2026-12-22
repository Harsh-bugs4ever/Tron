export type SleepFn = (ms: number) => Promise<void>;
export type FetchLike = typeof fetch;

export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  sleep?: SleepFn;
  fetch?: FetchLike;
}

export class HttpError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

export class RateLimitedError extends HttpError {
  constructor(message: string) {
    super(message, 429);
    this.name = "RateLimitedError";
  }
}

export const defaultSleep: SleepFn = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const RETRY_DELAYS_MS = [60_000, 120_000, 240_000] as const;

export function trimTrailingSlashes(value: string): string {
  let result = value;
  while (result.endsWith("/")) {
    result = result.slice(0, -1);
  }
  return result;
}

export async function request(url: string, options: RequestOptions = {}): Promise<Response> {
  const method = options.method ?? "GET";
  const timeoutMs = options.timeoutMs ?? 30_000;
  const sleep = options.sleep ?? defaultSleep;
  const fetchImpl = options.fetch ?? globalThis.fetch;

  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    let response: Response;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        response = await fetchImpl(url, {
          method,
          ...(options.headers !== undefined ? { headers: options.headers } : {}),
          ...(options.body !== undefined ? { body: options.body } : {}),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      const errorName = error instanceof Error ? error.name : "Error";
      if (errorName === "AbortError" || errorName === "TimeoutError") {
        throw new HttpError(`Request timed out after ${timeoutMs}ms: ${method} ${url}`, 0);
      }
      throw new HttpError(`Request failed (${errorName}): ${method} ${url}`, 0);
    }

    if (response.ok) {
      return response;
    }

    const retryable = response.status === 429 || response.status >= 500;
    if (retryable && attempt < RETRY_DELAYS_MS.length) {
      await sleep(RETRY_DELAYS_MS[attempt]!);
      continue;
    }

    if (response.status === 429) {
      throw new RateLimitedError(`Rate limited (HTTP 429): ${method} ${url}`);
    }
    throw new HttpError(
      `HTTP ${response.status} ${response.statusText}: ${method} ${url}`,
      response.status,
    );
  }

  throw new HttpError(`HTTP request failed: ${method} ${url}`, 0);
}
