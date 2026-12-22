import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runAgent, type ModelProvider } from "@future-agi/omega-core";
import { z } from "zod";
import type { LogDetail, LogFn, Logger } from "../log/index.js";
import type { Store } from "../state/store.js";
import type { CreateIssueInput, GitHubClient } from "../tools/github.js";
import type { Action, Job, Policy, Target, TriageDecision } from "../types.js";
import { applyPolicy } from "./guardrails.js";

export type TriageModel = string | ModelProvider | { provider: ModelProvider };
export type TriageLog = LogFn | Logger;
export type TriageIssueCounter = Record<string, number> | Map<string, number>;

export interface TriageOptions {
  policy: Policy;
  ws: string;
  store: Store;
  github: Pick<GitHubClient, "createIssue">;
  model: TriageModel;
  log?: TriageLog;
  target?: Target;
  repo?: string;
  cwd?: string;
  /** Injectable per-target issue counter; reset or replace it for each cycle. */
  issueCounter?: TriageIssueCounter;
  counter?: TriageIssueCounter;
  cycleCounter?: TriageIssueCounter;
  issuesCreated?: TriageIssueCounter;
  issuesRaised?: TriageIssueCounter;
  issueCounts?: TriageIssueCounter;
  counters?: TriageIssueCounter;
}

const defaultIssueCounters = new WeakMap<object, Map<string, number>>();

function resolveIssueCounter(options: TriageOptions): TriageIssueCounter {
  const injected =
    options.issueCounter ??
    options.counter ??
    options.cycleCounter ??
    options.issuesCreated ??
    options.issuesRaised ??
    options.issueCounts ??
    options.counters;
  if (injected !== undefined) {
    return injected;
  }
  let counter = defaultIssueCounters.get(options.store);
  if (counter === undefined) {
    counter = new Map<string, number>();
    defaultIssueCounters.set(options.store, counter);
  }
  return counter;
}

function readIssueCount(counter: TriageIssueCounter, targetId: string): number {
  if (counter instanceof Map) {
    return counter.get(targetId) ?? 0;
  }
  return counter[targetId] ?? 0;
}

function writeIssueCount(counter: TriageIssueCounter, targetId: string, value: number): void {
  if (counter instanceof Map) {
    counter.set(targetId, value);
  } else {
    counter[targetId] = value;
  }
}

const verdictSchema = z.object({
  fixable: z.boolean(),
  reason: z.string(),
});

interface ModelVerdict {
  fixable: boolean;
  reason: string;
}

const TRIAGE_INSTRUCTIONS =
  "You triage security findings for a small autonomous code-fix agent. " +
  'Reply with only a JSON object of the form {"fixable": boolean, "reason": string}. ' +
  "fixable is true only when the finding can be fixed safely and without changing behaviour.";

function resolveLog(sink: TriageLog | undefined): LogFn {
  if (sink === undefined) {
    return () => undefined;
  }
  return typeof sink === "function" ? sink : sink.log;
}

function resolveModel(model: TriageModel): { name: string; provider?: ModelProvider } {
  if (typeof model === "string") {
    return { name: model };
  }
  if ("provider" in model) {
    return { name: model.provider.id, provider: model.provider };
  }
  return { name: model.id, provider: model };
}

function codeSnippet(ws: string, job: Job): string {
  const finding = job.finding;
  try {
    const contents = readFileSync(join(ws, finding.path), "utf8");
    const lines = contents.split(/\r?\n/);
    const focus = Math.max(1, finding.line ?? 1);
    const start = Math.max(1, focus - 15);
    const end = Math.min(lines.length, focus + 15);
    const numbered: string[] = [];
    for (let index = start; index <= end; index += 1) {
      numbered.push(`${index}: ${lines[index - 1] ?? ""}`);
    }
    return numbered.join("\n");
  } catch {
    return "(source file unavailable)";
  }
}

function buildPrompt(ws: string, job: Job, policy: Policy): string {
  const finding = job.finding;
  const location = finding.line !== undefined ? `${finding.path}:${finding.line}` : finding.path;
  const snippet = codeSnippet(ws, job);
  return [
    `Finding: ${finding.rule} at ${location}`,
    `Severity: ${finding.severity}`,
    `Message: ${finding.message}`,
    `Source: ${finding.source}`,
    "",
    "Code:",
    snippet,
    "",
    `Is this safely fixable in <= ${policy.maxLinesPerFix} lines without changing behaviour?`,
    'Answer JSON {"fixable": bool, "reason": string}.',
  ].join("\n");
}

async function askModel(model: TriageModel, prompt: string): Promise<string> {
  const resolved = resolveModel(model);
  const options = resolved.provider !== undefined ? { providers: [resolved.provider] } : undefined;
  const result = await runAgent(
    { name: "Triage", instructions: TRIAGE_INSTRUCTIONS, model: resolved.name },
    prompt,
    options,
  );
  return typeof result.content === "string" ? result.content : JSON.stringify(result.content);
}

function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("```")) {
    return trimmed;
  }
  const firstNewline = trimmed.indexOf("\n");
  if (firstNewline < 0) {
    return trimmed;
  }
  const body = trimmed.slice(firstNewline + 1);
  const closing = body.lastIndexOf("```");
  return (closing >= 0 ? body.slice(0, closing) : body).trim();
}

function parseVerdict(reply: string): ModelVerdict | null {
  try {
    const parsed: unknown = JSON.parse(stripCodeFence(reply));
    const validated = verdictSchema.safeParse(parsed);
    return validated.success ? validated.data : null;
  } catch {
    return null;
  }
}

async function askModelVerdict(model: TriageModel, prompt: string): Promise<ModelVerdict | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const reply = await askModel(model, prompt);
    const verdict = parseVerdict(reply);
    if (verdict !== null) {
      return verdict;
    }
  }
  return null;
}

function resolveRepo(job: Job, options: TriageOptions): string {
  const targetRepo = options.target?.repo;
  const repo = targetRepo !== undefined && targetRepo.length > 0 ? targetRepo : options.repo;
  if (repo === undefined || repo.length === 0) {
    throw new Error(
      `Triage requires options.target or options.repo for job ${job.id} (target ${job.targetId})`,
    );
  }
  return repo;
}

export function buildIssueInput(job: Job, reason: string): CreateIssueInput {
  const finding = job.finding;
  const location = finding.line !== undefined ? `${finding.path}:${finding.line}` : finding.path;
  const body = [
    `## ${finding.rule} in ${finding.path}`,
    "",
    `- **Rule:** \`${finding.rule}\``,
    `- **Location:** \`${location}\``,
    `- **Severity:** ${finding.severity}`,
    `- **Message:** ${finding.message.length > 0 ? finding.message : "(no message)"}`,
    "",
    "### Why it matters",
    `Tron found this ${finding.severity} security finding (${finding.rule}). Leaving it unfixed may expose the repository to a security regression, so it needs a human-reviewed change.`,
    "",
    "### Suggested fix",
    `Review ${location} and resolve ${finding.rule}. Triage reason: ${reason || "no reason given"}.`,
    "",
    `<!-- tron-job:${job.id} -->`,
  ].join("\n");
  return {
    title: `[Tron] ${finding.rule} in ${finding.path}`,
    body,
    labels: ["tron", "security"],
  };
}

export async function triage(job: Job, options: TriageOptions): Promise<Job> {
  const log = resolveLog(options.log);
  log("Triage", job.id, "triage.started", {
    rule: job.finding.rule,
    path: job.finding.path,
    severity: job.finding.severity,
  });

  const policyDecision = applyPolicy(options.policy, job.finding);
  let action: Action;
  let reason: string;
  let by: "policy" | "model";

  if (policyDecision.action !== "AUTO_FIX") {
    action = policyDecision.action;
    reason = policyDecision.reason;
    by = "policy";
  } else {
    const prompt = buildPrompt(options.ws, job, options.policy);
    const verdict = await askModelVerdict(options.model, prompt);
    if (verdict === null) {
      action = "RAISE_ISSUE";
      reason = "model reply invalid";
      by = "model";
    } else if (!verdict.fixable) {
      action = "RAISE_ISSUE";
      reason = verdict.reason;
      by = "model";
    } else {
      action = "AUTO_FIX";
      reason = verdict.reason;
      by = "model";
    }
  }

  const decision: TriageDecision = { action, reason, by };

  if (action === "RAISE_ISSUE") {
    const counter = resolveIssueCounter(options);
    const used = readIssueCount(counter, job.targetId);
    const limit = options.policy.raiseIssuePerCycle ?? 10;
    if (used >= limit) {
      log("Triage", job.id, "triage.deferred", {
        action,
        reason,
        by,
        targetId: job.targetId,
        issuesCreated: used,
        limit,
      });
      return job;
    }
  }

  const detail: LogDetail = { action, reason, by };
  log("Triage", job.id, "triage.decided", detail);

  if (action === "AUTO_FIX") {
    return options.store.transition(job.id, "TRIAGED", reason, { decision });
  }
  if (action === "NEEDS_HUMAN") {
    return options.store.transition(job.id, "NEEDS_HUMAN", reason, { decision });
  }

  const counter = resolveIssueCounter(options);
  const used = readIssueCount(counter, job.targetId);
  const repo = resolveRepo(job, options);
  const input = buildIssueInput(job, reason);
  const created = await options.github.createIssue(repo, input);
  writeIssueCount(counter, job.targetId, used + 1);
  log("Triage", job.id, "issue.created", {
    repo,
    issueNumber: created.number,
    rule: job.finding.rule,
    title: input.title,
  });
  return options.store.transition(job.id, "ISSUE_RAISED", reason, {
    decision,
    issueNumber: created.number,
  });
}
