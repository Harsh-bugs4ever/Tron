import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  gate,
  type GatekeeperContext,
  type GatekeeperGitHub,
  type GatekeeperSonar,
} from "../../src/agents/gatekeeper.js";
import { Store } from "../../src/state/store.js";
import type { Finding, Job, Target } from "../../src/types.js";

let tmp: string | undefined;

afterEach(() => {
  if (tmp !== undefined) {
    rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  }
});

const baseTarget: Target = {
  id: "ufo",
  repo: "Harsh-bugs4ever/ufo",
  defaultBranch: "main",
  sonarProjectKey: "Harsh-bugs4ever_ufo",
  autoMerge: true,
};

function makeJob(id = "a1b2c3d4e5f6", state: Job["state"] = "FIXING"): Job {
  const finding: Finding = {
    source: "sonar",
    rule: "typescript:S5332",
    path: "src/app.ts",
    line: 12,
    hash: "hash-1",
    message: "Use HTTPS",
    severity: "HIGH",
    tags: [],
  };
  return {
    id,
    targetId: "ufo",
    finding,
    state,
    attempts: 1,
    history: [],
  };
}

interface GithubFake {
  createPr: ReturnType<typeof vi.fn>;
  getPr: ReturnType<typeof vi.fn>;
  checkRuns: ReturnType<typeof vi.fn>;
  mergePr: ReturnType<typeof vi.fn>;
  addLabels: ReturnType<typeof vi.fn>;
}

function makeGithub(overrides: Partial<GithubFake> = {}): GithubFake {
  return {
    createPr: vi.fn(async () => ({ number: 11, state: "open", url: "https://example.test/pr/11" })),
    getPr: vi.fn(async () => ({ state: "open", merged: false, headSha: "sha-1", mergeable: null })),
    checkRuns: vi.fn(async () => "green"),
    mergePr: vi.fn(async () => ({ merged: true })),
    addLabels: vi.fn(async () => undefined),
    ...overrides,
  };
}

function makeContext(
  job: Job,
  overrides: Partial<GatekeeperContext> & {
    target?: Target;
    github?: GithubFake;
    waitForGate?: ReturnType<typeof vi.fn>;
    log?: ReturnType<typeof vi.fn>;
  } = {},
): { ctx: GatekeeperContext; store: Store; github: GithubFake; waitForGate: ReturnType<typeof vi.fn>; log: ReturnType<typeof vi.fn> } {
  const root = join(tmp!, `store-${Math.random().toString(36).slice(2)}`);
  const log = overrides.log ?? vi.fn();
  const store = new Store({ root, log: vi.fn() });
  store.upsertJobs([job]);
  const github = overrides.github ?? makeGithub();
  const waitForGate = overrides.waitForGate ?? vi.fn(async () => ({ status: "OK", failing: [] }));
  const { target: targetOverride, github: _github, waitForGate: _wait, log: _log, ...rest } = overrides;
  void _github;
  void _wait;
  void _log;
  const ctx: GatekeeperContext = {
    target: targetOverride ?? baseTarget,
    store,
    github: github as unknown as GatekeeperGitHub,
    sonar: { waitForGate } as unknown as GatekeeperSonar,
    log,
    pushedAtIso: "2026-12-21T22:00:00.000Z",
    ...rest,
  };
  return { ctx, store, github, waitForGate, log };
}

describe("gatekeeper", () => {
  it("creates a PR, waits for gate and checks, merges when autoMerge and transitions MERGED", async () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-gatekeeper-"));
    const job = makeJob();
    const github = makeGithub();
    (github.checkRuns as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce("pending")
      .mockResolvedValueOnce("green");
    const waitForGate = vi.fn(async () => ({ status: "OK", failing: [] }));
    const { ctx, store, log } = makeContext(job, { github, waitForGate });
    ctx.log = { log };
    let now = 0;
    ctx.now = () => now;
    ctx.sleep = async (ms: number) => {
      now += ms;
    };
    ctx.summary = "Tirion fixed the HTTPS URL";

    const result = await gate(job, ctx);

    expect(result).toMatchObject({
      passed: true,
      status: "OK",
      ci: "green",
      reasons: [],
      prNumber: 11,
      headSha: "sha-1",
    });
    expect(github.createPr).toHaveBeenCalledTimes(1);
    const [repo, prInput] = github.createPr.mock.calls[0] as [
      string,
      { head: string; base: string; title: string; body: string },
    ];
    expect(repo).toBe(baseTarget.repo);
    expect(prInput.head).toBe(`tron/fix-${job.id}`);
    expect(prInput.base).toBe("main");
    expect(prInput.title).toBe("fix(security): typescript:S5332 in src/app.ts");
    expect(prInput.body).toContain("typescript:S5332");
    expect(prInput.body).toContain("src/app.ts:12");
    expect(prInput.body).toContain("Tirion fixed the HTTPS URL");
    expect(prInput.body).toContain(`tron-job:${job.id}`);
    expect(waitForGate).toHaveBeenCalledWith("Harsh-bugs4ever_ufo", 11, {
      sinceIso: "2026-12-21T22:00:00.000Z",
    });
    expect(github.checkRuns).toHaveBeenCalledTimes(2);
    expect(github.checkRuns).toHaveBeenCalledWith(baseTarget.repo, "sha-1");
    expect(github.mergePr).toHaveBeenCalledWith(baseTarget.repo, 11, "sha-1", {
      status: "OK",
      failing: [],
    });
    expect(github.addLabels).not.toHaveBeenCalled();
    const saved = store.load().jobs.find((candidate) => candidate.id === job.id);
    expect(saved?.state).toBe("MERGED");
    expect(saved?.prNumber).toBe(11);
    const events = log.mock.calls.map((call) => call[2]);
    expect(events).toContain("gate.waiting");
    expect(events).toContain("gate.result");
    expect(events).toContain("pr.merged");
  });

  it("keeps going without transitioning when the stored job is already GATING", async () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-gatekeeper-"));
    const storedJob = makeJob("gate-gating-1", "GATING");
    const { ctx, store, github } = makeContext(storedJob);
    const transitionSpy = vi.spyOn(store, "transition");

    const result = await gate({ ...storedJob, state: "FIXING" }, ctx);

    expect(result.passed).toBe(true);
    expect(transitionSpy.mock.calls.some((call) => call[1] === "GATING")).toBe(false);
    expect(transitionSpy.mock.calls.some((call) => call[1] === "MERGED")).toBe(true);
    expect(github.mergePr).toHaveBeenCalledTimes(1);
    expect(store.load().jobs.find((candidate) => candidate.id === storedJob.id)?.state).toBe(
      "MERGED",
    );
  });

  it("labels tron-ready and transitions READY when autoMerge is false and no CI checks exist", async () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-gatekeeper-"));
    const job = makeJob();
    const github = makeGithub({ checkRuns: vi.fn(async () => "none") });
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/ce/activity")) {
        return new Response(
          JSON.stringify({
            tasks: [
              {
                status: "SUCCESS",
                analysisId: "analysis-1",
                executedAt: "2026-12-21T22:10:00.000Z",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ projectStatus: { status: "OK" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    const sonarConfig = {
      token: "sonar-test",
      fetch: fetchMock as unknown as typeof fetch,
      sleep: vi.fn(async () => undefined),
    };
    const { ctx, store } = makeContext(job, {
      github,
      target: { ...baseTarget, autoMerge: false },
      sonar: sonarConfig as unknown as GatekeeperSonar,
    });

    const result = await gate(job, ctx);

    expect(result.passed).toBe(true);
    expect(result.ci).toBe("none");
    expect(github.mergePr).not.toHaveBeenCalled();
    expect(github.addLabels).toHaveBeenCalledWith(baseTarget.repo, 11, ["tron-ready"]);
    expect(store.load().jobs.find((candidate) => candidate.id === job.id)?.state).toBe("READY");
  });

  it("never merges for ERROR, WARN, NONE, TIMEOUT or red checks", async () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-gatekeeper-"));
    const cases: Array<{
      name: string;
      status: "ERROR" | "WARN" | "NONE" | "TIMEOUT" | "OK";
      failing?: string[];
      reason?: string;
      checks: "green" | "red";
      minimalFinding?: boolean;
    }> = [
      { name: "ERROR", status: "ERROR", failing: ["new_coverage actual 70, needs 80"], checks: "green" },
      { name: "WARN", status: "WARN", reason: "coverage warning", checks: "green", minimalFinding: true },
      { name: "NONE", status: "NONE", checks: "green" },
      { name: "TIMEOUT", status: "TIMEOUT", checks: "green" },
      { name: "red checks", status: "OK", checks: "red" },
    ];

    for (const testCase of cases) {
      const job = makeJob();
      if (testCase.minimalFinding === true) {
        job.finding = { ...job.finding, line: undefined, message: "" };
        job.lastError = "prior error";
      }
      const github = makeGithub({ checkRuns: vi.fn(async () => testCase.checks) });
      const waitForGate = vi.fn(async () => ({
        status: testCase.status,
        failing: testCase.failing ?? [],
        ...(testCase.reason !== undefined ? { reason: testCase.reason } : {}),
      }));
      const { ctx, store } = makeContext(job, { github, waitForGate });

      const result = await gate(job, ctx);

      expect(result.passed, testCase.name).toBe(false);
      expect(github.mergePr, testCase.name).not.toHaveBeenCalled();
      expect(github.addLabels, testCase.name).not.toHaveBeenCalled();
      expect(store.load().jobs.find((candidate) => candidate.id === job.id)?.state, testCase.name).toBe(
        "GATING",
      );
      expect(result.reasons.length, testCase.name).toBeGreaterThan(0);
      if (testCase.failing !== undefined) {
        expect(result.reasons, testCase.name).toContain(testCase.failing[0]);
      }
      if (testCase.checks === "red") {
        expect(result.reasons.join(" "), testCase.name).toContain("checks red");
      }
    }
  });

  it("fails without merging when CI checks stay pending past the deadline", async () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-gatekeeper-"));
    const job = makeJob();
    const github = makeGithub({ checkRuns: vi.fn(async () => "pending") });
    const { ctx, store, waitForGate } = makeContext(job, { github, timeoutMs: 15_000 });
    ctx.log = undefined;
    let now = 0;
    const sleeps: number[] = [];
    ctx.now = () => now;
    ctx.sleep = async (ms: number) => {
      sleeps.push(ms);
      now += ms;
    };

    const result = await gate(job, ctx);

    expect(result.passed).toBe(false);
    expect(result.ci).toBe("pending");
    expect(result.reasons.join(" ")).toContain("checks pending");
    expect(waitForGate).toHaveBeenCalledWith("Harsh-bugs4ever_ufo", 11, {
      sinceIso: "2026-12-21T22:00:00.000Z",
      timeoutMs: 15_000,
    });
    expect(sleeps).toEqual([10_000, 5_000]);
    expect(github.mergePr).not.toHaveBeenCalled();
    expect(store.load().jobs.find((candidate) => candidate.id === job.id)?.state).toBe("GATING");
  });

  it("fails immediately without merging when the deadline is already past and checks are pending", async () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-gatekeeper-"));
    const job = makeJob();
    const github = makeGithub({ checkRuns: vi.fn(async () => "pending") });
    const { ctx, store } = makeContext(job, { github, timeoutMs: 0 });
    ctx.now = () => 0;

    const result = await gate(job, ctx);

    expect(result.passed).toBe(false);
    expect(result.reasons.join(" ")).toContain("checks pending");
    expect(github.checkRuns).toHaveBeenCalledTimes(1);
    expect(github.mergePr).not.toHaveBeenCalled();
    expect(store.load().jobs.find((candidate) => candidate.id === job.id)?.state).toBe("GATING");
  });
});
