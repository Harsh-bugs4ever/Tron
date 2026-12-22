import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { minimalEnv, run as execRun, runPackageScript } from "../tools/exec.js";
import type { LogDetail, LogFn, Logger } from "../log/index.js";
import type { Store } from "../state/store.js";
import type { CreateIssueInput, MarkerResult } from "../tools/github.js";
import {
  runTirion,
  type TirionOptions,
  type TirionResult,
} from "../tools/tirion-worker.js";
import {
  checkoutJobBranch,
  commitAll,
  diffStats,
  resetToDefault,
  type DiffStats,
  type WorkspaceOptions,
} from "../tools/workspace.js";
import type { Job, Policy, Target } from "../types.js";
import { matchesGlob } from "./guardrails.js";

export type FixerLog = LogFn | Logger;

export interface FixerWorkspaceHelpers {
  resetToDefault: typeof resetToDefault;
  checkoutJobBranch: typeof checkoutJobBranch;
  diffStats: typeof diffStats;
  commitAll: typeof commitAll;
}

export type TirionRunner = (options: TirionOptions) => Promise<TirionResult>;

export interface FixerGitHub {
  pushBranch(ws: string, branch: string, repo: string): Promise<void>;
  createIssue?(repo: string, input: CreateIssueInput): Promise<MarkerResult>;
}

export interface FixerContext {
  target: Target;
  ws: string;
  policy: Policy;
  store: Store;
  tirion?: TirionRunner;
  workspace?: Partial<FixerWorkspaceHelpers>;
  github: FixerGitHub;
  log?: FixerLog;
  testCommand?: { pm: string; script: string };
  baselineFailures?: string[];
  agentsMd?: string;
  gateFeedback?: string[];
  runsDir?: string;
  resetToDefault?: FixerWorkspaceHelpers["resetToDefault"];
  checkoutJobBranch?: FixerWorkspaceHelpers["checkoutJobBranch"];
  diffStats?: FixerWorkspaceHelpers["diffStats"];
  commitAll?: FixerWorkspaceHelpers["commitAll"];
}

export interface FixOutcome {
  ok: boolean;
  summary: string;
  changedFiles: string[];
  linesChanged: number;
  attempts: number;
  reason?: string;
  alreadyDone?: boolean;
  pushedAtIso?: string;
}

function resolveLog(sink: FixerLog | undefined): LogFn {
  if (sink === undefined) {
    return () => undefined;
  }
  return typeof sink === "function" ? sink : sink.log;
}

function resolveWorkspace(ctx: FixerContext): FixerWorkspaceHelpers {
  const helpers = ctx.workspace ?? ctx;
  return {
    resetToDefault: helpers.resetToDefault ?? resetToDefault,
    checkoutJobBranch: helpers.checkoutJobBranch ?? checkoutJobBranch,
    diffStats: helpers.diffStats ?? diffStats,
    commitAll: helpers.commitAll ?? commitAll,
  };
}

function buildTask(job: Job, ctx: FixerContext, failures: readonly string[]): string {
  const finding = job.finding;
  const location =
    finding.line !== undefined ? `${finding.path}:${finding.line}` : finding.path;
  const baseline =
    ctx.baselineFailures !== undefined && ctx.baselineFailures.length > 0
      ? ctx.baselineFailures.join(", ")
      : "none";
  const testInstruction =
    ctx.testCommand !== undefined
      ? `Run \`${ctx.testCommand.pm} run ${ctx.testCommand.script}\` and make sure it passes (baseline failures: \`${baseline}\`).`
      : "This workspace has no runnable test command: do not install dependencies and do not try to run tests. Keep the change minimal and obviously behaviour-preserving.";
  const noGo = ctx.policy.noGoPaths.join(", ");
  const task = `Fix SonarQube issue \`${finding.rule}\` at \`${location}\`: "${finding.message}". Follow AGENTS.md. Change as little as possible. Do not edit: \`${noGo}\`. Add or update a test that proves the fix. ${testInstruction} Do not commit.`;
  const allFailures = [...(ctx.gateFeedback ?? []), ...failures].filter(
    (item) => item.length > 0,
  );
  if (allFailures.length === 0) {
    return task;
  }
  return `${task}\n\nPrevious attempt failed: ${allFailures.join("; ")}`;
}

function validateTirionResult(result: TirionResult, policy: Policy): string | undefined {
  if (!result.ok) {
    return result.reason ?? "tirion failed";
  }
  if (result.changedFiles.length === 0) {
    return "tirion completed but made no changes";
  }
  if (result.changedFiles.length > policy.maxFilesPerFix) {
    return `changed ${String(result.changedFiles.length)} files, limit is ${String(policy.maxFilesPerFix)}`;
  }
  if (result.linesChanged > policy.maxLinesPerFix) {
    return `changed ${String(result.linesChanged)} lines, limit is ${String(policy.maxLinesPerFix)}`;
  }
  const blocked = result.changedFiles.find((file) =>
    policy.noGoPaths.some((pattern) => matchesGlob(file, pattern)),
  );
  if (blocked !== undefined) {
    return `changed NO-GO path ${blocked}`;
  }
  return undefined;
}

async function runTestCommand(ctx: FixerContext): Promise<string | undefined> {
  if (ctx.testCommand === undefined) {
    return undefined;
  }
  try {
    const result = await runPackageScript(ctx.testCommand.pm, ctx.testCommand.script, {
      cwd: ctx.ws,
      env: minimalEnv(),
      timeoutMs: ctx.policy.testTimeoutMs ?? 900_000,
    });
    if (result.exitCode === 0) {
      return undefined;
    }
    const detail = (result.stderr.trim() || result.stdout.trim()).slice(0, 500);
    return `test command "${ctx.testCommand.pm} run ${ctx.testCommand.script}" failed (exit ${String(result.exitCode)})${detail.length > 0 ? `: ${detail}` : ""}`;
  } catch (error) {
    return `test command failed: ${(error as Error).message}`;
  }
}

function ensureAgentsMd(ws: string, agentsMd: string | undefined): void {
  if (agentsMd === undefined) {
    return;
  }
  const agentsFile = join(ws, "AGENTS.md");
  if (existsSync(agentsFile)) {
    return;
  }
  writeFileSync(agentsFile, agentsMd, "utf8");
  const excludeFile = join(ws, ".git", "info", "exclude");
  mkdirSync(dirname(excludeFile), { recursive: true });
  const existing = existsSync(excludeFile) ? readFileSync(excludeFile, "utf8") : "";
  const entries = existing.split(/\r?\n/).map((line) => line.trim());
  if (entries.includes("AGENTS.md")) {
    return;
  }
  const separator = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  writeFileSync(excludeFile, `${existing}${separator}AGENTS.md\n`, "utf8");
}

async function gitOutput(
  ws: string,
  args: readonly string[],
): Promise<{ exitCode: number | null; stdout: string }> {
  try {
    const result = await execRun("git", args, {
      cwd: ws,
      env: minimalEnv(),
      timeoutMs: 30_000,
    });
    return { exitCode: result.exitCode, stdout: result.stdout };
  } catch {
    return { exitCode: null, stdout: "" };
  }
}

export async function branchCommitIso(ws: string, branch: string): Promise<string | undefined> {
  const result = await gitOutput(ws, [
    "log",
    "-1",
    "--format=%cI",
    `refs/remotes/origin/${branch}`,
  ]);
  if (result.exitCode !== 0) {
    return undefined;
  }
  const iso = result.stdout.trim();
  return iso.length > 0 ? iso : undefined;
}

async function hasCommittedFix(ws: string, branch: string, jobId: string): Promise<boolean> {
  const remoteRef = `refs/remotes/origin/${branch}`;
  const check = await gitOutput(ws, ["rev-parse", "--verify", "--quiet", remoteRef]);
  if (check.exitCode !== 0) {
    return false;
  }
  const message = await gitOutput(ws, ["log", "-1", "--format=%B", remoteRef]);
  return message.exitCode === 0 && message.stdout.includes(`[tron-job:${jobId}]`);
}

async function committedStats(
  ws: string,
  defaultBranch: string,
  helpers: FixerWorkspaceHelpers,
): Promise<DiffStats> {
  const base = `refs/remotes/origin/${defaultBranch}`;
  const names = await gitOutput(ws, ["diff", "--name-only", `${base}...HEAD`]);
  const numstat = await gitOutput(ws, ["diff", "--numstat", `${base}...HEAD`]);
  if (names.exitCode === 0) {
    const changedFiles = names.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    let linesChanged = 0;
    if (numstat.exitCode === 0) {
      for (const line of numstat.stdout.split(/\r?\n/)) {
        if (line.trim().length === 0) {
          continue;
        }
        const [added, deleted] = line.split("\t");
        if (added !== undefined && added !== "-") {
          linesChanged += Number(added);
        }
        if (deleted !== undefined && deleted !== "-") {
          linesChanged += Number(deleted);
        }
      }
    }
    return { changedFiles, linesChanged };
  }
  try {
    return await helpers.diffStats(ws);
  } catch {
    return { changedFiles: [], linesChanged: 0 };
  }
}

function buildFailureIssue(job: Job, reason: string): CreateIssueInput {
  const finding = job.finding;
  const location =
    finding.line !== undefined ? `${finding.path}:${finding.line}` : finding.path;
  const body = [
    `## Fix failed for ${finding.rule}`,
    "",
    `- **Rule:** \`${finding.rule}\``,
    `- **Location:** \`${location}\``,
    `- **Severity:** ${finding.severity}`,
    `- **Reason:** ${reason}`,
    "",
    `<!-- tron-job:${job.id} -->`,
  ].join("\n");
  return {
    title: `[Tron] Fix failed: ${finding.rule} in ${finding.path}`,
    body,
    labels: ["tron", "tron-failed"],
  };
}

async function failTerminal(
  job: Job,
  ctx: FixerContext,
  attempts: number,
  reason: string,
  log: LogFn,
  lastResult: TirionResult | undefined,
): Promise<FixOutcome> {
  let issueNumber: number | undefined;
  if (ctx.github.createIssue !== undefined) {
    const issue = await ctx.github.createIssue(ctx.target.repo, buildFailureIssue(job, reason));
    issueNumber = issue.number;
    log("Fixer", job.id, "issue.created", {
      repo: ctx.target.repo,
      issueNumber: issue.number,
      rule: job.finding.rule,
    });
  }
  const updated = ctx.store.transition(job.id, "FAILED", reason, {
    attempts,
    lastError: reason,
    ...(issueNumber !== undefined ? { issueNumber } : {}),
  });
  log("Fixer", job.id, "fix.failed", { attempts, reason });
  return {
    ok: false,
    summary: lastResult?.summary ?? "fix failed",
    changedFiles: lastResult?.changedFiles ?? [],
    linesChanged: lastResult?.linesChanged ?? 0,
    attempts: updated.attempts,
    reason,
  };
}

export async function fix(jobInput: Job, ctx: FixerContext): Promise<FixOutcome> {
  const log = resolveLog(ctx.log);
  const helpers = resolveWorkspace(ctx);
  const tirion = ctx.tirion ?? runTirion;
  const branch = `tron/fix-${jobInput.id}`;

  const stored = ctx.store.load().jobs.find((candidate) => candidate.id === jobInput.id);
  let job = stored ?? jobInput;
  if (job.state !== "FIXING") {
    job = ctx.store.transition(job.id, "FIXING", undefined, { branch });
  }

  const wsOptions: WorkspaceOptions = {};
  await helpers.resetToDefault(ctx.ws, ctx.target.defaultBranch, wsOptions);
  await helpers.checkoutJobBranch(ctx.ws, branch, ctx.target.defaultBranch, wsOptions);
  ensureAgentsMd(ctx.ws, ctx.agentsMd);

  const feedback = ctx.gateFeedback ?? [];
  if (feedback.length === 0 && (await hasCommittedFix(ctx.ws, branch, job.id))) {
    const stats = await committedStats(ctx.ws, ctx.target.defaultBranch, helpers);
    const resumedAttempts = Math.max(1, job.attempts);
    if (job.attempts < resumedAttempts) {
      job = ctx.store.transition(job.id, "FIXING", undefined, {
        attempts: resumedAttempts,
        branch,
      });
    }
    const pushedAtIso = await branchCommitIso(ctx.ws, branch);
    log("Fixer", job.id, "fix.resumed", {
      branch,
      changedFiles: stats.changedFiles.length,
      linesChanged: stats.linesChanged,
      ...(pushedAtIso !== undefined ? { pushedAtIso } : {}),
    });
    return {
      ok: true,
      summary: "fix already committed",
      changedFiles: stats.changedFiles,
      linesChanged: stats.linesChanged,
      attempts: resumedAttempts,
      alreadyDone: true,
      ...(pushedAtIso !== undefined ? { pushedAtIso } : {}),
    };
  }

  let attempts = job.attempts;
  if (attempts >= 2) {
    const reason =
      feedback.length > 0 ? feedback.join("; ") : job.lastError ?? "tirion attempts exhausted";
    return failTerminal(job, ctx, attempts, reason, log, undefined);
  }
  const failures: string[] = [];
  let lastResult: TirionResult | undefined;
  let firstAttempt = true;

  for (;;) {
    attempts += 1;
    job = ctx.store.transition(job.id, "FIXING", undefined, { attempts, branch });
    if (!firstAttempt) {
      await helpers.resetToDefault(ctx.ws, ctx.target.defaultBranch, wsOptions);
      await helpers.checkoutJobBranch(ctx.ws, branch, ctx.target.defaultBranch, wsOptions);
      ensureAgentsMd(ctx.ws, ctx.agentsMd);
    }
    firstAttempt = false;
    const task = buildTask(job, ctx, failures);
    log("Fixer", job.id, "tirion.started", { attempt: attempts, branch });
    let result: TirionResult;
    try {
      result = await tirion({
        jobId: job.id,
        workspace: ctx.ws,
        task,
        ...(ctx.runsDir !== undefined ? { runsDir: ctx.runsDir } : {}),
      });
    } catch (error) {
      result = {
        ok: false,
        summary: "",
        changedFiles: [],
        linesChanged: 0,
        tirionExit: -1,
        outcome: "error",
        logPath: "",
        permissions: [],
        permissionCount: 0,
        reason: `tirion failed to run: ${(error as Error).message}`,
      };
    }
    lastResult = result;
    const permissions = result.permissions ?? [];
    const permissionCount = result.permissionCount ?? permissions.length;
    const finishedDetail: LogDetail = {
      attempt: attempts,
      ok: result.ok,
      changedFiles: result.changedFiles.length,
      linesChanged: result.linesChanged,
      exit: result.tirionExit,
      outcome: result.outcome,
      permissions: permissionCount,
      permissionCount,
      permissionText: permissions,
      permissionLines: permissions,
    };
    if (result.reason !== undefined) {
      finishedDetail.reason = result.reason;
    }
    log("Fixer", job.id, "tirion.finished", finishedDetail);

    let failure = validateTirionResult(result, ctx.policy);
    if (failure === undefined) {
      failure = await runTestCommand(ctx);
    }

    if (failure === undefined) {
      const message = `fix(security): ${job.finding.rule} in ${job.finding.path} [tron-job:${job.id}]`;
      await helpers.commitAll(ctx.ws, message);
      await ctx.github.pushBranch(ctx.ws, branch, ctx.target.repo);
      const pushedAtIso = new Date().toISOString();
      log("Fixer", job.id, "fix.validated", {
        attempts,
        changedFiles: result.changedFiles,
        linesChanged: result.linesChanged,
      });
      return {
        ok: true,
        summary: result.summary,
        changedFiles: result.changedFiles,
        linesChanged: result.linesChanged,
        attempts,
        pushedAtIso,
      };
    }

    failures.push(failure);
    log("Fixer", job.id, "fix.rejected", {
      attempt: attempts,
      reason: failure,
      changedFiles: result.changedFiles,
      linesChanged: result.linesChanged,
    });

    if (attempts >= 2) {
      return failTerminal(job, ctx, attempts, failure, log, lastResult);
    }
  }
}
