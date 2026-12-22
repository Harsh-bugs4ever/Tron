import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  gateStatus,
  latestAnalysis,
  listSecurityIssues,
  waitForGate,
  type SonarConfig,
} from "../src/tools/sonar.js";

function loadFixture<T>(name: string): T {
  const path = fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function configWithFetch(
  handler: (url: URL, init: RequestInit) => Response | Promise<Response>,
): SonarConfig {
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
    handler(new URL(String(input)), init ?? {}),
  );
  return {
    token: "sonar-test-token",
    fetch: fetchMock as unknown as typeof fetch,
    sleep: vi.fn(async () => undefined),
  };
}

describe("sonar listSecurityIssues", () => {
  it("pages through issues and maps them to Finding", async () => {
    const page1 = loadFixture("sonar-issues-page1.json");
    const page2 = loadFixture("sonar-issues-page2.json");
    const seenUrls: URL[] = [];
    let page2Calls = 0;
    const calls: Array<{ url: URL; init: RequestInit }> = [];
    const config = configWithFetch((url, init) => {
      seenUrls.push(url);
      calls.push({ url, init });
      const page = url.searchParams.get("p");
      if (page === "1") {
        return jsonResponse(page1);
      }
      page2Calls += 1;
      return jsonResponse(page2);
    });

    const findings = await listSecurityIssues(config, "Harsh-bugs4ever_juice-shop", {
      pullRequest: 17,
    });

    expect(findings).toHaveLength(2);
    expect(findings[0]).toEqual({
      source: "sonar",
      rule: "typescript:S5332",
      path: "routes/login.ts",
      line: 42,
      hash: "abc123",
      message: "Use HTTPS instead of HTTP",
      severity: "HIGH",
      tags: ["cwe", "security"],
      sonarKey: "AYx1",
    });
    expect(findings[1]).toEqual({
      source: "sonar",
      rule: "githubactions:S6505",
      path: ".github/workflows/ci:deploy.yml",
      line: 7,
      hash: "def456",
      message: "Pin actions to a full commit SHA",
      severity: "MEDIUM",
      tags: [],
      sonarKey: "AYx2",
    });
    expect(page2Calls).toBe(1);

    const firstUrl = seenUrls[0];
    expect(firstUrl?.pathname).toBe("/api/issues/search");
    expect(firstUrl?.searchParams.get("componentKeys")).toBe("Harsh-bugs4ever_juice-shop");
    expect(firstUrl?.searchParams.get("impactSoftwareQualities")).toBe("SECURITY");
    expect(firstUrl?.searchParams.get("issueStatuses")).toBe("OPEN,CONFIRMED");
    expect(firstUrl?.searchParams.get("ps")).toBe("500");
    expect(firstUrl?.searchParams.get("pullRequest")).toBe("17");
    expect(seenUrls[1]?.searchParams.get("p")).toBe("2");

    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sonar-test-token");
  });

  it("supports branch scope and stops when a page is empty", async () => {
    const page1 = loadFixture("sonar-issues-page1.json");
    const seen: URL[] = [];
    const config = configWithFetch((url) => {
      seen.push(url);
      if (url.searchParams.get("p") === "1") {
        return jsonResponse(page1);
      }
      return jsonResponse({ total: 2, paging: { pageIndex: 2, pageSize: 500, total: 2 }, issues: [] });
    });
    const findings = await listSecurityIssues(config, "proj", { branch: "main" });
    expect(findings).toHaveLength(1);
    expect(seen[0]?.searchParams.get("branch")).toBe("main");
    expect(seen[0]?.searchParams.has("pullRequest")).toBe(false);
  });
});

describe("sonar latestAnalysis and gateStatus", () => {
  it("returns the latest analysis or null", async () => {
    const pending = loadFixture("sonar-ce-pending.json");
    const empty = loadFixture("sonar-ce-empty.json");
    let response = pending;
    const seen: URL[] = [];
    const config = configWithFetch((url) => {
      seen.push(url);
      return jsonResponse(response);
    });

    const analysis = await latestAnalysis(config, "proj", { pullRequest: 17 });
    expect(analysis).toEqual({
      status: "PENDING",
      analysisId: "analysis-1",
      executedAt: "2026-12-21T22:00:00.000Z",
    });
    expect(seen[0]?.pathname).toBe("/api/ce/activity");
    expect(seen[0]?.searchParams.get("component")).toBe("proj");
    expect(seen[0]?.searchParams.get("ps")).toBe("1");
    expect(seen[0]?.searchParams.get("pullRequest")).toBe("17");

    response = empty;
    expect(await latestAnalysis(config, "proj")).toBeNull();
  });

  it("maps failing gate conditions and supports branch scope", async () => {
    const errorGate = loadFixture("sonar-gate-error.json");
    const okGate = loadFixture("sonar-gate-ok.json");
    const seen: URL[] = [];
    let response: unknown = errorGate;
    const config = configWithFetch((url) => {
      seen.push(url);
      return jsonResponse(response);
    });

    const result = await gateStatus(config, "proj", { pullRequest: 17 });
    expect(result).toEqual({
      status: "ERROR",
      failing: ["new_coverage actual 77.1, needs 80"],
    });
    expect(seen[0]?.pathname).toBe("/api/qualitygates/project_status");
    expect(seen[0]?.searchParams.get("projectKey")).toBe("proj");
    expect(seen[0]?.searchParams.get("pullRequest")).toBe("17");

    response = okGate;
    const ok = await gateStatus(config, "proj", { branch: "main" });
    expect(ok).toEqual({ status: "OK", failing: [] });
    expect(seen[1]?.searchParams.get("branch")).toBe("main");

    response = { projectStatus: { status: "UNKNOWN" } };
    expect(await gateStatus(config, "proj", { branch: "develop" })).toEqual({
      status: "NONE",
      failing: [],
    });
    response = {};
    expect(await gateStatus(config, "proj")).toEqual({ status: "NONE", failing: [] });
  });
});

describe("sonar waitForGate", () => {
  it("polls pending analyses with backoff then returns the gate", async () => {
    const pending = loadFixture("sonar-ce-pending.json");
    const success = loadFixture("sonar-ce-success.json");
    const gate = loadFixture("sonar-gate-ok.json");
    let analysisCalls = 0;
    const config = configWithFetch((url) => {
      if (url.pathname.endsWith("/ce/activity")) {
        analysisCalls += 1;
        return jsonResponse(analysisCalls === 1 ? pending : success);
      }
      return jsonResponse(gate);
    });
    let now = 0;
    const sleeps: number[] = [];
    const result = await waitForGate(config, "proj", 17, {
      timeoutMs: 120_000,
      sinceIso: "2026-12-21T22:05:00.000Z",
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });
    expect(result).toEqual({ status: "OK", failing: [] });
    expect(sleeps).toEqual([10_000]);
  });

  it("ignores a SUCCESS task older than sinceIso", async () => {
    const success = loadFixture("sonar-ce-success.json");
    const gate = loadFixture("sonar-gate-ok.json");
    let analysisCalls = 0;
    const config = configWithFetch((url) => {
      if (url.pathname.endsWith("/ce/activity")) {
        analysisCalls += 1;
        return jsonResponse(
          analysisCalls === 1
            ? { tasks: [{ status: "SUCCESS", analysisId: "old", executedAt: "2026-12-21T22:00:00.000Z" }] }
            : success,
        );
      }
      return jsonResponse(gate);
    });
    let now = 0;
    const sleeps: number[] = [];
    const result = await waitForGate(config, "proj", 17, {
      sinceIso: "2026-12-21T22:05:00.000Z",
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });
    expect(result).toEqual({ status: "OK", failing: [] });
    expect(sleeps).toEqual([10_000]);
  });

  it("returns ERROR with reason for a FAILED analysis", async () => {
    const failed = loadFixture("sonar-ce-failed.json");
    const sleep = vi.fn(async () => undefined);
    const config = configWithFetch(() => jsonResponse(failed));
    const result = await waitForGate(config, "proj", 17, { sleep });
    expect(result.status).toBe("ERROR");
    expect(result.reason).toContain("FAILED");
    expect(result.reason).toContain("analysis-3");
    expect(sleep).not.toHaveBeenCalled();
  });

  it("keeps polling past an older FAILED task with a +0200 offset", async () => {
    const success = loadFixture("sonar-ce-success.json");
    const gate = loadFixture("sonar-gate-ok.json");
    let analysisCalls = 0;
    const config = configWithFetch((url) => {
      if (url.pathname.endsWith("/ce/activity")) {
        analysisCalls += 1;
        return jsonResponse(
          analysisCalls === 1
            ? {
                tasks: [
                  {
                    status: "FAILED",
                    analysisId: "old-failed",
                    executedAt: "2026-12-21T23:00:00+0200",
                  },
                ],
              }
            : success,
        );
      }
      return jsonResponse(gate);
    });
    let now = 0;
    const sleeps: number[] = [];
    const result = await waitForGate(config, "proj", 17, {
      sinceIso: "2026-12-21T22:05:00.000Z",
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });
    expect(result).toEqual({ status: "OK", failing: [] });
    expect(sleeps).toEqual([10_000]);
  });

  it("keeps polling past an older CANCELED task and fails on a newer one", async () => {
    let analysisCalls = 0;
    const config = configWithFetch((url) => {
      if (url.pathname.endsWith("/ce/activity")) {
        analysisCalls += 1;
        return jsonResponse(
          analysisCalls === 1
            ? {
                tasks: [
                  {
                    status: "CANCELED",
                    analysisId: "old-canceled",
                    executedAt: "2026-12-21T23:00:00+0200",
                  },
                ],
              }
            : {
                tasks: [
                  {
                    status: "CANCELED",
                    analysisId: "new-canceled",
                    executedAt: "2026-12-21T22:10:00.000Z",
                  },
                ],
              },
        );
      }
      throw new Error("gateStatus should not be called for a canceled analysis");
    });
    let now = 0;
    const sleeps: number[] = [];
    const result = await waitForGate(config, "proj", 17, {
      sinceIso: "2026-12-21T22:05:00.000Z",
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });
    expect(result.status).toBe("ERROR");
    expect(result.reason).toContain("CANCELED");
    expect(result.reason).toContain("new-canceled");
    expect(sleeps).toEqual([10_000]);
  });

  it("keeps polling while the gate is NONE after a newer SUCCESS analysis", async () => {
    const success = loadFixture("sonar-ce-success.json");
    const okGate = loadFixture("sonar-gate-ok.json");
    let gateCalls = 0;
    const config = configWithFetch((url) => {
      if (url.pathname.endsWith("/ce/activity")) {
        return jsonResponse(success);
      }
      gateCalls += 1;
      return jsonResponse(gateCalls === 1 ? { projectStatus: { status: "NONE" } } : okGate);
    });
    let now = 0;
    const sleeps: number[] = [];
    const result = await waitForGate(config, "proj", 17, {
      sinceIso: "2026-12-21T22:05:00.000Z",
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });
    expect(result).toEqual({ status: "OK", failing: [] });
    expect(gateCalls).toBe(2);
    expect(sleeps).toEqual([10_000]);
  });

  it("returns TIMEOUT when the gate stays NONE until the deadline", async () => {
    const success = loadFixture("sonar-ce-success.json");
    const config = configWithFetch((url) =>
      jsonResponse(url.pathname.endsWith("/ce/activity") ? success : { projectStatus: { status: "NONE" } }),
    );
    let now = 0;
    const sleeps: number[] = [];
    const result = await waitForGate(config, "proj", 17, {
      timeoutMs: 15_000,
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });
    expect(result).toEqual({ status: "TIMEOUT" });
    expect(sleeps).toEqual([10_000, 5_000]);
  });

  it("returns TIMEOUT after the deadline and uses increasing backoff", async () => {
    const pending = loadFixture("sonar-ce-pending.json");
    const config = configWithFetch(() => jsonResponse(pending));
    let now = 0;
    const sleeps: number[] = [];
    const result = await waitForGate(config, "proj", 17, {
      timeoutMs: 125_000,
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });
    expect(result).toEqual({ status: "TIMEOUT" });
    expect(sleeps).toEqual([10_000, 20_000, 40_000, 55_000]);
  });

  it("times out when no analysis task exists", async () => {
    const empty = loadFixture("sonar-ce-empty.json");
    const config = configWithFetch(() => jsonResponse(empty));
    let now = 0;
    const sleeps: number[] = [];
    const result = await waitForGate(config, "proj", 17, {
      timeoutMs: 10_000,
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });
    expect(result).toEqual({ status: "TIMEOUT" });
    expect(sleeps).toEqual([10_000]);
  });

  it("keeps polling when ce/activity returns 404 until the PR is registered", async () => {
    const success = loadFixture("sonar-ce-success.json");
    const gate = loadFixture("sonar-gate-ok.json");
    let analysisCalls = 0;
    const config = configWithFetch((url) => {
      if (url.pathname.endsWith("/ce/activity")) {
        analysisCalls += 1;
        if (analysisCalls === 1) {
          return new Response("not found", { status: 404, statusText: "Not Found" });
        }
        return jsonResponse(success);
      }
      return jsonResponse(gate);
    });
    let now = 0;
    const sleeps: number[] = [];
    const result = await waitForGate(config, "proj", 17, {
      timeoutMs: 60_000,
      sinceIso: "2026-12-21T22:05:00.000Z",
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });
    expect(result).toEqual({ status: "OK", failing: [] });
    expect(analysisCalls).toBe(2);
    expect(sleeps).toEqual([10_000]);
  });

  it("keeps polling when qualitygates/project_status returns 404 until available", async () => {
    const success = loadFixture("sonar-ce-success.json");
    const gate = loadFixture("sonar-gate-ok.json");
    let gateCalls = 0;
    const config = configWithFetch((url) => {
      if (url.pathname.endsWith("/ce/activity")) {
        return jsonResponse(success);
      }
      gateCalls += 1;
      if (gateCalls === 1) {
        return new Response("not found", { status: 404, statusText: "Not Found" });
      }
      return jsonResponse(gate);
    });
    let now = 0;
    const sleeps: number[] = [];
    const result = await waitForGate(config, "proj", 17, {
      timeoutMs: 60_000,
      sinceIso: "2026-12-21T22:05:00.000Z",
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });
    expect(result).toEqual({ status: "OK", failing: [] });
    expect(gateCalls).toBe(2);
    expect(sleeps).toEqual([10_000]);
  });

  it("returns TIMEOUT when both endpoints keep returning 404", async () => {
    const config = configWithFetch(
      () => new Response("not found", { status: 404, statusText: "Not Found" }),
    );
    let now = 0;
    const sleeps: number[] = [];
    const result = await waitForGate(config, "proj", 17, {
      timeoutMs: 15_000,
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });
    expect(result).toEqual({ status: "TIMEOUT" });
    expect(sleeps).toEqual([10_000, 5_000]);
  });

  it("rethrows non-404 HTTP errors", async () => {
    const config = configWithFetch(
      () => new Response("bad request", { status: 400, statusText: "Bad Request" }),
    );
    await expect(
      waitForGate(config, "proj", 17, { sleep: vi.fn(async () => undefined) }),
    ).rejects.toThrow(/HTTP 400/);
  });
});
