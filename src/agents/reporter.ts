import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runAgent, type ModelProvider } from "@future-agi/omega-core";
import type { LogFn, Logger } from "../log/index.js";
import type { CreateIssueInput, MarkerResult } from "../tools/github.js";
import type { Job, RunState, Target } from "../types.js";

export type ReporterModel = string | ModelProvider | { provider: ModelProvider };
export type ReporterLog = LogFn | Logger;

export interface ReportLogRecord {
  ts?: string;
  agent?: string;
  jobId?: string | null;
  event?: string;
  detail?: Record<string, unknown>;
}

export type ReportLogLine = string | ReportLogRecord;

export interface ReportState {
  run: RunState | null;
  jobs: Job[];
}

export interface ReportCounts {
  found: number;
  fixed: number;
  issuesRaised: number;
  needsYou: number;
  failed: number;
}

export type ReportPrState = { state: string; merged: boolean };

export interface ReportOptions {
  targets?: readonly Target[];
  repos?: Record<string, string>;
  handover?: string;
  date?: string;
  now?: number;
  maxProblems?: number;
  prStates?: Record<number, ReportPrState>;
}

export interface WriteReportOptions extends ReportOptions {
  dir?: string;
  log?: ReporterLog;
  logger?: ReporterLog;
  model?: ReporterModel;
}

export interface WrittenReport {
  date: string;
  path: string;
  content: string;
  counts: ReportCounts;
}

export interface ReportGitHub {
  findByMarker?(
    repo: string,
    kind: "pr" | "issue",
    marker: string,
  ): Promise<MarkerResult | null>;
  createIssue(repo: string, input: CreateIssueInput): Promise<MarkerResult>;
  updateIssueBody(repo: string, number: number, body: string): Promise<void>;
}

export interface PostReportOptions {
  github: ReportGitHub;
  reportRepo?: string;
  log?: ReporterLog;
  logger?: ReporterLog;
  root?: string;
  cwd?: string;
  dir?: string;
}

export interface PostedReport {
  number: number;
  url: string;
  created: boolean;
  updated: boolean;
}

export const FALLBACK_HANDOVER =
  "Tron finished this cycle; review the jobs table for anything that needs a human.";
export const MAX_HANDOVER_WORDS = 40;

const REPORTER_INSTRUCTIONS =
  "You write one short handover line for a morning security-fix report. " +
  "Reply with plain text only, no markdown, at most 40 words.";

function resolveLog(sink: ReporterLog | undefined): LogFn {
  if (sink === undefined) {
    return () => undefined;
  }
  return typeof sink === "function" ? sink : sink.log;
}

function resolveModel(model: ReporterModel): { name: string; provider?: ModelProvider } {
  if (typeof model === "string") {
    return { name: model };
  }
  if ("provider" in model) {
    return { name: model.provider.id, provider: model.provider };
  }
  return { name: model.id, provider: model };
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export function formatLocalDate(input: Date | string | number): string {
  const parsed = input instanceof Date ? input : new Date(input);
  const safe = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  return `${String(safe.getFullYear())}-${pad2(safe.getMonth() + 1)}-${pad2(safe.getDate())}`;
}

export function countJobs(jobs: readonly Job[]): ReportCounts {
  const counts: ReportCounts = {
    found: jobs.length,
    fixed: 0,
    issuesRaised: 0,
    needsYou: 0,
    failed: 0,
  };
  for (const job of jobs) {
    if (job.state === "MERGED" || job.state === "READY") {
      counts.fixed += 1;
    } else if (job.state === "ISSUE_RAISED") {
      counts.issuesRaised += 1;
    } else if (job.state === "NEEDS_HUMAN") {
      counts.needsYou += 1;
    } else if (job.state === "FAILED") {
      counts.failed += 1;
    }
  }
  return counts;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return "0s";
  }
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${String(hours)}h ${String(minutes)}m`;
  }
  if (minutes > 0) {
    return `${String(minutes)}m ${String(seconds)}s`;
  }
  return `${String(seconds)}s`;
}

function limitWords(text: string, maxWords: number): string {
  const words = text.trim().split(/\s+/).filter((word) => word.length > 0);
  if (words.length <= maxWords) {
    return words.join(" ");
  }
  return words.slice(0, maxWords).join(" ");
}

function normalizeHandover(handover: string | undefined): string {
  if (handover === undefined) {
    return FALLBACK_HANDOVER;
  }
  const collapsed = handover.replace(/\s+/g, " ").trim();
  if (collapsed.length === 0) {
    return FALLBACK_HANDOVER;
  }
  return limitWords(collapsed, MAX_HANDOVER_WORDS);
}

function parseLogLines(logLines: readonly ReportLogLine[] | undefined): ReportLogRecord[] {
  const records: ReportLogRecord[] = [];
  for (const line of logLines ?? []) {
    if (typeof line === "string") {
      const trimmed = line.trim();
      if (trimmed.length === 0) {
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          records.push(parsed as ReportLogRecord);
        }
      } catch {
        // Ignore malformed log lines.
      }
    } else if (line !== null && typeof line === "object") {
      records.push(line);
    }
  }
  return records;
}

function filterRecordsForRun(
  records: readonly ReportLogRecord[],
  run: RunState | null,
): ReportLogRecord[] {
  if (run === null) {
    return [...records];
  }
  const startedAtMs = Date.parse(run.startedAt);
  return records.filter((record) => {
    if (record.ts === undefined) {
      return false;
    }
    const tsMs = Date.parse(record.ts);
    return !Number.isNaN(tsMs) && tsMs >= startedAtMs;
  });
}

function escapeCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function locationOf(job: Job): string {
  const line = job.finding.line;
  return line !== undefined ? `${job.finding.path}:${String(line)}` : job.finding.path;
}

function repoFor(job: Job, opts: ReportOptions): string {
  const fromMap = opts.repos?.[job.targetId];
  if (fromMap !== undefined && fromMap.length > 0) {
    return fromMap;
  }
  const fromTargets = opts.targets?.find((target) => target.id === job.targetId);
  return fromTargets?.repo ?? job.targetId;
}

function jobLink(job: Job, opts: ReportOptions): string {
  const repo = repoFor(job, opts);
  if (job.prNumber !== undefined) {
    return `[PR #${String(job.prNumber)}](https://github.com/${repo}/pull/${String(job.prNumber)})`;
  }
  if (job.issueNumber !== undefined) {
    return `[Issue #${String(job.issueNumber)}](https://github.com/${repo}/issues/${String(job.issueNumber)})`;
  }
  return "—";
}

function jobBullet(job: Job, opts: ReportOptions): string {
  return `- ${jobLink(job, opts)} — ${job.targetId}: ${job.finding.rule} in ${locationOf(job)}`;
}

export async function fetchReadyPrStates(
  state: ReportState,
  github: {
    getPr(repo: string, number: number): Promise<{ state: string; merged: boolean }>;
  },
  opts: ReportOptions = {},
): Promise<Record<number, ReportPrState>> {
  const states: Record<number, ReportPrState> = {};
  for (const job of state.jobs) {
    if (job.state !== "READY" || job.prNumber === undefined) {
      continue;
    }
    try {
      const pr = await github.getPr(repoFor(job, opts), job.prNumber);
      states[job.prNumber] = { state: pr.state, merged: pr.merged };
    } catch {
      // Skip PRs whose lookup fails so the rest of the report still renders.
    }
  }
  return states;
}

function describeLogError(record: ReportLogRecord): string {
  const detail = record.detail ?? {};
  const candidate = detail.message ?? detail.reason ?? detail.error;
  let message: string;
  if (typeof candidate === "string" && candidate.length > 0) {
    message = candidate;
  } else if (Object.keys(detail).length > 0) {
    message = JSON.stringify(detail);
  } else {
    message = "unknown error";
  }
  const prefix = [record.ts, record.agent].filter(
    (part): part is string => typeof part === "string" && part.length > 0,
  );
  return prefix.length > 0 ? `- [${prefix.join(" ")}] ${message}` : `- ${message}`;
}

export function buildReport(
  state: ReportState,
  logLines: readonly ReportLogLine[] | undefined = [],
  opts: ReportOptions = {},
): string {
  const run = state.run;
  const now = opts.now ?? Date.now();
  const startMs = run !== null ? Date.parse(run.startedAt) : NaN;
  let endMs = now;
  if (run !== null) {
    const untilMs = Date.parse(run.until);
    if (!Number.isNaN(untilMs)) {
      endMs = Math.min(now, untilMs);
    }
  }
  const durationMs = Number.isNaN(startMs) ? 0 : Math.max(0, endMs - startMs);
  const date =
    opts.date ?? formatLocalDate(run !== null ? run.startedAt : now);
  const counts = countJobs(state.jobs);
  const handover = normalizeHandover(opts.handover);
  const records = filterRecordsForRun(parseLogLines(logLines), run);

  const problems: string[] = [];
  for (const job of state.jobs) {
    if (job.state === "FAILED") {
      problems.push(
        `- ${job.targetId}: ${job.finding.rule} in ${locationOf(job)} — ${job.lastError ?? "failed"}`,
      );
    }
  }
  for (const record of records) {
    if (record.event === "error") {
      problems.push(describeLogError(record));
    }
  }
  const maxProblems = opts.maxProblems ?? 20;
  const shownProblems = problems.slice(0, maxProblems);

  const prStates = opts.prStates ?? {};
  const prStateFor = (job: Job): ReportPrState | undefined =>
    job.prNumber !== undefined ? prStates[job.prNumber] : undefined;
  const isMergedByHuman = (job: Job): boolean =>
    job.state === "READY" && prStateFor(job)?.merged === true;
  const isClosedByHuman = (job: Job): boolean => {
    if (job.state !== "READY") {
      return false;
    }
    const prState = prStateFor(job);
    return (
      prState !== undefined &&
      prState.state.toLowerCase() === "closed" &&
      !prState.merged
    );
  };

  const readyBullets = state.jobs
    .filter((job) => job.state === "READY" && !isMergedByHuman(job) && !isClosedByHuman(job))
    .map((job) => `${jobBullet(job, opts)} — review and merge if you agree`);
  const reviewedClosedBullets = state.jobs
    .filter(isClosedByHuman)
    .map((job) => jobBullet(job, opts));
  const mergedBullets = state.jobs
    .filter((job) => job.state === "MERGED" || isMergedByHuman(job))
    .map(
      (job) =>
        `${jobBullet(job, opts)}${isMergedByHuman(job) ? " — merged by you" : ""}`,
    );

  const targetIds: string[] = [];
  for (const target of opts.targets ?? []) {
    if (!targetIds.includes(target.id)) {
      targetIds.push(target.id);
    }
  }
  for (const job of state.jobs) {
    if (!targetIds.includes(job.targetId)) {
      targetIds.push(job.targetId);
    }
  }
  const targetSummaryLines = targetIds.map((targetId) => {
    const targetJobs = state.jobs.filter((job) => job.targetId === targetId);
    const issuesRaised = targetJobs.filter((job) => job.state === "ISSUE_RAISED").length;
    const needsHuman = targetJobs.filter((job) => job.state === "NEEDS_HUMAN").length;
    return `${targetId}: ${String(issuesRaised)} issues raised, ${String(needsHuman)} marked needs-human (protected paths)`;
  });

  const fixAttempts = records.filter((record) => record.event === "tirion.finished").length;
  const gatePasses = records.filter(
    (record) => record.event === "gate.result" && record.detail?.passed === true,
  ).length;

  const rows = state.jobs.map((job) => {
    const cells = [
      escapeCell(job.targetId),
      escapeCell(job.finding.rule),
      escapeCell(locationOf(job)),
      escapeCell(job.state),
    ];
    return `| ${cells.join(" | ")} | ${jobLink(job, opts)} |`;
  });

  const lines = [
    `# Tron morning report — ${date}`,
    "",
    `**Found:** ${String(counts.found)} · **Fixed and gated:** ${String(counts.fixed)} · **Issues raised:** ${String(counts.issuesRaised)} · **Needs you:** ${String(counts.needsYou)} · **Failed:** ${String(counts.failed)}`,
    "",
    handover,
    "",
    "## Needs you this morning",
    "",
    ...(readyBullets.length > 0 ? readyBullets : ["- Nothing to review."]),
    ...(reviewedClosedBullets.length > 0
      ? ["", "Reviewed and closed by you:", ...reviewedClosedBullets]
      : []),
    ...(targetSummaryLines.length > 0 ? ["", ...targetSummaryLines] : []),
    "",
    "## Fixed while you slept",
    "",
    ...(mergedBullets.length > 0 ? mergedBullets : ["- Nothing merged tonight."]),
    "",
    "## What went wrong",
    "",
    ...(shownProblems.length > 0 ? shownProblems : ["- None."]),
    "",
    "## The night in numbers",
    "",
    `- Time taken: ${formatDuration(durationMs)}`,
    `- Restarts survived: ${String(run?.restarts ?? 0)}`,
    `- Cycles run: ${String(run?.cycles ?? 0)}`,
    `- Fix attempts by Tirion: ${String(fixAttempts)}`,
    `- Quality gate passes: ${String(gatePasses)}`,
    "",
    "## All findings",
    "",
    `<details><summary>All ${String(state.jobs.length)} findings</summary>`,
    "",
    "| Target | Rule | File | State | Link |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
    "",
    "</details>",
    "",
    `<!-- tron-report:${date} -->`,
    "",
  ];
  return lines.join("\n");
}

async function generateHandover(
  model: ReporterModel,
  state: ReportState,
  logLines: readonly ReportLogLine[],
  date: string,
): Promise<string> {
  try {
    const counts = countJobs(state.jobs);
    const failures = state.jobs
      .filter((job) => job.state === "FAILED")
      .slice(0, 5)
      .map(
        (job) =>
          `${job.finding.rule} in ${job.finding.path}: ${job.lastError ?? "failed"}`,
      );
    const errors = parseLogLines(logLines)
      .filter((record) => record.event === "error")
      .slice(0, 3)
      .map(describeLogError);
    const prompt = [
      `Report date: ${date}`,
      `Found: ${String(counts.found)}, Fixed and gated: ${String(counts.fixed)}, Issues raised: ${String(counts.issuesRaised)}, Needs you: ${String(counts.needsYou)}, Failed: ${String(counts.failed)}.`,
      failures.length > 0 ? `Failed jobs: ${failures.join("; ")}` : "No failed jobs.",
      ...(errors.length > 0 ? [`Recent errors: ${errors.join(" ")}`] : []),
      "Write one short handover line for the morning report.",
    ].join("\n");
    const resolved = resolveModel(model);
    const options =
      resolved.provider !== undefined ? { providers: [resolved.provider] } : undefined;
    const result = await runAgent(
      { name: "Reporter", instructions: REPORTER_INSTRUCTIONS, model: resolved.name },
      prompt,
      options,
    );
    const reply = typeof result.content === "string" ? result.content : "";
    const line = reply.replace(/\s+/g, " ").trim();
    if (line.length === 0) {
      return FALLBACK_HANDOVER;
    }
    return limitWords(line, MAX_HANDOVER_WORDS);
  } catch {
    return FALLBACK_HANDOVER;
  }
}

export async function writeReport(
  state: ReportState,
  logLines: readonly ReportLogLine[] | undefined = [],
  opts: WriteReportOptions = {},
): Promise<WrittenReport> {
  const log = resolveLog(opts.log ?? opts.logger);
  const now = opts.now ?? Date.now();
  const date = opts.date ?? formatLocalDate(state.run !== null ? state.run.startedAt : now);
  let handover = opts.handover;
  if ((handover === undefined || handover.trim().length === 0) && opts.model !== undefined) {
    handover = await generateHandover(opts.model, state, logLines ?? [], date);
  }
  const content = buildReport(state, logLines, {
    ...opts,
    date,
    now,
    ...(handover !== undefined ? { handover } : {}),
  });
  const dir = opts.dir ?? process.cwd();
  const file = join(dir, "reports", `morning-${date}.md`);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, file);
  const counts = countJobs(state.jobs);
  log("Reporter", null, "report.written", {
    date,
    path: file,
    found: counts.found,
    fixed: counts.fixed,
    issuesRaised: counts.issuesRaised,
    needsYou: counts.needsYou,
    failed: counts.failed,
  });
  return { date, path: file, content, counts };
}

function reportCachePath(date: string, opts: PostReportOptions): string {
  const root = opts.root ?? opts.cwd ?? opts.dir ?? process.cwd();
  return join(root, ".tron", `report-issue-${date}.json`);
}

interface CachedReportIssue {
  number: number;
  url?: string;
}

function readCachedReportIssue(file: string, repo: string): CachedReportIssue | null {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    let number: number | undefined;
    let url: string | undefined;
    let cachedRepo: string | undefined;
    if (typeof parsed === "number") {
      number = parsed;
    } else if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const candidate = record.issueNumber ?? record.number;
      if (typeof candidate === "number") {
        number = candidate;
      }
      if (typeof record.url === "string") {
        url = record.url;
      }
      if (typeof record.repo === "string") {
        cachedRepo = record.repo;
      }
    }
    if (number === undefined || !Number.isInteger(number) || number <= 0) {
      return null;
    }
    if (cachedRepo !== undefined && cachedRepo !== repo) {
      return null;
    }
    return { number, ...(url !== undefined ? { url } : {}) };
  } catch {
    return null;
  }
}

function writeCachedReportIssue(
  file: string,
  repo: string,
  number: number,
  url: string,
): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(
      tmp,
      `${JSON.stringify({ issueNumber: number, url, repo }, null, 2)}\n`,
      "utf8",
    );
    renameSync(tmp, file);
  } catch {
    // A cache write failure must not prevent the report from being posted.
  }
}

export async function postReport(
  report: { date: string; content: string },
  opts: PostReportOptions,
): Promise<PostedReport> {
  const log = resolveLog(opts.log ?? opts.logger);
  const repo = opts.reportRepo ?? "Harsh-bugs4ever/Tron";
  const marker = `tron-report:${report.date}`;
  const body = report.content.includes(marker)
    ? report.content
    : `${report.content.replace(/\s+$/, "")}\n\n<!-- ${marker} -->\n`;
  const title = `Tron morning report — ${report.date}`;
  const cacheFile = reportCachePath(report.date, opts);
  const cached = readCachedReportIssue(cacheFile, repo);
  if (cached !== null) {
    await opts.github.updateIssueBody(repo, cached.number, body);
    log("Reporter", null, "report.posted", {
      repo,
      number: cached.number,
      date: report.date,
      updated: true,
      cached: true,
    });
    return { number: cached.number, url: cached.url ?? "", created: false, updated: true };
  }
  const existing =
    opts.github.findByMarker !== undefined
      ? await opts.github.findByMarker(repo, "issue", marker)
      : null;
  if (existing !== null) {
    await opts.github.updateIssueBody(repo, existing.number, body);
    writeCachedReportIssue(cacheFile, repo, existing.number, existing.url);
    log("Reporter", null, "report.posted", {
      repo,
      number: existing.number,
      date: report.date,
      updated: true,
    });
    return { number: existing.number, url: existing.url, created: false, updated: true };
  }
  const created = await opts.github.createIssue(repo, {
    title,
    body,
    labels: ["tron", "morning-report"],
  });
  await opts.github.updateIssueBody(repo, created.number, body);
  writeCachedReportIssue(cacheFile, repo, created.number, created.url);
  log("Reporter", null, "report.posted", {
    repo,
    number: created.number,
    date: report.date,
    updated: true,
  });
  return { number: created.number, url: created.url, created: true, updated: true };
}
