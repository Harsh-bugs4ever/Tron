import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpError, RateLimitedError, request, trimTrailingSlashes } from "../src/tools/http.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("trimTrailingSlashes", () => {
  it("removes all trailing slashes and preserves other characters", () => {
    expect(trimTrailingSlashes("https://example.test/api/")).toBe("https://example.test/api");
    expect(trimTrailingSlashes("https://example.test/api///")).toBe("https://example.test/api");
    expect(trimTrailingSlashes("https://example.test")).toBe("https://example.test");
    expect(trimTrailingSlashes("///")).toBe("");
    expect(trimTrailingSlashes("")).toBe("");
    expect(trimTrailingSlashes("https://example.test/a/b/c")).toBe("https://example.test/a/b/c");
  });
});

describe("http request", () => {
  it("performs a request with the given method, headers and body", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const response = await request("https://example.test/api", {
      method: "POST",
      headers: { Authorization: "Bearer secret-token", "Content-Type": "application/json" },
      body: "{\"a\":1}",
      timeoutMs: 1000,
    });
    expect(response.ok).toBe(true);
    expect(await response.json()).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const firstCall = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(firstCall[0]).toBe("https://example.test/api");
    expect(firstCall[1].method).toBe("POST");
    expect(firstCall[1].body).toBe("{\"a\":1}");
    expect((firstCall[1].headers as Record<string, string>).Authorization).toBe("Bearer secret-token");
    expect(firstCall[1].signal).toBeInstanceOf(AbortSignal);
  });

  it("retries a 429 once after 60s", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("limited", { status: 429, statusText: "Too Many Requests" }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const sleep = vi.fn(async () => undefined);
    const response = await request("https://example.test/api", {
      headers: { Authorization: "Bearer secret-token" },
      sleep,
      fetch: fetchMock as unknown as typeof fetch,
    });
    expect(response.ok).toBe(true);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(60_000);
  });

  it("retries 5xx with 60s, 120s, 240s then throws HttpError without leaking headers", async () => {
    const fetchMock = vi.fn(async () => new Response("oops", { status: 503, statusText: "Service Unavailable" }));
    const sleep = vi.fn(async () => undefined);
    await expect(
      request("https://example.test/api", {
        headers: { Authorization: "Bearer super-secret-token" },
        sleep,
        fetch: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toThrow(HttpError);
    expect(sleep.mock.calls).toEqual([[60_000], [120_000], [240_000]]);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    try {
      await request("https://example.test/api", {
        headers: { Authorization: "Bearer super-secret-token" },
        sleep,
        fetch: fetchMock as unknown as typeof fetch,
      });
    } catch (error) {
      const text = (error as Error).message;
      expect(text).not.toContain("super-secret-token");
      expect(text).not.toContain("Authorization");
      expect(text).not.toContain("Bearer");
      expect(text).toContain("503");
    }
  });

  it("throws RateLimitedError after exhausting 429 retries", async () => {
    const fetchMock = vi.fn(async () => new Response("limited", { status: 429, statusText: "Too Many Requests" }));
    const sleep = vi.fn(async () => undefined);
    await expect(
      request("https://example.test/api", {
        headers: { Authorization: "Bearer super-secret-token" },
        sleep,
        fetch: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(RateLimitedError);
    expect(sleep.mock.calls).toEqual([[60_000], [120_000], [240_000]]);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("does not retry non-retryable status codes", async () => {
    const fetchMock = vi.fn(async () => new Response("bad", { status: 400, statusText: "Bad Request" }));
    const sleep = vi.fn(async () => undefined);
    await expect(
      request("https://example.test/api", {
        headers: { Authorization: "Bearer super-secret-token" },
        sleep,
        fetch: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/HTTP 400 Bad Request/);
    expect(sleep).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("wraps timeout and fetch failures without leaking token text", async () => {
    const aborting = vi.fn(async () => {
      const error = new Error("aborted");
      error.name = "AbortError";
      throw error;
    });
    await expect(
      request("https://example.test/api", {
        timeoutMs: 5,
        fetch: aborting as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/timed out after 5ms/);

    const failing = vi.fn(async () => {
      throw new Error("Authorization: Bearer super-secret-token failed");
    });
    try {
      await request("https://example.test/api", {
        fetch: failing as unknown as typeof fetch,
      });
    } catch (error) {
      const message = (error as Error).message;
      expect(message).not.toContain("super-secret-token");
      expect(message).toContain("Request failed");
    }
  });
});
