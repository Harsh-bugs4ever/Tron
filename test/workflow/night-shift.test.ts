import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultPolicy, writePolicy } from "../../src/agents/guardrails.js";
import { triage as realTriage } from "../../src/agents/triage.js";
import type { TronConfig } from "../../src/config.js";
import { Store } from "../../src/state/store.js";
import type { GitHubClient } from "../../src/tools/github.js";
import type { SonarClient } from "../../src/tools/sonar.js";
import type { Finding, Job, RepoProfile, RunState, Target } from "../../src/types.js";
import {
  readNightLogLines,
  runNightShift,
  type NightShiftOptions,
} from "../../src/workflow/night-shift.js";

let tmp: string | undefined;

afterEach(() => {
  if (tmp !== undefined) {
    rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  }
});

const ufoTarget: Target = {
  id: "ufo",
  repo: "Harsh-bugs4ever/ufo",
  defaultBranch: "main",
  sonarProjectKey: "Harsh-bugs4ever_ufo",
  autoMerge: true,
};

const juiceTarget: Target = {
  id: "juice-shop",
  repo: "Harsh-bugs4ever/juice-shop",
  defaultBranch: "master",
  sonarProjectKey: "Harsh-bugs4ever_juice-shop",
  autoMerge: false,
};

function makeConfig(targets: Target[] = [ufoTarget]): TronConfig {
  return {
    sonarToken: "sonar-token-value",
    githubToken: "github-token-value",
    deepseekKey: "deepseek-token-value",
    model: "deepseek:deepseek-chat",
    reportRepo: "Harsh-bugs4ever/Tron",
    targets,
  };
}

function makeProfile(targetId = "ufo"): RepoProfile {
  return {
    targetId,
    language: "typescript",
    packageManager: "pnpm",
    install: { cmd: "pnpm install --frozen-lockfile", ok: true, exitCode: 0, ms: 1 },
    build: { cmd: "pnpm run build", ok: true, exitCode: 0, ms: 1 },
    test: { cmd: "pnpm run test", ok: true, exitCode: 0, ms: 1 },
    baselineFailures: ["lint"],
    surveyedAt: "2026-12-21T22:00:00.000Z",
  };
}

function makeJob(id: string, overrides: Partial<Job> = {}, finding?: Partial<Finding>): Job {
  return {
    id,
    targetId: "ufo",
    finding: {
      source: "sonar",
      rule: "typescript:S5332",
      path: "src/app.ts",
      line: 1,
      message: "Use HTTPS",
      severity: "MEDIUM",
      tags: [],
      ...finding,
    },
    state: "NEW",
    attempts: 0,
    history: [],
    ...overrides,
  };
}

function reportResult(root: string) {
  return {
    date: "2026-12-21",
    path: join(root, "reports", "morning-2026-12-21.md"),
    content: "# report",
    counts: { found: 0, fixed: 0, issuesRaised: 0, needsYou: 0, failed: 0 },
  };
}

interface Clock {
  now: () => number;
  advance: (ms: number) => void;
}

function makeClock(startIso: string): Clock {
  let current = Date.parse(startIso);
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

interface Harness {
  root: string;
  clock: Clock;
  config: TronConfig;
  store: Store;
  storeLog: ReturnType<typeof vi.fn>;
  log: ReturnType<typeof vi.fn>;
  github: GitHubClient;
  sonar: SonarClient;
  ensureWorkspace: ReturnType<typeof vi.fn>;
  resetWorkspace: ReturnType<typeof vi.fn>;
  needsOnboarding: ReturnType<typeof vi.fn>;
  onboarding: ReturnType<typeof vi.fn>;
  scan: ReturnType<typeof vi.fn>;
  triage: ReturnType<typeof vi.fn>;
  runJob: ReturnType<typeof vi.fn>;
  writeReport: ReturnType<typeof vi.fn>;
  postReport: ReturnType<typeof vi.fn>;
  loadProfile: ReturnType<typeof vi.fn>;
  survey: ReturnType<typeof vi.fn>;
  sleep: ReturnType<typeof vi.fn>;
  makeOptions: (overrides?: Partial<NightShiftOptions>) => NightShiftOptions;
}

function setup(options: { config?: TronConfig } = {}): Harness {
  tmp = mkdtempSync(join(tmpdir(), "tron-night-"));
  const root = tmp;
  const clock = makeClock("2026-12-21T22:00:00.000Z");
  const storeLog = vi.fn();
  const store = new Store({ root: join(root, "store"), log: storeLog, now: clock.now });
  const log = vi.fn();
  const github = {} as unknown as GitHubClient;
  const sonar = {} as unknown as SonarClient;
  const ensureWorkspace = vi.fn(async (target: Target) => {
    const ws = join(root, "ws", target.id);
    mkdirSync(ws, { recursive: true });
    return ws;
  });
  const resetWorkspace = vi.fn(async () => undefined);
  const needsOnboarding = vi.fn(async () => false);
  const onboarding = vi.fn(async () => ({ status: "succeeded" }));
  const scan = vi.fn(async () => []);
  const triage = vi.fn(async (job: Job) => job);
  const runJob = vi.fn(async () => ({ status: "succeeded" }));
  const writeReport = vi.fn(async () => reportResult(root));
  const postReport = vi.fn(async () => ({
    number: 1,
    url: "https://example.test/1",
    created: true,
    updated: false,
  }));
  const loadProfile = vi.fn((targetId: string) => makeProfile(targetId));
  const survey = vi.fn(async (target: Target) => makeProfile(target.id));
  const sleep = vi.fn(async (ms: number) => {
    clock.advance(ms);
  });
  const config = options.config ?? makeConfig();
  const base = {
    config,
    store,
    logger: { log },
    github,
    sonar,
    now: clock.now,
    sleep,
    root,
    until: "+6h",
    maxCycles: 1,
    onboarding,
    needsOnboarding,
    scan,
    triage,
    runJob,
    writeReport,
    postReport,
    ensureWorkspace,
    resetWorkspace,
    loadProfile,
    survey,
  } as unknown as NightShiftOptions;
  const makeOptions = (overrides: Partial<NightShiftOptions> = {}): NightShiftOptions => ({
    ...base,
    ...overrides,
  });
  return {
    root,
    clock,
    config,
    store,
    storeLog,
    log,
    github,
    sonar,
    ensureWorkspace,
    resetWorkspace,
    needsOnboarding,
    onboarding,
    scan,
    triage,
    runJob,
    writeReport,
    postReport,
    loadProfile,
    survey,
    sleep,
    makeOptions,
  };
}

describe("night shift", () => {
  it("resumes an unfinished run with the stored until and increments restarts", async () => {
    const h = setup();
    const storedUntil = new Date(h.clock.now() + 3 * 3_600_000).toISOString();
    const initial = h.store.startRun(storedUntil);
    h.store.setCurrent("ufo", "scan");
    h.clock.advance(30 * 60_000);
    const observedRuns: RunState[] = [];
    h.writeReport.mockImplementation(async (state: { run: RunState | null }) => {
      if (state.run !== null) {
        observedRuns.push(state.run);
      }
      return reportResult(h.root);
    });

    const result = await runNightShift(
      h.makeOptions({ until: "+1h", maxCycles: 1 }),
    );

    expect(result.exitCode).toBe(0);
    expect(observedRuns.length).toBeGreaterThanOrEqual(1);
    expect(observedRuns[0]?.runId).toBe(initial.run.runId);
    expect(observedRuns[0]?.restarts).toBe(1);
    expect(observedRuns[0]?.until).toBe(storedUntil);
    expect(observedRuns.every((run) => run.until === storedUntil)).toBe(true);
  });

  it("fresh ends the existing run before starting a new one", async () => {
    const h = setup();
    const oldUntil = new Date(h.clock.now() + 3 * 3_600_000).toISOString();
    const old = h.store.startRun(oldUntil);
    h.store.setCurrent("ufo", "scan");
    h.clock.advance(600_000);
    const observedRuns: RunState[] = [];
    h.writeReport.mockImplementation(async (state: { run: RunState | null }) => {
      if (state.run !== null) {
        observedRuns.push(state.run);
      }
      return reportResult(h.root);
    });

    const result = await runNightShift(
      h.makeOptions({ fresh: true, until: "+2h", maxCycles: 1 }),
    );

    expect(result.exitCode).toBe(0);
    expect(observedRuns[0]?.runId).not.toBe(old.run.runId);
    expect(observedRuns[0]?.restarts).toBe(0);
    expect(observedRuns[0]?.until).toBe(
      new Date(h.clock.now() + 2 * 3_600_000).toISOString(),
    );
    expect(
      h.storeLog.mock.calls.some(
        (call) =>
          call[2] === "run.finished" &&
          (call[3] as { runId?: string }).runId === old.run.runId,
      ),
    ).toBe(true);
  });

  it("continues to the next target when one target throws", async () => {
    const h = setup({ config: makeConfig([ufoTarget, juiceTarget]) });
    h.ensureWorkspace.mockImplementation(async (target: Target) => {
      if (target.id === "ufo") {
        throw new Error("clone failed");
      }
      const ws = join(h.root, "ws", target.id);
      mkdirSync(ws, { recursive: true });
      return ws;
    });
    const scanned: string[] = [];
    h.scan.mockImplementation(async (target: Target) => {
      scanned.push(target.id);
      return [];
    });

    await runNightShift(h.makeOptions({ maxCycles: 1 }));

    expect(scanned).toEqual(["juice-shop"]);
    expect(h.log).toHaveBeenCalledWith(
      "NightShift",
      null,
      "error",
      expect.objectContaining({ targetId: "ufo", message: "clone failed" }),
    );
    expect(h.writeReport).toHaveBeenCalled();
  });

  it("resets each target workspace to its default branch before scanning", async () => {
    const h = setup({ config: makeConfig([ufoTarget, juiceTarget]) });
    const order: string[] = [];
    h.resetWorkspace.mockImplementation(async (_ws: string, branch: string) => {
      order.push(`reset:${branch}`);
    });
    h.scan.mockImplementation(async (target: Target) => {
      order.push(`scan:${target.id}`);
      return [];
    });

    await runNightShift(h.makeOptions({ maxCycles: 1 }));

    expect(order).toEqual([
      "reset:main",
      "scan:ufo",
      "reset:master",
      "scan:juice-shop",
    ]);
    expect(h.resetWorkspace).toHaveBeenNthCalledWith(
      1,
      join(h.root, "ws", "ufo"),
      "main",
      expect.anything(),
    );
    expect(h.resetWorkspace).toHaveBeenNthCalledWith(
      2,
      join(h.root, "ws", "juice-shop"),
      "master",
      expect.anything(),
    );
    expect(h.log).toHaveBeenCalledWith(
      "NightShift",
      null,
      "workspace.reset",
      { targetId: "ufo", branch: "main" },
    );
    expect(h.log).toHaveBeenCalledWith(
      "NightShift",
      null,
      "workspace.reset",
      { targetId: "juice-shop", branch: "master" },
    );
  });

  it("logs an error and moves to the next target when resetting the workspace throws", async () => {
    const h = setup({ config: makeConfig([ufoTarget, juiceTarget]) });
    h.resetWorkspace.mockImplementation(async (_ws: string, branch: string) => {
      if (branch === "main") {
        throw new Error("reset failed");
      }
    });
    const scanned: string[] = [];
    h.scan.mockImplementation(async (target: Target) => {
      scanned.push(target.id);
      return [];
    });

    await runNightShift(h.makeOptions({ maxCycles: 1 }));

    expect(scanned).toEqual(["juice-shop"]);
    expect(h.log).toHaveBeenCalledWith(
      "NightShift",
      null,
      "error",
      expect.objectContaining({ targetId: "ufo", message: "reset failed" }),
    );
    expect(h.log).toHaveBeenCalledWith(
      "NightShift",
      null,
      "workspace.reset",
      { targetId: "juice-shop", branch: "master" },
    );
    expect(h.writeReport).toHaveBeenCalled();
  });

  it("merges target extraNoGoPaths into the policy passed to scan and triage", async () => {
    const target = {
      ...juiceTarget,
      extraNoGoPaths: ["data/static/codefixes/**", "**/auth/**"],
    };
    const h = setup({ config: makeConfig([target]) });
    const agentsText = "# AGENTS.md\n\n## NO-GO zones\n- `custom/**`\n";
    mkdirSync(join(h.root, ".tron", "agents-md"), { recursive: true });
    writeFileSync(join(h.root, ".tron", "agents-md", "juice-shop.md"), agentsText, "utf8");
    h.store.upsertJobs([makeJob("new-job", { targetId: "juice-shop", state: "NEW" })]);
    let scanPolicy: { noGoPaths: string[] } | undefined;
    let triagePolicy: { noGoPaths: string[] } | undefined;
    h.scan.mockImplementation(
      async (
        _target: Target,
        _ws: string,
        opts: { policy: { noGoPaths: string[] } },
      ) => {
        scanPolicy = opts.policy;
        return [];
      },
    );
    h.triage.mockImplementation(
      async (job: Job, ctx: { policy: { noGoPaths: string[] } }) => {
        triagePolicy = ctx.policy;
        return job;
      },
    );

    await runNightShift(h.makeOptions({ maxCycles: 1 }));

    expect(scanPolicy?.noGoPaths).toContain("custom/**");
    expect(scanPolicy?.noGoPaths).toContain("data/static/codefixes/**");
    expect(new Set(scanPolicy?.noGoPaths).size).toBe(scanPolicy?.noGoPaths.length);
    expect(triagePolicy?.noGoPaths).toEqual(scanPolicy?.noGoPaths);
  });

  it("merges target extraNoGoPaths with a loaded tron.policy.json", async () => {
    const target = {
      ...juiceTarget,
      extraNoGoPaths: ["data/static/codefixes/**"],
    };
    const h = setup({ config: makeConfig([target]) });
    const ws = join(h.root, "ws", "juice-shop");
    writePolicy(ws, { ...defaultPolicy(["from-policy/**"]), autoFixPerCycle: 1 });
    let seen: string[] | undefined;
    h.scan.mockImplementation(
      async (
        _target: Target,
        _ws: string,
        opts: { policy: { noGoPaths: string[] } },
      ) => {
        seen = opts.policy.noGoPaths;
        return [];
      },
    );

    await runNightShift(h.makeOptions({ maxCycles: 1 }));

    expect(seen).toContain("from-policy/**");
    expect(seen).toContain("data/static/codefixes/**");
    expect(new Set(seen).size).toBe(seen?.length);
  });

  it("sends findings under target extraNoGoPaths to NEEDS_HUMAN", async () => {
    const target = {
      ...juiceTarget,
      extraNoGoPaths: ["data/static/codefixes/**"],
    };
    const h = setup({ config: makeConfig([target]) });
    h.store.upsertJobs([
      makeJob(
        "codefix",
        { targetId: "juice-shop", state: "NEW" },
        { path: "data/static/codefixes/x.ts", severity: "MEDIUM" },
      ),
    ]);

    await runNightShift(h.makeOptions({ maxCycles: 1, triage: realTriage }));

    const job = h.store.load().jobs.find((candidate) => candidate.id === "codefix");
    expect(job?.state).toBe("NEEDS_HUMAN");
    expect(job?.decision?.action).toBe("NEEDS_HUMAN");
    expect(job?.decision?.reason).toContain("data/static/codefixes/x.ts");
  });

  it("re-surveys a target when node_modules is missing and install is enabled", async () => {
    const h = setup();
    const resveyed = vi.fn(async (target: Target) => ({
      ...makeProfile(target.id),
      baselineFailures: ["resurveyed-baseline"],
    }));
    h.survey.mockImplementation(resveyed);
    h.store.upsertJobs([
      makeJob("auto", {
        state: "TRIAGED",
        decision: { action: "AUTO_FIX", reason: "ok", by: "policy" },
      }),
    ]);
    let baselineSeen: string[] | undefined;
    h.runJob.mockImplementation(
      async (_job: Job, ctx: { baselineFailures?: string[] }) => {
        baselineSeen = ctx.baselineFailures;
        return { status: "succeeded" };
      },
    );

    await runNightShift(h.makeOptions({ maxCycles: 1 }));

    expect(h.survey).toHaveBeenCalledWith(
      ufoTarget,
      join(h.root, "ws", "ufo"),
      expect.objectContaining({ root: h.root, log: h.log }),
    );
    expect(baselineSeen).toEqual(["resurveyed-baseline"]);
    expect(h.log).toHaveBeenCalledWith(
      "Surveyor",
      null,
      "onboard.resurveyed",
      expect.objectContaining({ targetId: "ufo" }),
    );
  });

  it("skips re-survey when node_modules exists or install is disabled", async () => {
    const h = setup();
    h.ensureWorkspace.mockImplementation(async (target: Target) => {
      const ws = join(h.root, "ws", target.id);
      mkdirSync(join(ws, "node_modules"), { recursive: true });
      return ws;
    });
    await runNightShift(h.makeOptions({ maxCycles: 1 }));
    expect(h.survey).not.toHaveBeenCalled();
    expect(
      h.log.mock.calls.some((call) => call[2] === "onboard.resurveyed"),
    ).toBe(false);

    const h2 = setup({ config: makeConfig([{ ...ufoTarget, install: false }]) });
    await runNightShift(h2.makeOptions({ maxCycles: 1 }));
    expect(h2.survey).not.toHaveBeenCalled();
    expect(
      h2.log.mock.calls.some((call) => call[2] === "onboard.resurveyed"),
    ).toBe(false);
  });

  it("triages stored NEW jobs only and uses a fresh issue counter map each cycle", async () => {
    const h = setup();
    h.store.upsertJobs([makeJob("stored-new", { state: "NEW" })]);
    const returned = makeJob("returned-not-stored", { state: "NEW" });
    h.scan.mockImplementation(async () => [returned]);
    const triaged: Array<{ id: string; counter: unknown }> = [];
    h.triage.mockImplementation(
      async (job: Job, ctx: { issueCounter?: unknown }) => {
        triaged.push({ id: job.id, counter: ctx.issueCounter });
        return job;
      },
    );

    await runNightShift(h.makeOptions({ maxCycles: 2, until: "+6h" }));

    expect(triaged.map((item) => item.id)).toEqual(["stored-new", "stored-new"]);
    expect(triaged[0]?.counter).toBeInstanceOf(Map);
    expect(triaged[1]?.counter).toBeInstanceOf(Map);
    expect(triaged[0]?.counter).not.toBe(triaged[1]?.counter);
    expect(h.store.load().run?.cycles).toBe(2);
    expect(h.writeReport).toHaveBeenCalledTimes(3);
  });

  it("runs FIXING/GATING leftovers before new AUTO_FIX jobs and keeps going after a job error", async () => {
    const h = setup();
    const agentsText = "# AGENTS.md\n\n## NO-GO zones\n- `custom/**`\n";
    mkdirSync(join(h.root, ".tron", "agents-md"), { recursive: true });
    writeFileSync(join(h.root, ".tron", "agents-md", "ufo.md"), agentsText, "utf8");
    const autoDecision = { action: "AUTO_FIX" as const, reason: "ok", by: "policy" as const };
    h.store.upsertJobs([
      makeJob("fixing", { state: "FIXING" }),
      makeJob("gating", { state: "GATING" }),
      makeJob("auto1", { state: "TRIAGED", decision: autoDecision }),
      makeJob("auto2", { state: "TRIAGED", decision: autoDecision }),
      makeJob("issue", {
        state: "TRIAGED",
        decision: { action: "RAISE_ISSUE", reason: "human", by: "policy" },
      }),
    ]);
    const runCalls: Array<{
      id: string;
      ctx: Record<string, unknown>;
      current: unknown;
    }> = [];
    h.runJob.mockImplementation(
      async (job: Job, ctx: Record<string, unknown>) => {
        runCalls.push({
          id: job.id,
          ctx,
          current: h.store.load().run?.current,
        });
        if (job.id === "gating") {
          throw new Error("tirion exploded");
        }
        return { status: "succeeded" };
      },
    );

    await runNightShift(h.makeOptions({ maxCycles: 1 }));

    expect(runCalls.map((call) => call.id)).toEqual([
      "fixing",
      "gating",
      "auto1",
      "auto2",
    ]);
    expect(runCalls[0]?.current).toEqual({
      targetId: "ufo",
      phase: "jobs",
      jobId: "fixing",
    });
    const ctx = runCalls[0]!.ctx;
    expect(ctx.agentsMd).toBe(agentsText);
    expect(ctx.testCommand).toEqual({ pm: "pnpm", script: "test" });
    expect(ctx.baselineFailures).toEqual(["lint"]);
    expect(ctx.runsDir).toBe("runs/tirion");
    expect((ctx.policy as { noGoPaths: string[] }).noGoPaths).toContain("custom/**");
    expect(h.log).toHaveBeenCalledWith(
      "NightShift",
      "gating",
      "error",
      expect.objectContaining({ targetId: "ufo", message: "tirion exploded" }),
    );
  });

  it("loads tron.policy.json from the workspace and caps new AUTO_FIX jobs per cycle", async () => {
    const h = setup();
    const ws = join(h.root, "ws", "ufo");
    mkdirSync(ws, { recursive: true });
    writePolicy(ws, { ...defaultPolicy([]), autoFixPerCycle: 2 });
    const decision = { action: "AUTO_FIX" as const, reason: "ok", by: "policy" as const };
    h.store.upsertJobs([
      makeJob("fixing", { state: "FIXING" }),
      makeJob("a1", { state: "TRIAGED", decision }),
      makeJob("a2", { state: "TRIAGED", decision }),
      makeJob("a3", { state: "TRIAGED", decision }),
      makeJob("a4", { state: "TRIAGED", decision }),
    ]);
    const ran: string[] = [];
    h.runJob.mockImplementation(async (job: Job) => {
      ran.push(job.id);
      return { status: "succeeded" };
    });

    await runNightShift(h.makeOptions());

    expect(ran).toEqual(["fixing", "a1", "a2"]);
  });

  it("skips starting jobs when less than 40 minutes remain", async () => {
    const h = setup();
    h.store.upsertJobs([
      makeJob("auto", {
        state: "TRIAGED",
        decision: { action: "AUTO_FIX", reason: "ok", by: "policy" },
      }),
    ]);

    await runNightShift(h.makeOptions({ until: "+30m", maxCycles: 1 }));

    expect(h.runJob).not.toHaveBeenCalled();
    expect(h.log).toHaveBeenCalledWith(
      "NightShift",
      null,
      "jobs.skipped_time",
      expect.objectContaining({ targetId: "ufo" }),
    );
    expect(h.writeReport).toHaveBeenCalled();
  });

  it("writes and posts a report each cycle and stops at maxCycles", async () => {
    const h = setup();
    const readLogLines = vi.fn(async () => [
      { event: "error", detail: { message: "boom" } },
    ]);
    const observedCycles: number[] = [];
    h.writeReport.mockImplementation(async (state: { run: RunState | null }) => {
      if (state.run !== null) {
        observedCycles.push(state.run.cycles);
      }
      return reportResult(h.root);
    });
    const sleep = vi.fn(async (ms: number) => {
      h.clock.advance(ms);
    });

    await runNightShift(
      h.makeOptions({ maxCycles: 2, readLogLines, sleep }),
    );

    expect(h.writeReport).toHaveBeenCalledTimes(3);
    expect(h.postReport).toHaveBeenCalledTimes(3);
    expect(observedCycles).toEqual([1, 2, 2]);
    expect(readLogLines).toHaveBeenCalledWith(h.root);
    expect(h.writeReport.mock.calls[0]?.[1]).toEqual([
      { event: "error", detail: { message: "boom" } },
    ]);
    expect(h.postReport.mock.calls[0]?.[0]).toEqual({
      date: "2026-12-21",
      content: "# report",
    });
    expect(h.log).toHaveBeenCalledWith(
      "NightShift",
      null,
      "cycle.started",
      expect.objectContaining({ cycle: 1 }),
    );
    expect(h.log).toHaveBeenCalledWith(
      "NightShift",
      null,
      "cycle.started",
      expect.objectContaining({ cycle: 2 }),
    );
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(45 * 60_000);
    expect(h.store.load().run?.cycles).toBe(2);
  });

  it("fetches READY PR states and passes them to writeReport", async () => {
    const h = setup();
    h.store.upsertJobs([makeJob("ready", { state: "READY", prNumber: 5 })]);
    const getPr = vi.fn(async () => ({ state: "closed", merged: false }));
    const github = { getPr } as unknown as GitHubClient;

    await runNightShift(h.makeOptions({ maxCycles: 1, github }));

    expect(getPr).toHaveBeenCalledWith("Harsh-bugs4ever/ufo", 5);
    expect(h.writeReport.mock.calls[0]?.[2]).toEqual(
      expect.objectContaining({
        prStates: { 5: { state: "closed", merged: false } },
      }),
    );
  });

  it("logs an error and writes the report without prStates when PR lookup throws", async () => {
    const h = setup();
    const fetchReadyPrStates = vi.fn(async () => {
      throw new Error("pr lookup unavailable");
    });

    const result = await runNightShift(
      h.makeOptions({ maxCycles: 1, fetchReadyPrStates }),
    );

    expect(result.exitCode).toBe(0);
    expect(h.log).toHaveBeenCalledWith(
      "NightShift",
      null,
      "error",
      expect.objectContaining({ phase: "report", message: "pr lookup unavailable" }),
    );
    expect(h.writeReport).toHaveBeenCalled();
    expect(h.writeReport.mock.calls[0]?.[2]).not.toHaveProperty("prStates");
  });

  it("ends the run normally so the next startRun starts fresh", async () => {
    const h = setup();

    const result = await runNightShift(h.makeOptions({ maxCycles: 1 }));

    expect(result).toMatchObject({ interrupted: false, exitCode: 0 });
    const state = h.store.load();
    expect(state.run?.current).toBeUndefined();
    expect(state.run?.cycles).toBe(1);
    expect(state.run?.until).toBe(new Date(h.clock.now()).toISOString());
    expect(h.storeLog).toHaveBeenCalledWith(
      "NightShift",
      null,
      "run.finished",
      expect.objectContaining({ runId: result.run?.runId }),
    );
    expect(
      h.log.mock.calls.some((call) => call[2] === "run.finished"),
    ).toBe(false);
    const next = h.store.startRun(new Date(h.clock.now() + 1000).toISOString());
    expect(next.resumed).toBe(false);
    expect(next.run.runId).not.toBe(result.run?.runId);
    expect(next.run.restarts).toBe(0);
  });

  it("defaults the workspace root outside the Tron repo and honors env and workspaceRoot", async () => {
    const previous = process.env.TRON_WORKSPACES;
    try {
      delete process.env.TRON_WORKSPACES;
      const h = setup();
      await runNightShift(h.makeOptions({ maxCycles: 1 }));
      expect(h.ensureWorkspace).toHaveBeenCalledWith(
        ufoTarget,
        expect.objectContaining({ root: join(process.cwd(), "..", "tron-workspaces") }),
      );

      const h2 = setup();
      const envRoot = join(h2.root, "env-workspaces");
      process.env.TRON_WORKSPACES = envRoot;
      await runNightShift(h2.makeOptions({ maxCycles: 1 }));
      expect(h2.ensureWorkspace).toHaveBeenCalledWith(
        ufoTarget,
        expect.objectContaining({ root: envRoot }),
      );

      const h3 = setup();
      const overrideRoot = join(h3.root, "override-workspaces");
      await runNightShift(h3.makeOptions({ maxCycles: 1, workspaceRoot: overrideRoot }));
      expect(h3.ensureWorkspace).toHaveBeenCalledWith(
        ufoTarget,
        expect.objectContaining({ root: overrideRoot }),
      );
    } finally {
      if (previous === undefined) {
        delete process.env.TRON_WORKSPACES;
      } else {
        process.env.TRON_WORKSPACES = previous;
      }
    }
  });

  it("catches report failures and still ends the run", async () => {
    const h = setup();
    h.postReport.mockImplementation(async () => {
      throw new Error("github down");
    });

    const result = await runNightShift(h.makeOptions({ maxCycles: 1 }));

    expect(result.exitCode).toBe(0);
    expect(h.log).toHaveBeenCalledWith(
      "NightShift",
      null,
      "error",
      expect.objectContaining({ phase: "report", message: "github down" }),
    );
    expect(h.store.load().run?.until).toBe(new Date(h.clock.now()).toISOString());
  });

  it("sets process.env.DEEPSEEK_API_KEY from config only when not already set", async () => {
    const previous = process.env.DEEPSEEK_API_KEY;
    try {
      delete process.env.DEEPSEEK_API_KEY;
      const h = setup();
      const secret = "deepseek-secret-value";
      await runNightShift(
        h.makeOptions({ config: { ...makeConfig(), deepseekKey: secret } }),
      );
      expect(process.env.DEEPSEEK_API_KEY).toBe(secret);
      expect(JSON.stringify(h.log.mock.calls)).not.toContain(secret);

      process.env.DEEPSEEK_API_KEY = "already-set";
      const h2 = setup();
      await runNightShift(
        h2.makeOptions({
          config: { ...makeConfig(), deepseekKey: "another-secret-value" },
        }),
      );
      expect(process.env.DEEPSEEK_API_KEY).toBe("already-set");
    } finally {
      if (previous === undefined) {
        delete process.env.DEEPSEEK_API_KEY;
      } else {
        process.env.DEEPSEEK_API_KEY = previous;
      }
    }
  });

  it("runs onboarding when no profile exists or needsOnboarding is true", async () => {
    const h = setup();
    let hasProfile = false;
    h.loadProfile.mockImplementation((targetId: string) =>
      hasProfile ? makeProfile(targetId) : null,
    );
    const survey = vi.fn(async () => makeProfile());
    const onboardingContexts: Array<Record<string, unknown>> = [];
    let scannedPolicy: { noGoPaths?: string[] } | undefined;
    h.scan.mockImplementation(
      async (_target: unknown, _ws: unknown, options: { policy?: { noGoPaths?: string[] } }) => {
        scannedPolicy = options.policy;
        return [];
      },
    );
    h.onboarding.mockImplementation(
      async (_target: unknown, ctx: Record<string, unknown>) => {
        onboardingContexts.push(ctx);
        hasProfile = true;
        const cacheDir = join(h.root, ".tron", "agents-md");
        mkdirSync(cacheDir, { recursive: true });
        writeFileSync(
          join(cacheDir, "ufo.md"),
          "# AGENTS.md\n\n## NO-GO zones\n- `onboarded/**`\n",
          "utf8",
        );
        return { status: "succeeded" };
      },
    );

    await runNightShift(h.makeOptions({ maxCycles: 1, survey }));

    expect(h.needsOnboarding).not.toHaveBeenCalled();
    expect(h.onboarding).toHaveBeenCalledTimes(1);
    expect(onboardingContexts[0]?.survey).toBe(survey);
    expect(onboardingContexts[0]?.root).toBe(h.root);
    expect(onboardingContexts[0]?.model).toBe(makeConfig().model);
    expect(scannedPolicy?.noGoPaths).toContain("onboarded/**");

    const h2 = setup();
    h2.needsOnboarding.mockResolvedValueOnce(true);
    await runNightShift(h2.makeOptions({ maxCycles: 1 }));
    expect(h2.needsOnboarding).toHaveBeenCalledTimes(1);
    expect(h2.onboarding).toHaveBeenCalledTimes(1);
  });

  it("exits immediately with code 130 on SIGINT through the injected exit", async () => {
    const h = setup();
    h.store.upsertJobs([
      makeJob("auto", {
        state: "TRIAGED",
        decision: { action: "AUTO_FIX", reason: "ok", by: "policy" },
      }),
    ]);
    let completed = false;
    const exit = vi.fn((code: number): never => {
      throw new Error(`exit:${String(code)}`);
    });
    h.runJob.mockImplementation(async () => {
      process.emit("SIGINT");
      await Promise.resolve();
      completed = true;
      return { status: "succeeded" };
    });

    await expect(
      runNightShift(h.makeOptions({ maxCycles: 1, exit })),
    ).rejects.toThrow("exit:130");

    expect(exit).toHaveBeenCalledWith(130);
    expect(completed).toBe(false);
    expect(h.log).toHaveBeenCalledWith(
      "NightShift",
      null,
      "run.interrupted",
      expect.objectContaining({ signal: "SIGINT" }),
    );
    expect(h.writeReport).not.toHaveBeenCalled();
    expect(h.postReport).not.toHaveBeenCalled();
    const state = h.store.load();
    expect(state.run?.until).toBe(
      new Date(Date.parse("2026-12-21T22:00:00.000Z") + 6 * 3_600_000).toISOString(),
    );
    expect(state.run?.current).toEqual({
      targetId: "ufo",
      phase: "jobs",
      jobId: "auto",
    });
    expect(
      h.storeLog.mock.calls.some((call) => call[2] === "run.finished"),
    ).toBe(false);
  });

  it("keeps the stop check around sleep when SIGTERM arrives during sleep", async () => {
    const h = setup();
    const exit = vi.fn();
    const sleep = vi.fn(() => {
      queueMicrotask(() => {
        process.emit("SIGTERM");
      });
      return new Promise<void>(() => undefined);
    });

    const result = await runNightShift(
      h.makeOptions({ maxCycles: 2, exit, sleep }),
    );

    expect(exit).toHaveBeenCalledWith(130);
    expect(result).toMatchObject({ interrupted: true, exitCode: 130 });
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(45 * 60_000);
    expect(h.log).toHaveBeenCalledWith(
      "NightShift",
      null,
      "run.interrupted",
      expect.objectContaining({ signal: "SIGTERM" }),
    );
    expect(h.writeReport).toHaveBeenCalledTimes(1);
    expect(h.postReport).toHaveBeenCalledTimes(1);
    const state = h.store.load();
    expect(state.run?.until).toBe(
      new Date(Date.parse("2026-12-21T22:00:00.000Z") + 6 * 3_600_000).toISOString(),
    );
    expect(
      h.storeLog.mock.calls.some((call) => call[2] === "run.finished"),
    ).toBe(false);
  });

  it("constructs default store, github and sonar clients and reads the log file when not injected", async () => {
    const h = setup();
    const opts = h.makeOptions({ maxCycles: 1 });
    delete opts.store;
    delete opts.github;
    delete opts.sonar;

    await runNightShift(opts);

    expect(h.writeReport).toHaveBeenCalled();
    const stateArg = h.writeReport.mock.calls[0]?.[0] as { run: RunState | null };
    expect(stateArg.run?.runId).toBeTruthy();
    expect(h.writeReport.mock.calls[0]?.[1]).toEqual([]);
  });

  it("reads non-empty lines from runs/tron-night.log", () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-night-log-"));
    mkdirSync(join(tmp, "runs"), { recursive: true });
    writeFileSync(
      join(tmp, "runs", "tron-night.log"),
      '{"event":"a"}\n\n{"event":"error"}\n',
      "utf8",
    );
    expect(readNightLogLines(tmp)).toEqual([
      '{"event":"a"}',
      '{"event":"error"}',
    ]);
    expect(readNightLogLines(join(tmp, "missing"))).toEqual([]);
  });
});
