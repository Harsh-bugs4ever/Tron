import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultPolicy } from "../../src/agents/guardrails.js";
import { branchCommitIso, fix, type FixerContext } from "../../src/agents/fixer.js";
import { Store } from "../../src/state/store.js";
import { minimalEnv, run } from "../../src/tools/exec.js";
import { diffStats, type DiffStats } from "../../src/tools/workspace.js";
import type { TirionOptions, TirionResult } from "../../src/tools/tirion-worker.js";
import type { Finding, Job, Target } from "../../src/types.js";

let tmp: string | undefined;

afterEach(() => {
  if (tmp !== undefined) {
    rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  }
});

const target: Target = {
  id: "ufo",
  repo: "Harsh-bugs4ever/ufo",
  defaultBranch: "main",
  sonarProjectKey: "Harsh-bugs4ever_ufo",
  autoMerge: true,
};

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

interface RepoFixture {
  ws: string;
  bare: string;
  store: Store;
  log: ReturnType<typeof vi.fn>;
  createIssue: ReturnType<typeof vi.fn>;
  pushBranch: ReturnType<typeof vi.fn>;
  makeContext: (overrides?: Partial<FixerContext>) => FixerContext;
}

async function setupRepo(): Promise<RepoFixture> {
  tmp = mkdtempSync(join(tmpdir(), "tron-fixer-"));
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

  const log = vi.fn();
  const store = new Store({ root: join(tmp!, "tron"), log: vi.fn() });
  const createIssue = vi.fn(async () => ({ number: 7, state: "open", url: "https://example.test/7" }));
  const pushBranch = vi.fn(async (workWs: string, branch: string) => {
    await git(workWs, ["push", "origin", `${branch}:refs/heads/${branch}`]);
  });
  const makeContext = (overrides: Partial<FixerContext> = {}): FixerContext => ({
    target,
    ws,
    policy: defaultPolicy([]),
    store,
    github: { pushBranch, createIssue },
    log,
    ...overrides,
  });
  return { ws, bare, store, log, createIssue, pushBranch, makeContext };
}

function makeJob(
  id = "a1b2c3d4e5f6",
  overrides: Partial<Job> = {},
  findingOverrides: Partial<Finding> = {},
): Job {
  const finding: Finding = {
    source: "sonar",
    rule: "typescript:S5332",
    path: "src/app.ts",
    line: 1,
    hash: "h1",
    message: "Use HTTPS",
    severity: "MEDIUM",
    tags: [],
    ...findingOverrides,
  };
  return {
    id,
    targetId: "ufo",
    finding,
    state: "TRIAGED",
    attempts: 0,
    history: [],
    ...overrides,
  };
}

function tirionResult(overrides: Partial<TirionResult> = {}): TirionResult {
  return {
    ok: true,
    summary: "fixed the issue",
    changedFiles: ["src/app.ts"],
    linesChanged: 1,
    tirionExit: 0,
    outcome: "completed",
    logPath: "runs/tirion/job.json",
    permissions: [],
    ...overrides,
  };
}

describe("fixer", () => {
  it("fixes, commits, pushes, patches attempts and logs steps", async () => {
    const repo = await setupRepo();
    const job = makeJob();
    repo.store.upsertJobs([job]);
    const calls: TirionOptions[] = [];
    const tirion = vi.fn(async (options: TirionOptions) => {
      calls.push(options);
      writeFileSync(join(options.workspace, "src", "app.ts"), "export const value = 2;\n", "utf8");
      return tirionResult();
    });

    const result = await fix(
      job,
      repo.makeContext({
        tirion,
        log: { log: repo.log },
        baselineFailures: ["existing flaky test"],
      }),
    );

    expect(result).toMatchObject({
      ok: true,
      summary: "fixed the issue",
      changedFiles: ["src/app.ts"],
      linesChanged: 1,
      attempts: 1,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.task).toContain(
      'Fix SonarQube issue `typescript:S5332` at `src/app.ts:1`: "Use HTTPS".',
    );
    expect(calls[0]?.task).toContain("Add or update a test that proves the fix.");
    expect(calls[0]?.task).toContain(
      "This workspace has no runnable test command: do not install dependencies and do not try to run tests. Keep the change minimal and obviously behaviour-preserving.",
    );
    expect(calls[0]?.task).not.toContain("Run `");
    expect(calls[0]?.task ?? "").not.toContain("Previous attempt failed");
    const saved = repo.store.load().jobs.find((candidate) => candidate.id === job.id);
    expect(saved?.state).toBe("FIXING");
    expect(saved?.attempts).toBe(1);
    expect(saved?.branch).toBe(`tron/fix-${job.id}`);
    expect(repo.pushBranch).toHaveBeenCalledWith(repo.ws, `tron/fix-${job.id}`, target.repo);
    const message = await git(repo.ws, ["log", "-1", "--format=%B", "HEAD"]);
    expect(message).toContain(`fix(security): typescript:S5332 in src/app.ts [tron-job:${job.id}]`);
    const events = repo.log.mock.calls.map((call) => call[2]);
    expect(events).toContain("tirion.started");
    expect(events).toContain("tirion.finished");
    expect(events).toContain("fix.validated");
  });

  it("retries once with the previous failure in the task then succeeds", async () => {
    const repo = await setupRepo();
    const job = makeJob();
    repo.store.upsertJobs([job]);
    const calls: TirionOptions[] = [];
    const tirion = vi.fn(async (options: TirionOptions) => {
      calls.push(options);
      if (calls.length === 1) {
        return tirionResult({ ok: false, reason: "tests failed", summary: "" });
      }
      writeFileSync(join(options.workspace, "src", "app.ts"), "export const value = 3;\n", "utf8");
      return tirionResult({ summary: "second try" });
    });

    const result = await fix(job, repo.makeContext({ tirion }));

    expect(result.ok).toBe(true);
    expect(result.attempts).toBe(2);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.task).toContain("Previous attempt failed: tests failed");
    const rejected = repo.log.mock.calls.find((call) => call[2] === "fix.rejected");
    expect(rejected?.[3]).toMatchObject({ reason: "tests failed", attempt: 1 });
    expect(repo.store.load().jobs.find((candidate) => candidate.id === job.id)?.attempts).toBe(2);
  });

  it("marks FAILED and raises a tron-failed issue after two failures", async () => {
    const repo = await setupRepo();
    const job = makeJob();
    repo.store.upsertJobs([job]);
    let stateWhenIssueCreated: string | undefined;
    repo.createIssue.mockImplementation(async () => {
      stateWhenIssueCreated = repo.store
        .load()
        .jobs.find((candidate) => candidate.id === job.id)?.state;
      return { number: 7, state: "open", url: "https://example.test/7" };
    });
    const tirion = vi.fn(async () => tirionResult({ ok: false, reason: "still broken", summary: "" }));

    const result = await fix(job, repo.makeContext({ tirion }));

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("still broken");
    expect(result.attempts).toBe(2);
    expect(stateWhenIssueCreated).not.toBe("FAILED");
    const saved = repo.store.load().jobs.find((candidate) => candidate.id === job.id);
    expect(saved?.state).toBe("FAILED");
    expect(saved?.lastError).toBe("still broken");
    expect(saved?.attempts).toBe(2);
    expect(saved?.issueNumber).toBe(7);
    expect(repo.pushBranch).not.toHaveBeenCalled();
    expect(repo.createIssue).toHaveBeenCalledTimes(1);
    const [repoName, input] = repo.createIssue.mock.calls[0] as [
      string,
      { title: string; body: string; labels: string[] },
    ];
    expect(repoName).toBe(target.repo);
    expect(input.title).toContain("typescript:S5332");
    expect(input.body).toContain(`tron-job:${job.id}`);
    expect(input.body).toContain("still broken");
    expect(input.labels).toEqual(["tron", "tron-failed"]);
  });

  it("rejects NO-GO paths and file count limits", async () => {
    const repo = await setupRepo();
    const job = makeJob();
    repo.store.upsertJobs([job]);
    const results = [
      tirionResult({ changedFiles: ["src/auth/login.ts"], linesChanged: 1 }),
      tirionResult({ changedFiles: ["a.ts", "b.ts", "c.ts", "d.ts"], linesChanged: 1 }),
    ];
    const tirion = vi.fn(async () => results.shift() ?? results[0]!);

    const result = await fix(job, repo.makeContext({ tirion }));

    expect(result.ok).toBe(false);
    expect(result.attempts).toBe(2);
    const rejected = repo.log.mock.calls
      .filter((call) => call[2] === "fix.rejected")
      .map((call) => (call[3] as { reason: string }).reason);
    expect(rejected[0]).toContain("NO-GO");
    expect(rejected[1]).toContain("files");
    expect(repo.store.load().jobs.find((candidate) => candidate.id === job.id)?.state).toBe("FAILED");
  });

  it("handles tirion exceptions, empty diffs and line limits", async () => {
    const repo = await setupRepo();
    const job = makeJob();
    repo.store.upsertJobs([job]);
    let call = 0;
    const tirion = vi.fn(async () => {
      call += 1;
      if (call === 1) {
        throw new Error("spawn failed");
      }
      return tirionResult({ changedFiles: ["src/app.ts"], linesChanged: 61 });
    });

    const result = await fix(job, repo.makeContext({ tirion }));

    expect(result.ok).toBe(false);
    const rejected = repo.log.mock.calls
      .filter((callItem) => callItem[2] === "fix.rejected")
      .map((callItem) => (callItem[3] as { reason: string }).reason);
    expect(rejected[0]).toContain("spawn failed");
    expect(rejected[1]).toContain("lines");
  });

  it("rejects an empty change set and a failing test command", async () => {
    const repo = await setupRepo();
    const job = makeJob();
    repo.store.upsertJobs([job]);
    let call = 0;
    const tirion = vi.fn(async () => {
      call += 1;
      if (call === 1) {
        return tirionResult({ changedFiles: [], linesChanged: 0 });
      }
      return tirionResult();
    });

    const result = await fix(
      job,
      repo.makeContext({ tirion, testCommand: { pm: "npm", script: "bad script" } }),
    );

    expect(result.ok).toBe(false);
    const rejected = repo.log.mock.calls
      .filter((callItem) => callItem[2] === "fix.rejected")
      .map((callItem) => (callItem[3] as { reason: string }).reason);
    expect(rejected[0]).toContain("no changes");
    expect(rejected[1]).toContain("test command failed");
  });

  it("fails without running Tirion when attempts are exhausted", async () => {
    const repo = await setupRepo();
    const job = makeJob("cccccccccccc", {
      state: "GATING",
      attempts: 2,
      lastError: "prior error",
    });
    repo.store.upsertJobs([job]);
    const tirion = vi.fn(async () => tirionResult());

    const result = await fix(job, repo.makeContext({ tirion, log: undefined }));

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("prior error");
    expect(tirion).not.toHaveBeenCalled();
    expect(repo.createIssue).toHaveBeenCalledTimes(1);
    expect(repo.store.load().jobs.find((candidate) => candidate.id === job.id)?.state).toBe(
      "FAILED",
    );
  });

  it("uses injected workspace helpers, handles missing line and passes a test command", async () => {
    const repo = await setupRepo();
    writeFileSync(
      join(repo.ws, "package.json"),
      JSON.stringify({ scripts: { test: "node -e \"process.exit(0)\"" } }),
      "utf8",
    );
    const job = makeJob("dddddddddddd", {}, { line: undefined });
    repo.store.upsertJobs([job]);
    const workspace = {
      resetToDefault: vi.fn(async () => undefined),
      checkoutJobBranch: vi.fn(async () => undefined),
      diffStats: vi.fn(async () => ({ changedFiles: ["src/app.ts"], linesChanged: 1 })),
      commitAll: vi.fn(async () => undefined),
    };
    const calls: TirionOptions[] = [];
    const tirion = vi.fn(async (options: TirionOptions) => {
      calls.push(options);
      return tirionResult();
    });

    const fakePush = vi.fn(async () => undefined);
    const result = await fix(
      job,
      repo.makeContext({
        tirion,
        workspace,
        github: { pushBranch: fakePush, createIssue: repo.createIssue },
        testCommand: { pm: "npm", script: "test" },
        baselineFailures: ["flaky existing test"],
        runsDir: join(tmp!, "runs"),
      }),
    );

    expect(result.ok).toBe(true);
    expect(workspace.resetToDefault).toHaveBeenCalledWith(repo.ws, "main", {});
    expect(workspace.checkoutJobBranch).toHaveBeenCalledWith(
      repo.ws,
      `tron/fix-${job.id}`,
      "main",
      {},
    );
    expect(workspace.commitAll).toHaveBeenCalledTimes(1);
    expect(fakePush).toHaveBeenCalledWith(repo.ws, `tron/fix-${job.id}`, target.repo);
    expect(calls[0]?.task).toContain("`src/app.ts`");
    expect(calls[0]?.task).not.toContain("src/app.ts:undefined");
    expect(calls[0]?.task).toContain(
      "Run `npm run test` and make sure it passes (baseline failures: `flaky existing test`).",
    );
    expect(calls[0]?.runsDir).toBe(join(tmp!, "runs"));
  });

  it("rejects a test command that exits non-zero with output", async () => {
    const repo = await setupRepo();
    writeFileSync(
      join(repo.ws, "package.json"),
      JSON.stringify({ scripts: { test: "node -e \"process.stderr.write('boom'); process.exit(1)\"" } }),
      "utf8",
    );
    await git(repo.ws, ["add", "package.json"]);
    await git(repo.ws, [
      "-c",
      "user.name=Seed",
      "-c",
      "user.email=seed@example.com",
      "commit",
      "-m",
      "add test script",
    ]);
    await git(repo.ws, ["push", "origin", "main"]);
    const job = makeJob("eeeeeeeeeeee");
    repo.store.upsertJobs([job]);
    const tirion = vi.fn(async () => tirionResult());

    const result = await fix(job, repo.makeContext({ tirion, testCommand: { pm: "npm", script: "test" } }));

    expect(result.ok).toBe(false);
    const rejected = repo.log.mock.calls
      .filter((call) => call[2] === "fix.rejected")
      .map((call) => (call[3] as { reason: string }).reason);
    expect(rejected[0]).toContain("test command");
    expect(rejected[0]).toContain("boom");
  });

  it("resets and rechecks out the job branch before each retry attempt", async () => {
    const repo = await setupRepo();
    const job = makeJob("111111111111");
    repo.store.upsertJobs([job]);
    const workspace = {
      resetToDefault: vi.fn(async () => undefined),
      checkoutJobBranch: vi.fn(async () => undefined),
      diffStats: vi.fn(async () => ({ changedFiles: ["src/app.ts"], linesChanged: 1 })),
      commitAll: vi.fn(async () => undefined),
    };
    let call = 0;
    const tirion = vi.fn(async () => {
      call += 1;
      return call === 1
        ? tirionResult({ ok: false, reason: "try again", summary: "" })
        : tirionResult();
    });

    const result = await fix(
      job,
      repo.makeContext({
        tirion,
        workspace,
        github: { pushBranch: vi.fn(async () => undefined), createIssue: repo.createIssue },
      }),
    );

    expect(result.ok).toBe(true);
    expect(workspace.resetToDefault).toHaveBeenCalledTimes(2);
    expect(workspace.checkoutJobBranch).toHaveBeenCalledTimes(2);
    expect(workspace.resetToDefault.mock.invocationCallOrder[1]).toBeLessThan(
      tirion.mock.invocationCallOrder[1]!,
    );
    expect(workspace.checkoutJobBranch.mock.invocationCallOrder[1]).toBeLessThan(
      tirion.mock.invocationCallOrder[1]!,
    );
  });

  it("persists the attempt count before every Tirion call", async () => {
    const repo = await setupRepo();
    const job = makeJob("222222222222");
    repo.store.upsertJobs([job]);
    const workspace = {
      resetToDefault: vi.fn(async () => undefined),
      checkoutJobBranch: vi.fn(async () => undefined),
      diffStats: vi.fn(async () => ({ changedFiles: ["src/app.ts"], linesChanged: 1 })),
      commitAll: vi.fn(async () => undefined),
    };
    const observed: Array<{ attempts: number; state: string }> = [];
    let call = 0;
    const tirion = vi.fn(async () => {
      call += 1;
      const stored = repo.store.load().jobs.find((candidate) => candidate.id === job.id);
      observed.push({ attempts: stored?.attempts ?? -1, state: stored?.state ?? "missing" });
      return call === 1
        ? tirionResult({ ok: false, reason: "first fail", summary: "" })
        : tirionResult();
    });

    const result = await fix(
      job,
      repo.makeContext({
        tirion,
        workspace,
        github: { pushBranch: vi.fn(async () => undefined), createIssue: repo.createIssue },
      }),
    );

    expect(result.ok).toBe(true);
    expect(observed).toEqual([
      { attempts: 1, state: "FIXING" },
      { attempts: 2, state: "FIXING" },
    ]);
  });

  it("uses policy.testTimeoutMs for the test command", async () => {
    const repo = await setupRepo();
    writeFileSync(
      join(repo.ws, "package.json"),
      JSON.stringify({ scripts: { test: "node -e \"setTimeout(()=>{}, 5000)\"" } }),
      "utf8",
    );
    const job = makeJob("333333333333");
    repo.store.upsertJobs([job]);
    const workspace = {
      resetToDefault: vi.fn(async () => undefined),
      checkoutJobBranch: vi.fn(async () => undefined),
      diffStats: vi.fn(async () => ({ changedFiles: ["src/app.ts"], linesChanged: 1 })),
      commitAll: vi.fn(async () => undefined),
    };
    const tirion = vi.fn(async () => tirionResult());

    const result = await fix(
      job,
      repo.makeContext({
        tirion,
        workspace,
        github: { pushBranch: vi.fn(async () => undefined), createIssue: repo.createIssue },
        policy: { ...defaultPolicy([]), testTimeoutMs: 100 },
        testCommand: { pm: "npm", script: "test" },
      }),
    );

    expect(result.ok).toBe(false);
    const rejected = repo.log.mock.calls
      .filter((call) => call[2] === "fix.rejected")
      .map((call) => (call[3] as { reason: string }).reason);
    expect(rejected[0]).toContain("test command");
  });

  it("returns existing branch stats without running Tirion when already committed", async () => {
    const repo = await setupRepo();
    const job = makeJob();
    repo.store.upsertJobs([job]);
    const branch = `tron/fix-${job.id}`;
    await git(repo.ws, ["checkout", "-B", branch]);
    writeFileSync(join(repo.ws, "src", "app.ts"), "export const value = 9;\n", "utf8");
    await git(repo.ws, ["add", "."]);
    await git(repo.ws, [
      "-c",
      "user.name=Tron",
      "-c",
      "user.email=tron@users.noreply.github.com",
      "commit",
      "-m",
      `fix(security): typescript:S5332 in src/app.ts [tron-job:${job.id}]`,
    ]);
    await git(repo.ws, ["push", "origin", `${branch}:refs/heads/${branch}`]);
    await git(repo.ws, ["checkout", "-f", "main"]);
    const tirion = vi.fn(async () => tirionResult());

    const result = await fix(job, repo.makeContext({ tirion }));

    expect(result.ok).toBe(true);
    expect(result.alreadyDone).toBe(true);
    expect(result.changedFiles).toEqual(["src/app.ts"]);
    expect(result.linesChanged).toBeGreaterThan(0);
    expect(tirion).not.toHaveBeenCalled();
    const expectedIso = await git(repo.ws, ["log", "-1", "--format=%cI", `refs/remotes/origin/${branch}`]);
    expect(result.pushedAtIso).toBe(expectedIso);
    expect(await branchCommitIso(repo.ws, branch)).toBe(expectedIso);
    expect(await branchCommitIso(repo.ws, "tron/fix-missing")).toBeUndefined();
    const resumed = repo.log.mock.calls.find((call) => call[2] === "fix.resumed");
    expect(resumed).toBeDefined();
  });

  it("runs Tirion for a refix when gate feedback is provided even if a commit exists", async () => {
    const repo = await setupRepo();
    const job = makeJob("bbbbbbbbbbbb", { state: "GATING", attempts: 1 });
    repo.store.upsertJobs([job]);
    const branch = `tron/fix-${job.id}`;
    await git(repo.ws, ["checkout", "-B", branch]);
    writeFileSync(join(repo.ws, "src", "app.ts"), "export const value = 4;\n", "utf8");
    await git(repo.ws, ["add", "."]);
    await git(repo.ws, [
      "-c",
      "user.name=Tron",
      "-c",
      "user.email=tron@users.noreply.github.com",
      "commit",
      "-m",
      `fix(security): typescript:S5332 in src/app.ts [tron-job:${job.id}]`,
    ]);
    await git(repo.ws, ["push", "origin", `${branch}:refs/heads/${branch}`]);
    await git(repo.ws, ["checkout", "-f", "main"]);
    const calls: TirionOptions[] = [];
    const tirion = vi.fn(async (options: TirionOptions) => {
      calls.push(options);
      writeFileSync(join(options.workspace, "src", "app.ts"), "export const value = 5;\n", "utf8");
      return tirionResult({ summary: "gate fixes" });
    });

    const result = await fix(
      job,
      repo.makeContext({ tirion, gateFeedback: ["quality gate failed: coverage"] }),
    );

    expect(result.ok).toBe(true);
    expect(result.attempts).toBe(2);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.task).toContain(
      "Previous attempt failed: quality gate failed: coverage",
    );
    expect(repo.store.load().jobs.find((candidate) => candidate.id === job.id)?.state).toBe(
      "FIXING",
    );
  });

  it("logs Tirion permission records in tirion.finished", async () => {
    const repo = await setupRepo();
    const job = makeJob("666666666666");
    repo.store.upsertJobs([job]);
    const tirion = vi.fn(async (options: TirionOptions) => {
      writeFileSync(join(options.workspace, "src", "app.ts"), "export const value = 9;\n", "utf8");
      return tirionResult({
        permissions: ["permission: denied network", "permission: recorded write"],
      });
    });

    const result = await fix(job, repo.makeContext({ tirion }));

    expect(result.ok).toBe(true);
    const finished = repo.log.mock.calls.find((call) => call[2] === "tirion.finished");
    expect(finished?.[3]).toMatchObject({
      permissions: 2,
      permissionCount: 2,
      permissionText: ["permission: denied network", "permission: recorded write"],
    });
  });

  it("logs the permission count from the result JSON fallback", async () => {
    const repo = await setupRepo();
    const job = makeJob("777777777777");
    repo.store.upsertJobs([job]);
    const tirion = vi.fn(async (options: TirionOptions) => {
      writeFileSync(join(options.workspace, "src", "app.ts"), "export const value = 10;\n", "utf8");
      return tirionResult({ permissions: [], permissionCount: 4 });
    });

    await fix(job, repo.makeContext({ tirion }));

    const finished = repo.log.mock.calls.find((call) => call[2] === "tirion.finished");
    expect(finished?.[3]).toMatchObject({
      permissions: 4,
      permissionCount: 4,
      permissionText: [],
    });
  });

  it("writes AGENTS.md into the workspace and excludes it from diffStats", async () => {
    const repo = await setupRepo();
    const job = makeJob("444444444444");
    repo.store.upsertJobs([job]);
    const agentsMd = "# AGENTS.md\n\nFollow these instructions.\n";
    let agentsPresent = false;
    let excludeText = "";
    let stats: DiffStats | undefined;
    const tirion = vi.fn(async (options: TirionOptions) => {
      agentsPresent = existsSync(join(options.workspace, "AGENTS.md"));
      excludeText = readFileSync(join(options.workspace, ".git", "info", "exclude"), "utf8");
      writeFileSync(join(options.workspace, "src", "app.ts"), "export const value = 7;\n", "utf8");
      stats = await diffStats(options.workspace);
      return tirionResult();
    });

    const result = await fix(job, repo.makeContext({ tirion, agentsMd }));

    expect(result.ok).toBe(true);
    expect(agentsPresent).toBe(true);
    expect(excludeText.split(/\r?\n/).filter((line) => line.trim() === "AGENTS.md")).toHaveLength(1);
    expect(stats?.changedFiles).toContain("src/app.ts");
    expect(stats?.changedFiles).not.toContain("AGENTS.md");
    expect(stats?.linesChanged).toBe(2);
  });

  it("re-adds AGENTS.md after a retry reset without duplicating exclude entries", async () => {
    const repo = await setupRepo();
    const job = makeJob("555555555555");
    repo.store.upsertJobs([job]);
    const agentsMd = "# AGENTS.md\n\nRetry instructions.\n";
    let call = 0;
    let presentOnRetry = false;
    const tirion = vi.fn(async (options: TirionOptions) => {
      call += 1;
      if (call === 1) {
        return tirionResult({ ok: false, reason: "try again", summary: "" });
      }
      presentOnRetry = existsSync(join(options.workspace, "AGENTS.md"));
      writeFileSync(join(options.workspace, "src", "app.ts"), "export const value = 8;\n", "utf8");
      return tirionResult();
    });

    const result = await fix(job, repo.makeContext({ tirion, agentsMd }));

    expect(result.ok).toBe(true);
    expect(presentOnRetry).toBe(true);
    const exclude = readFileSync(join(repo.ws, ".git", "info", "exclude"), "utf8");
    expect(exclude.split(/\r?\n/).filter((line) => line.trim() === "AGENTS.md")).toHaveLength(1);
    const committedFiles = await git(repo.ws, ["show", "--name-only", "--format=", "HEAD"]);
    expect(committedFiles).toContain("src/app.ts");
    expect(committedFiles).not.toContain("AGENTS.md");
  });
});
