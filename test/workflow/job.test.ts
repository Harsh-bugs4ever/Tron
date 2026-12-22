import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultPolicy } from "../../src/agents/guardrails.js";
import { branchCommitIso } from "../../src/agents/fixer.js";
import type { GatekeeperSonar } from "../../src/agents/gatekeeper.js";
import { Store } from "../../src/state/store.js";
import { minimalEnv, run } from "../../src/tools/exec.js";
import type { TirionOptions, TirionResult } from "../../src/tools/tirion-worker.js";
import type { Finding, Job, Target } from "../../src/types.js";
import {
  buildJobWorkflow,
  runJob,
  type JobWorkflowContext,
  type JobWorkflowGitHub,
  type WorkflowShared,
} from "../../src/workflow/job.js";

let tmp: string | undefined;

afterEach(() => {
  if (tmp !== undefined) {
    rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  }
});

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const result = await run("git", args, {
    cwd,
    env: minimalEnv(),
    timeoutMs: 30_000,
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}${result.stdout}`);
  }
  return result.stdout.trim();
}

interface WorkflowGithubFake {
  pushBranch: ReturnType<typeof vi.fn>;
  createPr: ReturnType<typeof vi.fn>;
  getPr: ReturnType<typeof vi.fn>;
  checkRuns: ReturnType<typeof vi.fn>;
  mergePr: ReturnType<typeof vi.fn>;
  addLabels: ReturnType<typeof vi.fn>;
  commentOnce: ReturnType<typeof vi.fn>;
  createIssue: ReturnType<typeof vi.fn>;
}

interface WorkflowHarness {
  ws: string;
  bare: string;
  store: Store;
  log: ReturnType<typeof vi.fn>;
  github: WorkflowGithubFake;
  tirion: ReturnType<typeof vi.fn>;
  tirionCalls: TirionOptions[];
  makeContext: (overrides?: Partial<JobWorkflowContext>) => JobWorkflowContext;
}

async function setupWorkflowRepo(): Promise<WorkflowHarness> {
  tmp = mkdtempSync(join(tmpdir(), "tron-workflow-"));
  const ws = join(tmp, "ws");
  const bare = join(tmp, "origin.git");
  mkdirSync(ws, { recursive: true });
  await git(tmp!, ["init", "--bare", bare]);
  await git(bare, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  await git(ws, ["init"]);
  await git(ws, ["checkout", "-B", "main"]);
  await git(ws, ["remote", "add", "origin", bare]);
  mkdirSync(join(ws, "src"), { recursive: true });
  writeFileSync(join(ws, "src", "app.ts"), "export const value = 1;\n", "utf8");
  await git(ws, ["add", "."]);
  await git(ws, [
    "-c",
    "user.name=Seed",
    "-c",
    "user.email=seed@example.com",
    "commit",
    "-m",
    "init",
  ]);
  await git(ws, ["push", "-u", "origin", "main"]);

  const store = new Store({ root: join(tmp, "tron"), log: vi.fn() });
  const log = vi.fn();
  const tirionCalls: TirionOptions[] = [];
  const tirion = vi.fn(async (options: TirionOptions): Promise<TirionResult> => {
    tirionCalls.push(options);
    const content = `export const value = ${String(tirionCalls.length + 1)};\n`;
    writeFileSync(join(options.workspace, "src", "app.ts"), content, "utf8");
    return {
      ok: true,
      summary: `fix attempt ${String(tirionCalls.length)}`,
      changedFiles: ["src/app.ts"],
      linesChanged: 1,
      tirionExit: 0,
      outcome: "completed",
      logPath: "runs/tirion/job.json",
      permissions: [],
    };
  });

  const pushBranch = vi.fn(async (workWs: string, branch: string) => {
    await git(workWs, ["push", "origin", `${branch}:refs/heads/${branch}`]);
  });
  const github: WorkflowGithubFake = {
    pushBranch,
    createPr: vi.fn(async () => ({ number: 5, state: "open", url: "https://example.test/pr/5" })),
    getPr: vi.fn(async () => ({
      state: "open",
      merged: false,
      headSha: "sha-5",
      mergeable: null,
    })),
    checkRuns: vi.fn(async () => "green" as const),
    mergePr: vi.fn(async () => ({ merged: true })),
    addLabels: vi.fn(async () => undefined),
    commentOnce: vi.fn(async () => ({ posted: true, id: 1, url: "https://example.test/comment/1" })),
    createIssue: vi.fn(async () => ({ number: 9, state: "open", url: "https://example.test/9" })),
  };

  const baseTarget: Target = {
    id: "ufo",
    repo: "Harsh-bugs4ever/ufo",
    defaultBranch: "main",
    sonarProjectKey: "Harsh-bugs4ever_ufo",
    autoMerge: true,
  };

  const waitForGate = vi.fn(async () => ({ status: "OK", failing: [] }));
  const makeContext = (overrides: Partial<JobWorkflowContext> = {}): JobWorkflowContext => ({
    target: baseTarget,
    ws,
    policy: defaultPolicy([]),
    store,
    tirion,
    github: github as unknown as JobWorkflowGitHub,
    sonar: { waitForGate } as unknown as GatekeeperSonar,
    log,
    pushedAtIso: "2026-12-21T22:00:00.000Z",
    timeoutMs: 60_000,
    ...overrides,
  });

  return { ws, bare, store, log, github, tirion, tirionCalls, makeContext };
}

function makeJob(id = "a1b2c3d4e5f6"): Job {
  const finding: Finding = {
    source: "sonar",
    rule: "typescript:S5332",
    path: "src/app.ts",
    line: 1,
    hash: "hash-1",
    message: "Use HTTPS",
    severity: "MEDIUM",
    tags: [],
  };
  return {
    id,
    targetId: "ufo",
    finding,
    state: "TRIAGED",
    attempts: 0,
    history: [],
  };
}

function workerWaitForGate(ctx: JobWorkflowContext): ReturnType<typeof vi.fn> {
  return (ctx.sonar as unknown as { waitForGate: ReturnType<typeof vi.fn> }).waitForGate;
}

describe("job workflow", () => {
  it("runs the happy path and merges when autoMerge is true", async () => {
    const h = await setupWorkflowRepo();
    const job = makeJob();
    h.store.upsertJobs([job]);
    const ctx = h.makeContext();

    const output = await runJob(job, ctx);

    expect(output.status).toBe("succeeded");
    expect(h.tirion).toHaveBeenCalledTimes(1);
    expect(h.github.createPr).toHaveBeenCalledTimes(1);
    expect(h.github.mergePr).toHaveBeenCalledTimes(1);
    expect(h.github.addLabels).not.toHaveBeenCalled();
    const saved = h.store.load().jobs.find((candidate) => candidate.id === job.id);
    expect(saved?.state).toBe("MERGED");
    expect(saved?.prNumber).toBe(5);
    expect(h.store.loadCheckpoint(job.id)).toBeNull();
    const body = (h.github.createPr.mock.calls[0]?.[1] as { body: string }).body;
    expect(body).toContain(`tron-job:${job.id}`);
    expect(body).toContain("fix attempt 1");
    expect(workerWaitForGate(ctx)).toHaveBeenCalledWith("Harsh-bugs4ever_ufo", 5, {
      sinceIso: expect.any(String),
      timeoutMs: 60_000,
    });
  });

  it("runs the happy path and transitions READY when autoMerge is false", async () => {
    const h = await setupWorkflowRepo();
    const job = makeJob();
    h.store.upsertJobs([job]);
    const ctx = h.makeContext({
      target: {
        id: "ufo",
        repo: "Harsh-bugs4ever/ufo",
        defaultBranch: "main",
        sonarProjectKey: "Harsh-bugs4ever_ufo",
        autoMerge: false,
      },
      log: { log: h.log },
    });

    await runJob(job, ctx);

    expect(h.tirion).toHaveBeenCalledTimes(1);
    expect(h.github.mergePr).not.toHaveBeenCalled();
    expect(h.github.addLabels).toHaveBeenCalledWith("Harsh-bugs4ever/ufo", 5, ["tron-ready"]);
    expect(h.store.load().jobs.find((candidate) => candidate.id === job.id)?.state).toBe("READY");
    expect(h.store.loadCheckpoint(job.id)).toBeNull();
  });

  it("refixes with gate feedback and passes on the second gate", async () => {
    const h = await setupWorkflowRepo();
    const job = makeJob();
    h.store.upsertJobs([job]);
    const ctx = h.makeContext();
    workerWaitForGate(ctx)
      .mockResolvedValueOnce({ status: "ERROR", failing: ["new_coverage"] })
      .mockResolvedValueOnce({ status: "OK", failing: [] });

    await runJob(job, ctx);

    expect(h.tirion).toHaveBeenCalledTimes(2);
    expect(h.tirionCalls[1]?.task).toContain("Previous attempt failed:");
    expect(h.tirionCalls[1]?.task).toContain("new_coverage");
    expect(workerWaitForGate(ctx)).toHaveBeenCalledTimes(2);
    expect(h.github.mergePr).toHaveBeenCalledTimes(1);
    expect(h.store.load().jobs.find((candidate) => candidate.id === job.id)?.state).toBe("MERGED");
    expect(h.store.loadCheckpoint(job.id)).toBeNull();
  });

  it("fails with a PR comment and issue after the gate fails twice, without merging", async () => {
    const h = await setupWorkflowRepo();
    const job = makeJob();
    h.store.upsertJobs([job]);
    let stateWhenIssueCreated: string | undefined;
    h.github.createIssue.mockImplementation(async () => {
      stateWhenIssueCreated = h.store
        .load()
        .jobs.find((candidate) => candidate.id === job.id)?.state;
      return { number: 9, state: "open", url: "https://example.test/9" };
    });
    const ctx = h.makeContext({ log: undefined });
    workerWaitForGate(ctx).mockResolvedValue({ status: "ERROR", failing: ["coverage"] });

    await runJob(job, ctx);

    expect(h.tirion).toHaveBeenCalledTimes(2);
    expect(h.github.mergePr).not.toHaveBeenCalled();
    expect(h.github.addLabels).not.toHaveBeenCalled();
    expect(h.github.commentOnce).toHaveBeenCalledTimes(1);
    const [repo, prNumber, commentBody, marker] = h.github.commentOnce.mock.calls[0] as [
      string,
      number,
      string,
      string,
    ];
    expect(repo).toBe("Harsh-bugs4ever/ufo");
    expect(prNumber).toBe(5);
    expect(commentBody).toContain("coverage");
    expect(commentBody).toContain(`tron-gate:${job.id}`);
    expect(marker).toBe(`tron-gate:${job.id}`);
    expect(h.github.createIssue).toHaveBeenCalledTimes(1);
    const [issueRepo, issueInput] = h.github.createIssue.mock.calls[0] as [
      string,
      { body: string; labels: string[] },
    ];
    expect(issueRepo).toBe("Harsh-bugs4ever/ufo");
    expect(issueInput.body).toContain(`tron-job:${job.id}`);
    expect(issueInput.labels).toEqual(["tron", "tron-failed"]);
    expect(stateWhenIssueCreated).not.toBe("FAILED");
    const saved = h.store.load().jobs.find((candidate) => candidate.id === job.id);
    expect(saved?.state).toBe("FAILED");
    expect(saved?.lastError).toContain("coverage");
    expect(saved?.issueNumber).toBe(9);
    expect(h.store.loadCheckpoint(job.id)).toBeNull();
  });

  it("stops the workflow cleanly when the fixer fails and leaves the job FAILED", async () => {
    const h = await setupWorkflowRepo();
    const job = makeJob();
    h.store.upsertJobs([job]);
    const failingTirion = vi.fn(async () => ({
      ok: false,
      summary: "",
      changedFiles: [],
      linesChanged: 0,
      tirionExit: 1,
      outcome: "failed",
      logPath: "runs/tirion/job.json",
      permissions: [],
      reason: "tirion failed",
    }));
    const ctx = h.makeContext({ tirion: failingTirion });

    await runJob(job, ctx);

    expect(failingTirion).toHaveBeenCalledTimes(2);
    expect(h.github.createPr).not.toHaveBeenCalled();
    expect(h.github.commentOnce).not.toHaveBeenCalled();
    expect(h.github.createIssue).toHaveBeenCalledTimes(1);
    expect(h.store.load().jobs.find((candidate) => candidate.id === job.id)?.state).toBe("FAILED");
    expect(h.store.loadCheckpoint(job.id)).toBeNull();
  });

  it("skips all workflow steps when the job is already terminal", async () => {
    const h = await setupWorkflowRepo();
    const job = makeJob("ffffffffffff");
    job.state = "FAILED";
    h.store.upsertJobs([job]);
    const ctx = h.makeContext();

    const output = await runJob(job, ctx);

    expect(output.status).toBe("succeeded");
    expect(h.tirion).not.toHaveBeenCalled();
    expect(h.github.createPr).not.toHaveBeenCalled();
    expect(h.github.createIssue).not.toHaveBeenCalled();
    expect(h.store.load().jobs.find((candidate) => candidate.id === job.id)?.state).toBe(
      "FAILED",
    );
  });

  it("fails with comment and issue when the gate fails and refix is skipped at attempts limit", async () => {
    const h = await setupWorkflowRepo();
    const job = makeJob("abababababab");
    job.attempts = 1;
    h.store.upsertJobs([job]);
    const ctx = h.makeContext();
    workerWaitForGate(ctx).mockResolvedValue({ status: "ERROR", failing: ["coverage"] });

    await runJob(job, ctx);

    expect(h.tirion).toHaveBeenCalledTimes(1);
    expect(workerWaitForGate(ctx)).toHaveBeenCalledTimes(1);
    expect(h.github.mergePr).not.toHaveBeenCalled();
    expect(h.github.commentOnce).toHaveBeenCalledTimes(1);
    expect(h.github.commentOnce.mock.calls[0]?.[3]).toBe(`tron-gate:${job.id}`);
    expect(h.github.createIssue).toHaveBeenCalledTimes(1);
    const saved = h.store.load().jobs.find((candidate) => candidate.id === job.id);
    expect(saved?.state).toBe("FAILED");
    expect(saved?.attempts).toBe(2);
    expect(saved?.lastError).toContain("coverage");
    expect(saved?.issueNumber).toBe(9);
    expect(h.store.loadCheckpoint(job.id)).toBeNull();
  });

  it("re-gates GATING jobs in regate: passes to MERGED/READY and fails with comment/issue", async () => {
    const h = await setupWorkflowRepo();
    const passingJob = makeJob("cccccccccccc");
    passingJob.state = "GATING";
    passingJob.attempts = 1;
    passingJob.prNumber = 5;
    const failingJob = makeJob("dddddddddddd");
    failingJob.state = "GATING";
    failingJob.attempts = 1;
    failingJob.prNumber = 5;
    h.store.upsertJobs([passingJob, failingJob]);
    const ctx = h.makeContext();
    const previousFailedGate = {
      passed: false as const,
      status: "ERROR" as const,
      ci: "green" as const,
      reasons: ["previous coverage failure"],
      prNumber: 5,
      headSha: "sha-5",
    };
    workerWaitForGate(ctx)
      .mockResolvedValueOnce({ status: "OK", failing: [] })
      .mockResolvedValueOnce({ status: "ERROR", failing: ["coverage"] });

    const passingShared: WorkflowShared = {
      refixRan: false,
      lastGate: { ...previousFailedGate },
    };
    const passingRegate = buildJobWorkflow(ctx, passingShared).tools.find(
      (candidate) => candidate.name === "regate",
    );
    expect(passingRegate).toBeDefined();
    const passingResult = await passingRegate!.execute(
      { jobId: passingJob.id },
      {} as never,
    );
    expect(passingResult).toMatchObject({ passed: true, status: "OK" });
    expect(passingShared.lastGate?.passed).toBe(true);
    expect(h.github.createPr).toHaveBeenCalledTimes(1);
    expect(h.github.mergePr).toHaveBeenCalledTimes(1);
    expect(h.github.commentOnce).not.toHaveBeenCalled();
    expect(h.github.createIssue).not.toHaveBeenCalled();
    expect(
      h.store.load().jobs.find((candidate) => candidate.id === passingJob.id)?.state,
    ).toBe("MERGED");

    const failingShared: WorkflowShared = {
      refixRan: false,
      lastGate: { ...previousFailedGate },
    };
    const failingRegate = buildJobWorkflow(ctx, failingShared).tools.find(
      (candidate) => candidate.name === "regate",
    );
    expect(failingRegate).toBeDefined();
    const failingResult = await failingRegate!.execute(
      { jobId: failingJob.id },
      {} as never,
    );
    expect(failingResult).toMatchObject({ passed: false, status: "ERROR" });
    expect(failingShared.lastGate?.passed).toBe(false);
    expect(h.github.createPr).toHaveBeenCalledTimes(2);
    expect(h.github.mergePr).toHaveBeenCalledTimes(1);
    expect(h.github.commentOnce).toHaveBeenCalledTimes(1);
    expect(h.github.createIssue).toHaveBeenCalledTimes(1);
    const saved = h.store.load().jobs.find((candidate) => candidate.id === failingJob.id);
    expect(saved?.state).toBe("FAILED");
    expect(saved?.lastError).toContain("coverage");
  });

  it("resumes from the saved checkpoint after fix without running fix again", async () => {
    const h = await setupWorkflowRepo();
    const job = makeJob();
    h.store.upsertJobs([job]);
    const ctx = h.makeContext({ pushedAtIso: undefined });
    h.github.createPr.mockImplementationOnce(async () => {
      throw new Error("gate step interrupted");
    });

    let firstError: unknown;
    try {
      await runJob(job, ctx);
    } catch (error) {
      firstError = error;
    }
    expect(firstError).toBeInstanceOf(Error);
    expect((firstError as Error).message).toContain("gate step interrupted");
    expect(h.log).toHaveBeenCalledWith(
      "NightShift",
      job.id,
      "error",
      expect.objectContaining({
        step: "gate",
        stepId: "gate",
        message: expect.stringContaining("gate step interrupted"),
      }),
    );

    expect(h.tirion).toHaveBeenCalledTimes(1);
    const savedCheckpoint = h.store.loadCheckpoint<{
      workflowRunId: string;
      checkpoint: { completedNodeIds: string[] };
    }>(job.id);
    expect(savedCheckpoint).not.toBeNull();
    expect(savedCheckpoint?.checkpoint.completedNodeIds).toContain("fix");
    expect(h.store.load().jobs.find((candidate) => candidate.id === job.id)?.state).toBe("FIXING");

    await git(h.ws, ["fetch", "origin"]);
    const branch = `tron/fix-${job.id}`;
    const expectedIso = await branchCommitIso(h.ws, branch);
    expect(expectedIso).toBeDefined();

    h.github.createPr.mockImplementation(async () => ({
      number: 5,
      state: "open",
      url: "https://example.test/pr/5",
    }));

    await runJob(job, ctx);

    expect(h.tirion).toHaveBeenCalledTimes(1);
    expect(workerWaitForGate(ctx)).toHaveBeenCalledWith("Harsh-bugs4ever_ufo", 5, {
      sinceIso: expectedIso,
      timeoutMs: 60_000,
    });
    expect(h.github.mergePr).toHaveBeenCalledTimes(1);
    expect(h.store.load().jobs.find((candidate) => candidate.id === job.id)?.state).toBe("MERGED");
    expect(h.store.loadCheckpoint(job.id)).toBeNull();
  });
});

