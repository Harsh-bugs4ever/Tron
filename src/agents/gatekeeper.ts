import type { LogDetail, LogFn, Logger } from "../log/index.js";
import type { Store } from "../state/store.js";
import { defaultSleep, type SleepFn } from "../tools/http.js";
import type {
  CheckRunsState,
  CreatePrInput,
  GitHubClient,
  MarkerResult,
  PrInfo,
} from "../tools/github.js";
import {
  waitForGate as sonarWaitForGate,
  type GateStatus,
  type SonarClient,
  type SonarConfig,
  type WaitForGateOptions,
} from "../tools/sonar.js";
import type { Job, Target } from "../types.js";

export type GatekeeperLog = LogFn | Logger;

export interface GatekeeperGitHub {
  createPr(repo: string, input: CreatePrInput): Promise<MarkerResult>;
  getPr(repo: string, number: number): Promise<PrInfo>;
  checkRuns(repo: string, sha: string): Promise<CheckRunsState>;
  mergePr(
    repo: string,
    number: number,
    sha: string,
    gate: GateStatus,
  ): Promise<{ merged: boolean }>;
  addLabels(repo: string, number: number, labels: string[]): Promise<void>;
}

export type GatekeeperSonar = Pick<SonarClient, "waitForGate"> | SonarConfig;

export interface GatekeeperContext {
  target: Target;
  store: Store;
  github: GatekeeperGitHub;
  sonar: GatekeeperSonar;
  log?: GatekeeperLog;
  pushedAtIso: string;
  timeoutMs?: number;
  summary?: string;
  now?: () => number;
  sleep?: SleepFn;
}

export interface GateOutcome {
  passed: boolean;
  status: GateStatus["status"];
  ci: CheckRunsState;
  reasons: string[];
  prNumber: number;
  headSha: string;
}

function resolveLog(sink: GatekeeperLog | undefined): LogFn {
  if (sink === undefined) {
    return () => undefined;
  }
  return typeof sink === "function" ? sink : sink.log;
}

function hasWaitForGate(
  sonar: GatekeeperSonar,
): sonar is Pick<SonarClient, "waitForGate"> {
  return typeof (sonar as { waitForGate?: unknown }).waitForGate === "function";
}

async function waitGate(
  sonar: GatekeeperSonar,
  projectKey: string,
  prNumber: number,
  options: WaitForGateOptions,
): Promise<GateStatus> {
  if (hasWaitForGate(sonar)) {
    return sonar.waitForGate(projectKey, prNumber, options);
  }
  return sonarWaitForGate(sonar, projectKey, prNumber, options);
}

function buildPrBody(job: Job, summary: string): string {
  const finding = job.finding;
  const location =
    finding.line !== undefined ? `${finding.path}:${finding.line}` : finding.path;
  return [
    `## ${finding.rule} in ${finding.path}`,
    "",
    `- **Rule:** \`${finding.rule}\``,
    `- **Location:** \`${location}\``,
    `- **Severity:** ${finding.severity}`,
    `- **Message:** ${finding.message.length > 0 ? finding.message : "(no message)"}`,
    "",
    "### Tirion summary",
    summary.length > 0 ? summary : "Automated security fix by Tron.",
    "",
    `<!-- tron-job:${job.id} -->`,
  ].join("\n");
}

export async function gate(jobInput: Job, ctx: GatekeeperContext): Promise<GateOutcome> {
  const log = resolveLog(ctx.log);
  const repo = ctx.target.repo;
  const branch = `tron/fix-${jobInput.id}`;
  const summary =
    ctx.summary ?? (jobInput.lastError !== undefined ? jobInput.lastError : "");
  const prInput: CreatePrInput = {
    head: branch,
    base: ctx.target.defaultBranch,
    title: `fix(security): ${jobInput.finding.rule} in ${jobInput.finding.path}`,
    body: buildPrBody(jobInput, summary),
  };

  const currentJob = ctx.store.load().jobs.find((candidate) => candidate.id === jobInput.id);
  const currentState = currentJob?.state ?? jobInput.state;
  const pr = await ctx.github.createPr(repo, prInput);
  if (currentState !== "GATING") {
    ctx.store.transition(jobInput.id, "GATING", undefined, { prNumber: pr.number });
  }

  const now = ctx.now ?? Date.now;
  const sleep = ctx.sleep ?? defaultSleep;
  const timeoutMs = ctx.timeoutMs ?? 20 * 60 * 1000;
  const deadline = now() + timeoutMs;

  const gateResult = await waitGate(ctx.sonar, ctx.target.sonarProjectKey, pr.number, {
    sinceIso: ctx.pushedAtIso,
    ...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
  });

  const prInfo = await ctx.github.getPr(repo, pr.number);
  const headSha = prInfo.headSha;
  log("Gatekeeper", jobInput.id, "gate.waiting", {
    prNumber: pr.number,
    headSha,
    gateStatus: gateResult.status,
  });

  const delays = [10_000, 20_000, 40_000, 60_000] as const;
  let checks: CheckRunsState = await ctx.github.checkRuns(repo, headSha);
  let attempt = 0;
  while (checks === "pending") {
    const remaining = deadline - now();
    if (remaining <= 0) {
      break;
    }
    const delay = delays[Math.min(attempt, delays.length - 1)]!;
    await sleep(Math.min(delay, remaining));
    attempt += 1;
    checks = await ctx.github.checkRuns(repo, headSha);
    if (checks === "pending" && now() >= deadline) {
      break;
    }
  }

  const passed = gateResult.status === "OK" && (checks === "green" || checks === "none");
  const reasons: string[] = [];
  if (!passed) {
    reasons.push(...(gateResult.failing ?? []));
    if (gateResult.reason !== undefined && gateResult.reason.length > 0) {
      reasons.push(gateResult.reason);
    }
    if (gateResult.status !== "OK") {
      reasons.push(`quality gate status ${gateResult.status}`);
    }
    reasons.push(`checks ${checks}`);
  }

  const resultDetail: LogDetail = {
    passed,
    gateStatus: gateResult.status,
    checks,
    prNumber: pr.number,
  };
  if (reasons.length > 0) {
    resultDetail.reasons = reasons;
  }
  log("Gatekeeper", jobInput.id, "gate.result", resultDetail);

  if (!passed) {
    return {
      passed: false,
      status: gateResult.status,
      ci: checks,
      reasons,
      prNumber: pr.number,
      headSha,
    };
  }

  if (ctx.target.autoMerge) {
    await ctx.github.mergePr(repo, pr.number, headSha, gateResult);
    log("Gatekeeper", jobInput.id, "pr.merged", { prNumber: pr.number, headSha });
    ctx.store.transition(jobInput.id, "MERGED", undefined, { prNumber: pr.number });
  } else {
    await ctx.github.addLabels(repo, pr.number, ["tron-ready"]);
    ctx.store.transition(jobInput.id, "READY", undefined, { prNumber: pr.number });
  }

  return {
    passed: true,
    status: gateResult.status,
    ci: checks,
    reasons: [],
    prNumber: pr.number,
    headSha,
  };
}

// Keep the GitHubClient type available for consumers constructing context objects.
export type GatekeeperClient = Pick<
  GitHubClient,
  "createPr" | "getPr" | "checkRuns" | "mergePr" | "addLabels"
>;
