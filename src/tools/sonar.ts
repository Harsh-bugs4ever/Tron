import type { Finding } from "../types.js";
import {
  HttpError,
  defaultSleep,
  request,
  trimTrailingSlashes,
  type FetchLike,
  type SleepFn,
} from "./http.js";

export interface SonarConfig {
  token: string;
  baseUrl?: string;
  sleep?: SleepFn;
  fetch?: FetchLike;
}

export interface IssueScope {
  pullRequest?: string | number;
  branch?: string;
}

export interface LatestAnalysisOptions {
  pullRequest?: string | number;
}

export interface LatestAnalysis {
  status: string;
  analysisId: string;
  executedAt: string;
}

export interface GateStatus {
  status: "OK" | "WARN" | "ERROR" | "NONE" | "TIMEOUT";
  failing?: string[];
  reason?: string;
}

export interface WaitForGateOptions {
  timeoutMs?: number;
  sinceIso?: string;
  sleep?: SleepFn;
  now?: () => number;
}

interface SonarImpact {
  softwareQuality?: string;
  severity?: string;
}

interface SonarIssue {
  key?: string;
  rule?: string;
  component?: string;
  line?: number;
  hash?: string;
  message?: string;
  impacts?: SonarImpact[];
  tags?: string[];
  issueStatus?: string;
}

interface SonarIssueSearchResponse {
  total?: number;
  paging?: { pageIndex?: number; pageSize?: number; total?: number };
  issues?: SonarIssue[];
}

interface SonarActivityTask {
  id?: string;
  analysisId?: string;
  status?: string;
  executedAt?: string;
  submittedAt?: string;
}

interface SonarActivityResponse {
  tasks?: SonarActivityTask[];
}

interface SonarCondition {
  status?: string;
  metricKey?: string;
  actualValue?: string | number;
  errorThreshold?: string | number;
}

interface SonarGateResponse {
  projectStatus?: {
    status?: string;
    conditions?: SonarCondition[];
  };
}

const VALID_SEVERITIES = new Set<Finding["severity"]>([
  "INFO",
  "LOW",
  "MEDIUM",
  "HIGH",
  "BLOCKER",
]);

function buildSonarUrl(
  config: SonarConfig,
  path: string,
  params: Record<string, string | number | undefined>,
): string {
  const base = trimTrailingSlashes(config.baseUrl ?? "https://sonarcloud.io/api");
  const url = new URL(`${base}/${path.replace(/^\/+/, "")}`);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

function sonarHeaders(config: SonarConfig): Record<string, string> {
  return { Authorization: `Bearer ${config.token}`, Accept: "application/json" };
}

async function sonarGet<T>(
  config: SonarConfig,
  path: string,
  params: Record<string, string | number | undefined>,
): Promise<T> {
  const response = await request(buildSonarUrl(config, path, params), {
    method: "GET",
    headers: sonarHeaders(config),
    ...(config.sleep !== undefined ? { sleep: config.sleep } : {}),
    ...(config.fetch !== undefined ? { fetch: config.fetch } : {}),
  });
  return (await response.json()) as T;
}

function mapSeverity(impacts: SonarImpact[] | undefined): Finding["severity"] {
  const securityImpact = impacts?.find((impact) => impact.softwareQuality === "SECURITY");
  const raw = securityImpact?.severity?.toUpperCase();
  if (raw !== undefined && VALID_SEVERITIES.has(raw as Finding["severity"])) {
    return raw as Finding["severity"];
  }
  return "MEDIUM";
}

function mapIssue(issue: SonarIssue): Finding {
  const component = issue.component ?? "";
  const firstColon = component.indexOf(":");
  const path = firstColon >= 0 ? component.slice(firstColon + 1) : component;
  return {
    source: "sonar",
    rule: issue.rule ?? "",
    path,
    ...(issue.line !== undefined ? { line: issue.line } : {}),
    ...(issue.hash !== undefined ? { hash: issue.hash } : {}),
    message: issue.message ?? "",
    severity: mapSeverity(issue.impacts),
    tags: issue.tags ?? [],
    ...(issue.key !== undefined ? { sonarKey: issue.key } : {}),
  };
}

function scopeParams(options: IssueScope): Record<string, string | undefined> {
  if (options.pullRequest !== undefined) {
    return { pullRequest: String(options.pullRequest) };
  }
  if (options.branch !== undefined) {
    return { branch: options.branch };
  }
  return {};
}

export async function listSecurityIssues(
  config: SonarConfig,
  projectKey: string,
  options: IssueScope = {},
): Promise<Finding[]> {
  const scope = scopeParams(options);
  const findings: Finding[] = [];
  let page = 1;
  let total = Number.POSITIVE_INFINITY;

  while (findings.length < total) {
    const response = await sonarGet<SonarIssueSearchResponse>(config, "issues/search", {
      componentKeys: projectKey,
      impactSoftwareQualities: "SECURITY",
      issueStatuses: "OPEN,CONFIRMED",
      ps: 500,
      p: page,
      ...scope,
    });
    const issues = response.issues ?? [];
    total = response.paging?.total ?? response.total ?? issues.length;
    if (issues.length === 0) {
      break;
    }
    for (const issue of issues) {
      findings.push(mapIssue(issue));
    }
    page += 1;
  }

  return findings;
}

export async function latestAnalysis(
  config: SonarConfig,
  projectKey: string,
  options: LatestAnalysisOptions = {},
): Promise<LatestAnalysis | null> {
  const response = await sonarGet<SonarActivityResponse>(config, "ce/activity", {
    component: projectKey,
    ps: 1,
    ...(options.pullRequest !== undefined ? { pullRequest: String(options.pullRequest) } : {}),
  });
  const task = response.tasks?.[0];
  if (task === undefined) {
    return null;
  }
  return {
    status: task.status ?? "",
    analysisId: task.analysisId ?? task.id ?? "",
    executedAt: task.executedAt ?? task.submittedAt ?? "",
  };
}

function normalizeGateStatus(status: string | undefined): "OK" | "WARN" | "ERROR" | "NONE" {
  if (status === "OK" || status === "WARN" || status === "ERROR" || status === "NONE") {
    return status;
  }
  return "NONE";
}

export async function gateStatus(
  config: SonarConfig,
  projectKey: string,
  options: IssueScope = {},
): Promise<GateStatus> {
  const response = await sonarGet<SonarGateResponse>(config, "qualitygates/project_status", {
    projectKey,
    ...scopeParams(options),
  });
  const projectStatus = response.projectStatus ?? {};
  const failing = (projectStatus.conditions ?? [])
    .filter((condition) => condition.status === "ERROR")
    .map(
      (condition) =>
        `${condition.metricKey ?? "unknown"} actual ${String(condition.actualValue ?? "")}, needs ${String(condition.errorThreshold ?? "")}`,
    );
  return { status: normalizeGateStatus(projectStatus.status), failing };
}

export async function waitForGate(
  config: SonarConfig,
  projectKey: string,
  pullRequest: string | number,
  options: WaitForGateOptions = {},
): Promise<GateStatus> {
  const timeoutMs = options.timeoutMs ?? 20 * 60 * 1000;
  const sleep = options.sleep ?? config.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const deadline = now() + timeoutMs;
  const delays = [10_000, 20_000, 40_000, 60_000] as const;
  let attempt = 0;

  const sinceMs = options.sinceIso === undefined ? undefined : Date.parse(options.sinceIso);

  const isNotFound = (error: unknown): boolean =>
    error instanceof HttpError && error.status === 404;

  for (;;) {
    let analysis: LatestAnalysis | null = null;
    try {
      analysis = await latestAnalysis(config, projectKey, { pullRequest });
    } catch (error) {
      if (!isNotFound(error)) {
        throw error;
      }
    }
    if (analysis !== null) {
      const executedMs = Date.parse(analysis.executedAt);
      const isNewer =
        sinceMs === undefined || (!Number.isNaN(executedMs) && !Number.isNaN(sinceMs) && executedMs > sinceMs);
      if (isNewer && (analysis.status === "FAILED" || analysis.status === "CANCELED")) {
        const suffix = analysis.analysisId.length > 0 ? ` (${analysis.analysisId})` : "";
        return {
          status: "ERROR",
          failing: [],
          reason: `SonarQube analysis ${analysis.status}${suffix}`,
        };
      }
      if (isNewer && analysis.status === "SUCCESS") {
        let gate: GateStatus | null = null;
        try {
          gate = await gateStatus(config, projectKey, { pullRequest });
        } catch (error) {
          if (!isNotFound(error)) {
            throw error;
          }
        }
        if (gate !== null && gate.status !== "NONE") {
          return gate;
        }
      }
    }

    const remaining = deadline - now();
    if (remaining <= 0) {
      return { status: "TIMEOUT" };
    }
    const delay = delays[Math.min(attempt, delays.length - 1)]!;
    await sleep(Math.min(delay, remaining));
    attempt += 1;
    if (now() >= deadline) {
      return { status: "TIMEOUT" };
    }
  }
}

export interface SonarClient {
  listSecurityIssues(projectKey: string, options?: IssueScope): Promise<Finding[]>;
  latestAnalysis(projectKey: string, options?: LatestAnalysisOptions): Promise<LatestAnalysis | null>;
  gateStatus(projectKey: string, options?: IssueScope): Promise<GateStatus>;
  waitForGate(
    projectKey: string,
    pullRequest: string | number,
    options?: WaitForGateOptions,
  ): Promise<GateStatus>;
}

export function createSonarClient(config: SonarConfig): SonarClient {
  return {
    listSecurityIssues: (projectKey, options) => listSecurityIssues(config, projectKey, options),
    latestAnalysis: (projectKey, options) => latestAnalysis(config, projectKey, options),
    gateStatus: (projectKey, options) => gateStatus(config, projectKey, options),
    waitForGate: (projectKey, pullRequest, options) => waitForGate(config, projectKey, pullRequest, options),
  };
}
