import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "../../src/log/index.js";
import { Store } from "../../src/state/store.js";
import type { Finding, Job } from "../../src/types.js";

let tmp: string | undefined;

afterEach(() => {
  if (tmp !== undefined) {
    rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  }
});

function makeJob(id: string, overrides: Partial<Job> = {}): Job {
  const finding: Finding = {
    source: "sonar",
    rule: "typescript:S5332",
    path: `src/${id}.ts`,
    line: 10,
    hash: `hash-${id}`,
    message: "Use HTTPS",
    severity: "MEDIUM",
    tags: ["security"],
  };
  return {
    id,
    targetId: "ufo",
    finding,
    state: "NEW",
    attempts: 0,
    history: [],
    ...overrides,
  };
}

describe("Store state and runs", () => {
  it("loads an empty state and persists startRun/setCurrent", () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-store-"));
    const log = vi.fn();
    const store = new Store(tmp, log);
    expect(store.load()).toEqual({ run: null, jobs: [] });
    expect(() => store.setCurrent(null)).toThrow(/active run/);

    let now = Date.parse("2026-12-21T22:00:00.000Z");
    const timed = new Store({ root: tmp, now: () => now, log });
    const started = timed.startRun("2026-12-22T05:00:00.000Z");
    expect(started.resumed).toBe(false);
    expect(started.run.restarts).toBe(0);
    expect(started.run.runId.length).toBeGreaterThan(0);
    expect(log).toHaveBeenCalledWith("NightShift", null, "run.started", expect.any(Object));

    timed.setCurrent({ targetId: "ufo", phase: "scan" });
    expect(timed.load().run?.current).toEqual({ targetId: "ufo", phase: "scan" });
    timed.setCurrent("ufo", "jobs", "job-1");
    expect(timed.load().run?.current).toEqual({ targetId: "ufo", phase: "jobs", jobId: "job-1" });
    timed.setCurrent("ufo", "report");
    expect(timed.load().run?.current).toEqual({ targetId: "ufo", phase: "report" });
    timed.setCurrent(null);
    expect(timed.load().run?.current).toBeUndefined();

    now += 1000;
    expect(timed.load().run?.restarts).toBe(0);
    expect(existsSync(join(tmp, ".tron", "state.json"))).toBe(true);
    expect(existsSync(join(tmp, ".tron", "state.json.tmp"))).toBe(false);
  });

  it("counts restarts for unfinished runs and starts fresh after the deadline", () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-store-"));
    let now = 1_000;
    const store = new Store({ root: tmp, now: () => now, log: vi.fn() });
    const first = store.startRun("2026-12-22T05:00:00.000Z");
    now = 2_000;
    const resumed = store.startRun("2026-12-22T05:00:00.000Z");
    expect(resumed.resumed).toBe(true);
    expect(resumed.run.runId).toBe(first.run.runId);
    expect(resumed.run.until).toBe(first.run.until);
    expect(resumed.run.restarts).toBe(1);
    expect(store.load().run?.restarts).toBe(1);

    const resumedAgain = store.startRun("2026-12-22T05:00:00.000Z");
    expect(resumedAgain.resumed).toBe(true);
    expect(resumedAgain.run.restarts).toBe(2);

    const afterDeadline = new Store({
      root: tmp,
      now: () => Date.parse("2026-12-22T06:00:00.000Z"),
      log: vi.fn(),
    });
    const fresh = afterDeadline.startRun("2026-12-22T07:00:00.000Z");
    expect(fresh.resumed).toBe(false);
    expect(fresh.run.restarts).toBe(0);
    expect(fresh.run.runId).not.toBe(first.run.runId);
  });

  it("resumes when a run has current set even if its deadline passed", () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-store-"));
    let now = Date.parse("2026-12-21T22:00:00.000Z");
    const store = new Store({ root: tmp, now: () => now, log: vi.fn() });
    store.startRun("2026-12-21T22:30:00.000Z");
    store.setCurrent("ufo", "scan");
    now = Date.parse("2026-12-21T23:00:00.000Z");
    const resumed = store.startRun("2026-12-22T05:00:00.000Z");
    expect(resumed.resumed).toBe(true);
    expect(resumed.run.restarts).toBe(1);
  });
});

describe("Store jobs and transitions", () => {
  it("upserts jobs without touching existing ids", () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-store-"));
    const logDir = join(tmp, "runs");
    const store = new Store({ root: tmp, logger: createLogger({ dir: logDir }) });
    const maybeLog = vi.fn();
    const store2 = new Store({ dir: join(tmp, ".tron"), log: maybeLog });
    expect(store2.stateDir).toBe(join(tmp, ".tron"));

    const job1 = makeJob("job1");
    const first = store.upsertJobs([job1]);
    expect(first.added).toBe(1);
    expect(first.existing).toBe(0);
    expect(store.load().jobs).toHaveLength(1);

    const changed = makeJob("job1", { state: "TRIAGED", attempts: 5 });
    const job2 = makeJob("job2");
    const second = store.upsertJobs([changed, job2, job2]);
    expect(second.added).toBe(1);
    expect(second.existing).toBe(2);
    const jobs = store.load().jobs;
    expect(jobs).toHaveLength(2);
    expect(jobs.find((job) => job.id === "job1")?.state).toBe("NEW");
    expect(jobs.find((job) => job.id === "job1")?.attempts).toBe(0);
  });

  it("validates transitions, patches, history and logs job.state", () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-store-"));
    const log = vi.fn();
    const store = new Store({ root: tmp, log, now: () => Date.parse("2026-12-21T22:00:00.000Z") });
    store.upsertJobs([makeJob("job1"), makeJob("job2"), makeJob("job3")]);

    expect(() => store.transition("missing", "TRIAGED")).toThrow(/Unknown job/);
    expect(() => store.transition("job1", "FIXING")).toThrow(/Illegal transition/);

    const triaged = store.transition("job1", "TRIAGED", "policy auto fix", {
      decision: { action: "AUTO_FIX", reason: "safe", by: "policy" },
      attempts: 0,
    });
    expect(triaged.state).toBe("TRIAGED");
    expect(triaged.decision).toEqual({ action: "AUTO_FIX", reason: "safe", by: "policy" });
    expect(triaged.history).toEqual([
      {
        at: "2026-12-21T22:00:00.000Z",
        from: "NEW",
        to: "TRIAGED",
        note: "policy auto fix",
      },
    ]);
    expect(log).toHaveBeenCalledWith("Store", "job1", "job.state", {
      from: "NEW",
      to: "TRIAGED",
      note: "policy auto fix",
    });

    store.transition("job1", "FIXING", undefined, { branch: "tron/fix-job1", attempts: 1 });
    store.transition("job1", "FIXING", "retry", { lastError: "failed test" });
    store.transition("job1", "GATING", undefined, { prNumber: 7 });
    store.transition("job1", "FIXING", "gate failed");
    store.transition("job1", "GATING");
    const ready = store.transition("job1", "READY");
    expect(ready.branch).toBe("tron/fix-job1");
    expect(ready.attempts).toBe(1);
    expect(ready.lastError).toBe("failed test");
    expect(ready.prNumber).toBe(7);
    expect(ready.history).toHaveLength(7);

    expect(() => store.transition("job1", "FIXING")).toThrow(/terminal/);
    expect(() => store.transition("job1", "READY")).toThrow(/terminal/);

    const issue = store.transition("job2", "ISSUE_RAISED", "raised", { issueNumber: 42 });
    expect(issue.issueNumber).toBe(42);
    expect(() => store.transition("job2", "TRIAGED")).toThrow(/terminal/);

    const human = store.transition("job3", "NEEDS_HUMAN", "no-go");
    expect(human.state).toBe("NEEDS_HUMAN");
    expect(() => store.transition("job3", "TRIAGED")).toThrow(/terminal/);
  });

  it("covers the remaining transition edges including failures and merged", () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-store-"));
    const store = new Store({ root: tmp, log: vi.fn() });
    store.upsertJobs([makeJob("a"), makeJob("b"), makeJob("c")]);
    store.transition("a", "TRIAGED");
    store.transition("a", "NEEDS_HUMAN");
    expect(() => store.transition("a", "FIXING")).toThrow(/terminal/);

    store.transition("b", "TRIAGED");
    store.transition("b", "FIXING");
    store.transition("b", "FAILED", "attempts exhausted");
    expect(() => store.transition("b", "FIXING")).toThrow(/terminal/);

    store.transition("c", "TRIAGED");
    store.transition("c", "FIXING");
    store.transition("c", "GATING");
    store.transition("c", "MERGED");
    expect(() => store.transition("c", "GATING")).toThrow(/terminal/);
  });

  it("leaves a clean atomic state after a leftover .tmp file", () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-store-"));
    const store = new Store({ root: tmp, log: vi.fn() });
    store.startRun("2026-12-22T05:00:00.000Z");
    store.upsertJobs([makeJob("job1")]);
    const tmpFile = join(tmp, ".tron", "state.json.tmp");
    writeFileSync(tmpFile, "{corrupt leftover", "utf8");

    store.transition("job1", "TRIAGED");
    expect(existsSync(tmpFile)).toBe(false);
    const saved = JSON.parse(readFileSync(join(tmp, ".tron", "state.json"), "utf8")) as {
      jobs: Job[];
    };
    expect(saved.jobs[0]?.state).toBe("TRIAGED");
    expect(store.load().jobs[0]?.state).toBe("TRIAGED");
  });

  it("loads legacy top-level RunState shape and rejects corrupt state", () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-store-"));
    mkdirSync(join(tmp, ".tron"), { recursive: true });
    const stateFile = join(tmp, ".tron", "state.json");
    const run = {
      runId: "legacy",
      startedAt: "2026-12-21T22:00:00.000Z",
      until: "2026-12-22T05:00:00.000Z",
      restarts: 2,
      cycles: 1,
    };
    writeFileSync(stateFile, JSON.stringify({ ...run, jobs: [makeJob("legacy-job")] }), "utf8");
    const store = new Store({ root: tmp, log: vi.fn() });
    expect(store.load().run?.runId).toBe("legacy");
    expect(store.load().jobs).toHaveLength(1);

    writeFileSync(stateFile, "[]", "utf8");
    expect(() => store.load()).toThrow(/Invalid state\.json/);
    writeFileSync(stateFile, "{bad json", "utf8");
    expect(() => store.load()).toThrow(/Invalid JSON/);
  });
});

describe("Store checkpoints", () => {
  it("saves, loads and clears atomic checkpoints", () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-store-"));
    const store = new Store({ root: tmp, log: vi.fn() });
    expect(store.loadCheckpoint("wf-1")).toBeNull();

    const checkpoint = { phase: "running", superstep: 2, completedNodeIds: ["a"], state: { input: {} } };
    store.saveCheckpoint("wf-1", checkpoint);
    const checkpointFile = join(tmp, ".tron", "checkpoints", "wf-1.json");
    expect(existsSync(checkpointFile)).toBe(true);
    expect(existsSync(`${checkpointFile}.tmp`)).toBe(false);
    expect(store.loadCheckpoint("wf-1")).toEqual(checkpoint);

    writeFileSync(`${checkpointFile}.tmp`, "leftover", "utf8");
    store.saveCheckpoint("wf-1", { ...checkpoint, superstep: 3 });
    expect(store.loadCheckpoint("wf-1")).toEqual({ ...checkpoint, superstep: 3 });

    store.clearCheckpoint("wf-1");
    expect(existsSync(checkpointFile)).toBe(false);
    expect(store.loadCheckpoint("wf-1")).toBeNull();
    store.clearCheckpoint("wf-1");

    writeFileSync(checkpointFile, "{bad", "utf8");
    expect(() => store.loadCheckpoint("wf-1")).toThrow(/Invalid JSON in checkpoint/);
  });
});
