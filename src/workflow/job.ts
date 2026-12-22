import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunOutput,
  type AgentWorkflowStreamEvent,
  type JsonValue,
  type ToolDefinition,
} from "@future-agi/omega-core";
import type { FixerContext, FixerLog, TirionRunner, FixOutcome } from "../agents/fixer.js";
import { branchCommitIso, fix } from "../agents/fixer.js";
import {
  gate,
  type GatekeeperContext,
  type GatekeeperGitHub,
  type GatekeeperSonar,
  type GateOutcome,
} from "../agents/gatekeeper.js";
import type { LogDetail, LogFn, Logger } from "../log/index.js";
import type { Store } from "../state/store.js";
import type { SleepFn } from "../tools/http.js";
import type {
  CheckRunsState,
  CommentResult,
  CreateIssueInput,
  CreatePrInput,
  MarkerResult,
  PrInfo,
} from "../tools/github.js";
import type { GateStatus } from "../tools/sonar.js";
import { TERMINAL, type Job } from "../types.js";

export type JobWorkflowLog = FixerLog;

export interface JobWorkflowGitHub {
  pushBranch(ws: string, branch: string, repo: string): Promise<void>;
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
  createIssue?(repo: string, input: CreateIssueInput): Promise<MarkerResult>;
  commentOnce?(
    repo: string,
    number: number,
    body: string,
    marker: string,
  ): Promise<CommentResult>;
}

export interface JobWorkflowContext
  extends Omit<FixerContext, "github" | "gateFeedback"> {
  github: JobWorkflowGitHub;
  sonar: GatekeeperSonar;
  pushedAtIso?: string;
  timeoutMs?: number;
  now?: () => number;
  sleep?: SleepFn;
  summary?: string;
}

export interface WorkflowShared {
  lastFix?: FixOutcome;
  lastGate?: GateOutcome;
  refixRan: boolean;
}

const JOB_ID_SCHEMA = {
  type: "object",
  properties: { jobId: { type: "string" } },
  required: ["jobId"],
  additionalProperties: false,
};

function resolveLog(sink: JobWorkflowLog | undefined): LogFn {
  if (sink === undefined) {
    return () => undefined;
  }
  return typeof sink === "function" ? sink : sink.log;
}

function loadJob(store: Store, jobId: unknown): Job {
  const id = typeof jobId === "string" ? jobId : "";
  const job = store.load().jobs.find((candidate) => candidate.id === id);
  if (job === undefined) {
    throw new Error(`Unknown job: ${id}`);
  }
  return job;
}

function asJobId(input: unknown): unknown {
  return (input as { jobId?: unknown }).jobId;
}

function makeFixerContext(
  ctx: JobWorkflowContext,
  gateFeedback?: string[],
): FixerContext {
  return {
    target: ctx.target,
    ws: ctx.ws,
    policy: ctx.policy,
    store: ctx.store,
    github: ctx.github,
    tirion: ctx.tirion,
    workspace: ctx.workspace,
    log: ctx.log,
    testCommand: ctx.testCommand,
    baselineFailures: ctx.baselineFailures,
    agentsMd: ctx.agentsMd,
    gateFeedback,
    runsDir: ctx.runsDir,
    resetToDefault: ctx.resetToDefault,
    checkoutJobBranch: ctx.checkoutJobBranch,
    diffStats: ctx.diffStats,
    commitAll: ctx.commitAll,
  };
}

async function makeGateContext(
  ctx: JobWorkflowContext,
  shared: WorkflowShared,
  summary: string | undefined,
  jobId: string,
): Promise<GatekeeperContext> {
  let pushedAtIso = shared.lastFix?.pushedAtIso ?? ctx.pushedAtIso;
  if (pushedAtIso === undefined) {
    pushedAtIso =
      (await branchCommitIso(ctx.ws, `tron/fix-${jobId}`)) ?? new Date().toISOString();
  }
  return {
    target: ctx.target,
    store: ctx.store,
    github: ctx.github as GatekeeperGitHub,
    sonar: ctx.sonar,
    pushedAtIso,
    log: ctx.log,
    timeoutMs: ctx.timeoutMs,
    summary: summary ?? ctx.summary,
    now: ctx.now,
    sleep: ctx.sleep,
  };
}

async function failAfterGate(
  job: Job,
  ctx: JobWorkflowContext,
  outcome: GateOutcome,
): Promise<void> {
  const log = resolveLog(ctx.log);
  const reasonText = outcome.reasons.join("; ");
  const prNumber = outcome.prNumber;
  let issueNumber: number | undefined;
  if (ctx.github.createIssue !== undefined) {
    const body = [
      `## Gate failed for ${job.finding.rule} in ${job.finding.path}`,
      "",
      `- **Rule:** \`${job.finding.rule}\``,
      `- **PR:** #${String(prNumber)}`,
      `- **Reasons:** ${reasonText}`,
      "",
      `<!-- tron-job:${job.id} -->`,
    ].join("\n");
    const issue = await ctx.github.createIssue(ctx.target.repo, {
      title: `[Tron] Gate failed: ${job.finding.rule} in ${job.finding.path}`,
      body,
      labels: ["tron", "tron-failed"],
    });
    issueNumber = issue.number;
    log("Gatekeeper", job.id, "issue.created", {
      repo: ctx.target.repo,
      issueNumber: issue.number,
      rule: job.finding.rule,
    });
  }
  if (ctx.github.commentOnce !== undefined) {
    const marker = `tron-gate:${job.id}`;
    const body = [
      "### Tron gate failed",
      "",
      ...outcome.reasons.map((reason) => `- ${reason}`),
      "",
      "The PR is left open and unmerged for human review.",
      "",
      `<!-- ${marker} -->`,
    ].join("\n");
    await ctx.github.commentOnce(ctx.target.repo, prNumber, body, marker);
  }
  ctx.store.transition(job.id, "FAILED", reasonText, {
    lastError: reasonText,
    prNumber,
    ...(issueNumber !== undefined ? { issueNumber } : {}),
  });
  log("Gatekeeper", job.id, "gate.failed", {
    prNumber,
    reasons: outcome.reasons,
  });
}

export function buildJobWorkflow(
  ctx: JobWorkflowContext,
  shared: WorkflowShared = { refixRan: false },
) {
  const fixTool = tool({
    name: "fix",
    description: "Run the Fixer for a job.",
    inputSchema: JOB_ID_SCHEMA,
    execute: async (input) => {
      const current = loadJob(ctx.store, asJobId(input));
      if (TERMINAL.includes(current.state)) {
        return { ok: false, skipped: true, reason: `job is ${current.state}` } as unknown as JsonValue;
      }
      const outcome = await fix(current, makeFixerContext(ctx));
      shared.lastFix = outcome;
      return outcome as unknown as JsonValue;
    },
  });

  const gateTool = tool({
    name: "gate",
    description: "Run the Gatekeeper for a job.",
    inputSchema: JOB_ID_SCHEMA,
    execute: async (input) => {
      const current = loadJob(ctx.store, asJobId(input));
      if (TERMINAL.includes(current.state)) {
        return {
          passed: false,
          status: "NONE",
          ci: "none",
          reasons: [],
          skipped: true,
        } as unknown as JsonValue;
      }
      const outcome = await gate(
        current,
        await makeGateContext(ctx, shared, shared.lastFix?.summary, current.id),
      );
      shared.lastGate = outcome;
      return outcome as unknown as JsonValue;
    },
  });

  const refixTool = tool({
    name: "refix",
    description: "Retry the Fixer with gate feedback after a failed gate.",
    inputSchema: JOB_ID_SCHEMA,
    execute: async (input) => {
      const current = loadJob(ctx.store, asJobId(input));
      if (TERMINAL.includes(current.state)) {
        return { ok: true, skipped: true, reason: `job is ${current.state}` } as unknown as JsonValue;
      }
      const previousGateFailed =
        shared.lastGate !== undefined
          ? !shared.lastGate.passed
          : current.state === "GATING";
      if (!previousGateFailed) {
        return { ok: true, skipped: true, reason: "no refix needed" } as unknown as JsonValue;
      }
      if (current.attempts >= 2) {
        const outcome: GateOutcome =
          shared.lastGate !== undefined && !shared.lastGate.passed
            ? shared.lastGate
            : {
                passed: false,
                status: "NONE",
                ci: "pending",
                reasons:
                  current.lastError !== undefined && current.lastError.length > 0
                    ? [current.lastError]
                    : ["quality gate or CI checks failed"],
                prNumber: current.prNumber ?? 0,
                headSha: "",
              };
        await failAfterGate(current, ctx, outcome);
        return { ok: false, skipped: true, failed: true, reason: "attempts exhausted" } as unknown as JsonValue;
      }
      const feedback =
        shared.lastGate !== undefined && shared.lastGate.reasons.length > 0
          ? shared.lastGate.reasons
          : current.lastError !== undefined && current.lastError.length > 0
            ? [current.lastError]
            : ["quality gate or CI checks failed"];
      shared.refixRan = true;
      const outcome = await fix(current, makeFixerContext(ctx, feedback));
      shared.lastFix = outcome;
      return outcome as unknown as JsonValue;
    },
  });

  const regateTool = tool({
    name: "regate",
    description: "Run the Gatekeeper again after a refix.",
    inputSchema: JOB_ID_SCHEMA,
    execute: async (input) => {
      const current = loadJob(ctx.store, asJobId(input));
      if (TERMINAL.includes(current.state)) {
        return { passed: false, skipped: true, reason: `job is ${current.state}` } as unknown as JsonValue;
      }
      const shouldRegate =
        shared.refixRan ||
        current.state === "GATING" ||
        (current.state === "FIXING" && current.attempts >= 2);
      if (!shouldRegate) {
        return { passed: false, skipped: true, reason: "no regate needed" } as unknown as JsonValue;
      }
      const outcome = await gate(
        current,
        await makeGateContext(ctx, shared, shared.lastFix?.summary, current.id),
      );
      shared.lastGate = outcome;
      if (!outcome.passed) {
        await failAfterGate(current, ctx, outcome);
      }
      return outcome as unknown as JsonValue;
    },
  });

  return defineWorkflow({
    id: "tron-job",
    name: "Tron job",
    steps: [
      inputStep("input"),
      toolStep("fix", fixTool, { arguments: { jobId: "{{input.jobId}}" } }),
      toolStep("gate", gateTool, { arguments: { jobId: "{{input.jobId}}" } }),
      toolStep("refix", refixTool, { arguments: { jobId: "{{input.jobId}}" } }),
      toolStep("regate", regateTool, { arguments: { jobId: "{{input.jobId}}" } }),
      outputStep("output"),
    ],
  });
}

function createRunner(
  tools: readonly ToolDefinition[],
  onEvent: (event: AgentWorkflowStreamEvent) => Promise<void>,
): AgentWorkflowRunner {
  const registry = new ToolRegistry({ validateInput: true });
  for (const definition of tools) {
    registry.register(definition);
  }
  const runtime = new OmegaRuntime({ tools: registry });
  return new AgentWorkflowRunner({ runtime, journal: false, onEvent });
}

export async function runJob(
  job: Job,
  ctx: JobWorkflowContext,
): Promise<AgentWorkflowRunOutput> {
  const log = resolveLog(ctx.log);
  const shared: WorkflowShared = { refixRan: false };
  const { workflow, tools } = buildJobWorkflow(ctx, shared);
  const onEvent = async (event: AgentWorkflowStreamEvent): Promise<void> => {
    if (event.kind === "workflow.checkpointed" && event.checkpoint !== undefined) {
      await Promise.resolve(
        ctx.store.saveCheckpoint(job.id, {
          workflowRunId: event.workflowRunId,
          checkpoint: event.checkpoint,
        }),
      );
    }
  };
  const runner = createRunner(tools, onEvent);
  const saved = ctx.store.loadCheckpoint<{
    workflowRunId?: string;
    checkpoint?: AgentWorkflowCheckpoint;
  }>(job.id);
  const input = { input: { jobId: job.id } };
  let output: AgentWorkflowRunOutput;
  if (saved !== null) {
    const checkpoint =
      saved.checkpoint ?? (saved as unknown as AgentWorkflowCheckpoint);
    output = await runner.resume(workflow, input, { checkpoint });
  } else {
    output = await runner.run(workflow, input);
  }
  if (output.status !== "succeeded") {
    const failedStep =
      output.steps.find((step) => step.status === "failed") ??
      output.steps.find((step) => step.error !== undefined);
    const stepId = failedStep?.nodeId ?? "unknown";
    const message =
      failedStep?.error ??
      output.statusReason ??
      `workflow ended with status ${output.status}`;
    const detail: LogDetail = {
      step: stepId,
      stepId,
      failedStep: stepId,
      error: message,
      message,
      status: output.status,
    };
    log("NightShift", job.id, "error", detail);
    throw new Error(message);
  }
  const finalJob = ctx.store.load().jobs.find((candidate) => candidate.id === job.id);
  if (finalJob !== undefined && TERMINAL.includes(finalJob.state)) {
    ctx.store.clearCheckpoint(job.id);
  }
  return output;
}

// Keep the log detail type available for consumers extending workflow events.
export type JobWorkflowLogDetail = LogDetail;
export type JobWorkflowLogger = Logger;
export type JobWorkflowTirionRunner = TirionRunner;
