import { createHash } from "node:crypto";
import type { LogFn, LogDetail, Logger } from "../log/index.js";
import type { Store } from "../state/store.js";
import { minimalEnv, run as execRun } from "../tools/exec.js";
import {
  listSecurityIssues,
  type SonarClient,
  type SonarConfig,
} from "../tools/sonar.js";
import type { Finding, Job, Policy, Target } from "../types.js";
import { loadPolicy, matchesGlob } from "./guardrails.js";

export type ScanLog = LogFn | Logger;

export interface ScanOptions {
  sonar: Pick<SonarClient, "listSecurityIssues"> | SonarConfig;
  store: Store;
  log?: ScanLog;
  policy?: Policy;
}

const TODO_PATTERN = "(TODO|FIXME).*(security|auth|inject|xss|sql)";

function resolveLog(sink: ScanLog | undefined): LogFn {
  if (sink === undefined) {
    return () => undefined;
  }
  return typeof sink === "function" ? sink : sink.log;
}

function hasListMethod(
  sonar: Pick<SonarClient, "listSecurityIssues"> | SonarConfig,
): sonar is Pick<SonarClient, "listSecurityIssues"> {
  return typeof (sonar as { listSecurityIssues?: unknown }).listSecurityIssues === "function";
}

function shouldSkipPath(path: string, noGoPaths: readonly string[]): boolean {
  const normalized = path.replaceAll("\\", "/");
  if (normalized.split("/").includes("node_modules")) {
    return true;
  }
  return noGoPaths.some((pattern) => matchesGlob(normalized, pattern));
}

export function jobIdForFinding(targetId: string, finding: Finding): string {
  const material = `${targetId}|${finding.rule}|${finding.path}|${finding.hash ?? finding.line}`;
  return createHash("sha1").update(material).digest("hex").slice(0, 12);
}

function parseTodoFindings(output: string, noGoPaths: readonly string[]): Finding[] {
  const findings: Finding[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    if (rawLine.length === 0) {
      continue;
    }
    const firstColon = rawLine.indexOf(":");
    const secondColon = firstColon >= 0 ? rawLine.indexOf(":", firstColon + 1) : -1;
    if (firstColon < 0 || secondColon < 0) {
      continue;
    }
    const path = rawLine.slice(0, firstColon);
    const line = Number.parseInt(rawLine.slice(firstColon + 1, secondColon), 10);
    const text = rawLine.slice(secondColon + 1).trim();
    if (!Number.isFinite(line) || shouldSkipPath(path, noGoPaths)) {
      continue;
    }
    findings.push({
      source: "todo",
      rule: "todo:security",
      path,
      line,
      message: text,
      severity: "MEDIUM",
      tags: [],
    });
  }
  return findings;
}

async function findTodoFindings(ws: string, noGoPaths: readonly string[]): Promise<Finding[]> {
  const result = await execRun("git", ["grep", "-nIiE", TODO_PATTERN], {
    cwd: ws,
    env: minimalEnv(),
    timeoutMs: 30_000,
  });
  if (result.exitCode === 1) {
    return [];
  }
  if (result.exitCode !== 0) {
    throw new Error(`git grep failed (exit ${String(result.exitCode)}): ${result.stderr.trim()}`);
  }
  return parseTodoFindings(result.stdout, noGoPaths);
}

export async function scan(target: Target, ws: string, options: ScanOptions): Promise<Job[]> {
  const log = resolveLog(options.log);
  const policy = options.policy ?? loadPolicy(ws);
  log("Scanner", null, "scan.started", { targetId: target.id, repo: target.repo });

  const sonarFindings = hasListMethod(options.sonar)
    ? await options.sonar.listSecurityIssues(target.sonarProjectKey)
    : await listSecurityIssues(options.sonar, target.sonarProjectKey);

  const todoFindings = await findTodoFindings(ws, policy.noGoPaths);
  const allFindings = [...sonarFindings, ...todoFindings];

  const existingIds = new Set(options.store.load().jobs.map((job) => job.id));
  let newCount = 0;
  let existingCount = 0;
  const jobs: Job[] = allFindings.map((finding) => {
    const id = jobIdForFinding(target.id, finding);
    if (existingIds.has(id)) {
      existingCount += 1;
    } else {
      existingIds.add(id);
      newCount += 1;
    }
    return {
      id,
      targetId: target.id,
      finding,
      state: "NEW",
      attempts: 0,
      history: [],
    };
  });

  options.store.upsertJobs(jobs);
  const detail: LogDetail = {
    sonar: sonarFindings.length,
    todo: todoFindings.length,
    new: newCount,
    existing: existingCount,
  };
  log("Scanner", null, "scan.done", detail);
  return jobs;
}
