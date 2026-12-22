import { minimalEnv, run as execRun } from "./exec.js";
import {
  HttpError,
  request,
  trimTrailingSlashes,
  type FetchLike,
  type SleepFn,
} from "./http.js";
import type { GateStatus } from "./sonar.js";

export interface GitHubConfig {
  token: string;
  baseUrl?: string;
  gitBaseUrl?: string;
  sleep?: SleepFn;
  fetch?: FetchLike;
}

export interface MarkerResult {
  number: number;
  state: string;
  url: string;
}

export interface CreateIssueInput {
  title: string;
  body: string;
  labels: string[];
}

export interface CreatePrInput {
  head: string;
  base: string;
  title: string;
  body: string;
}

export interface PrInfo {
  state: string;
  merged: boolean;
  headSha: string;
  mergeable: boolean | null;
}

export interface CommentResult {
  posted: boolean;
  id?: number;
  url?: string;
}

export type CheckRunsState = "green" | "red" | "pending" | "none";

export interface GitHubClient {
  findByMarker(repo: string, kind: "pr" | "issue", marker: string): Promise<MarkerResult | null>;
  findPrByHead(repo: string, head: string, base: string): Promise<MarkerResult | null>;
  createIssue(repo: string, input: CreateIssueInput): Promise<MarkerResult>;
  createPr(repo: string, input: CreatePrInput): Promise<MarkerResult>;
  commentOnce(repo: string, number: number, body: string, marker: string): Promise<CommentResult>;
  addLabels(repo: string, number: number, labels: string[]): Promise<void>;
  updateIssueBody(repo: string, number: number, body: string): Promise<void>;
  checkRuns(repo: string, sha: string): Promise<CheckRunsState>;
  getPr(repo: string, number: number): Promise<PrInfo>;
  mergePr(repo: string, number: number, sha: string, gate: GateStatus): Promise<{ merged: boolean }>;
  pushBranch(ws: string, branch: string, repo: string): Promise<void>;
}

interface GitHubItemResponse {
  number?: number;
  state?: string;
  html_url?: string;
  url?: string;
  body?: string;
  pull_request?: unknown;
}

interface GitHubSearchResponse {
  items?: GitHubItemResponse[];
}

interface GitHubCommentResponse {
  id?: number;
  html_url?: string;
  body?: string;
}

interface GitHubCheckRun {
  status?: string;
  conclusion?: string | null;
}

interface GitHubCheckRunsResponse {
  check_runs?: GitHubCheckRun[];
}

interface GitHubPrResponse {
  state?: string;
  merged?: boolean;
  head?: { sha?: string };
  mergeable?: boolean | null;
}

interface GitHubMergeResponse {
  merged?: boolean;
}

const MARKER_PATTERN = /(?:tron-job:[A-Za-z0-9._-]+|tron-report:[A-Za-z0-9._-]+|onboard-[A-Za-z0-9._-]+)/;
const FAILED_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "cancelled",
  "action_required",
  "stale",
  "startup_failure",
]);

function buildGitHubUrl(
  config: GitHubConfig,
  path: string,
  query?: Record<string, string | number | undefined>,
): string {
  const base = trimTrailingSlashes(config.baseUrl ?? "https://api.github.com");
  const url = new URL(`${base}/${path.replace(/^\/+/, "")}`);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined) {
      url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

function githubHeaders(config: GitHubConfig): Record<string, string> {
  return {
    Authorization: `Bearer ${config.token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
  };
}

async function githubRequest(
  config: GitHubConfig,
  method: string,
  path: string,
  options: { query?: Record<string, string | number | undefined>; body?: unknown } = {},
): Promise<Response> {
  return request(buildGitHubUrl(config, path, options.query), {
    method,
    headers: githubHeaders(config),
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    ...(config.sleep !== undefined ? { sleep: config.sleep } : {}),
    ...(config.fetch !== undefined ? { fetch: config.fetch } : {}),
  });
}

async function githubJson<T>(
  config: GitHubConfig,
  method: string,
  path: string,
  options: { query?: Record<string, string | number | undefined>; body?: unknown } = {},
): Promise<T> {
  const response = await githubRequest(config, method, path, options);
  return (await response.json()) as T;
}

function extractMarker(body: string): string | undefined {
  const match = MARKER_PATTERN.exec(body);
  return match?.[0];
}

function toMarkerResult(item: GitHubItemResponse): MarkerResult {
  return {
    number: item.number ?? 0,
    state: item.state ?? "open",
    url: item.html_url ?? item.url ?? "",
  };
}

export async function findByMarker(
  config: GitHubConfig,
  repo: string,
  kind: "pr" | "issue",
  marker: string,
): Promise<MarkerResult | null> {
  const q = `repo:${repo} "${marker}" in:body type:${kind}`;
  const response = await githubJson<GitHubSearchResponse>(config, "GET", "search/issues", {
    query: { q },
  });
  const item = response.items?.[0];
  return item === undefined ? null : toMarkerResult(item);
}

export async function findPrByHead(
  config: GitHubConfig,
  repo: string,
  head: string,
  base: string,
): Promise<MarkerResult | null> {
  const owner = repo.split("/")[0] ?? repo;
  const headQuery = head.includes(":") ? head : `${owner}:${head}`;
  const pulls = await githubJson<GitHubItemResponse[]>(config, "GET", `repos/${repo}/pulls`, {
    query: { head: headQuery, base, state: "all" },
  });
  const item = pulls[0];
  return item === undefined ? null : toMarkerResult(item);
}

async function findIssueByMarkerListing(
  config: GitHubConfig,
  repo: string,
  marker: string,
): Promise<MarkerResult | null> {
  let page = 1;
  for (;;) {
    const issues = await githubJson<GitHubItemResponse[]>(config, "GET", `repos/${repo}/issues`, {
      query: { labels: "tron", state: "all", per_page: 100, page },
    });
    if (issues.length === 0) {
      return null;
    }
    const match = issues.find(
      (issue) =>
        issue.pull_request === undefined &&
        typeof issue.body === "string" &&
        issue.body.includes(marker),
    );
    if (match !== undefined) {
      return toMarkerResult(match);
    }
    if (issues.length < 100) {
      return null;
    }
    page += 1;
  }
}

export async function createIssue(
  config: GitHubConfig,
  repo: string,
  input: CreateIssueInput,
): Promise<MarkerResult> {
  const labels = Array.from(new Set(["tron", ...input.labels]));
  const marker = extractMarker(input.body);
  if (marker !== undefined) {
    const listed = await findIssueByMarkerListing(config, repo, marker);
    if (listed !== null) {
      return listed;
    }
    const existing = await findByMarker(config, repo, "issue", marker);
    if (existing !== null) {
      return existing;
    }
  }
  const created = await githubJson<GitHubItemResponse>(config, "POST", `repos/${repo}/issues`, {
    body: { title: input.title, body: input.body, labels },
  });
  return toMarkerResult(created);
}

export async function createPr(
  config: GitHubConfig,
  repo: string,
  input: CreatePrInput,
): Promise<MarkerResult> {
  const existingByHead = await findPrByHead(config, repo, input.head, input.base);
  if (existingByHead !== null) {
    return existingByHead;
  }
  const marker = extractMarker(input.body);
  if (marker !== undefined) {
    const existing = await findByMarker(config, repo, "pr", marker);
    if (existing !== null) {
      return existing;
    }
  }
  try {
    const created = await githubJson<GitHubItemResponse>(config, "POST", `repos/${repo}/pulls`, {
      body: { head: input.head, base: input.base, title: input.title, body: input.body },
    });
    return toMarkerResult(created);
  } catch (error) {
    if (error instanceof HttpError && error.status === 422) {
      const existing = await findPrByHead(config, repo, input.head, input.base);
      if (existing !== null) {
        return existing;
      }
    }
    throw error;
  }
}

export async function commentOnce(
  config: GitHubConfig,
  repo: string,
  number: number,
  body: string,
  marker: string,
): Promise<CommentResult> {
  const comments = await githubJson<GitHubCommentResponse[]>(
    config,
    "GET",
    `repos/${repo}/issues/${number}/comments`,
    { query: { per_page: 100 } },
  );
  if (comments.some((comment) => typeof comment.body === "string" && comment.body.includes(marker))) {
    return { posted: false };
  }
  const created = await githubJson<GitHubCommentResponse>(
    config,
    "POST",
    `repos/${repo}/issues/${number}/comments`,
    { body: { body } },
  );
  return {
    posted: true,
    ...(created.id !== undefined ? { id: created.id } : {}),
    ...(created.html_url !== undefined ? { url: created.html_url } : {}),
  };
}

export async function addLabels(
  config: GitHubConfig,
  repo: string,
  number: number,
  labels: string[],
): Promise<void> {
  await githubRequest(config, "POST", `repos/${repo}/issues/${number}/labels`, {
    body: { labels },
  });
}

export async function updateIssueBody(
  config: GitHubConfig,
  repo: string,
  number: number,
  body: string,
): Promise<void> {
  await githubRequest(config, "PATCH", `repos/${repo}/issues/${number}`, { body: { body } });
}

export async function checkRuns(
  config: GitHubConfig,
  repo: string,
  sha: string,
): Promise<CheckRunsState> {
  const response = await githubJson<GitHubCheckRunsResponse>(
    config,
    "GET",
    `repos/${repo}/commits/${sha}/check-runs`,
  );
  const runs = response.check_runs ?? [];
  if (runs.length === 0) {
    return "none";
  }
  if (runs.some((run) => run.conclusion !== null && run.conclusion !== undefined && FAILED_CONCLUSIONS.has(run.conclusion))) {
    return "red";
  }
  if (runs.some((run) => run.status !== "completed" || !run.conclusion)) {
    return "pending";
  }
  return "green";
}

export async function getPr(
  config: GitHubConfig,
  repo: string,
  number: number,
): Promise<PrInfo> {
  const pr = await githubJson<GitHubPrResponse>(config, "GET", `repos/${repo}/pulls/${number}`);
  return {
    state: pr.state ?? "open",
    merged: pr.merged ?? false,
    headSha: pr.head?.sha ?? "",
    mergeable: pr.mergeable ?? null,
  };
}

export async function mergePr(
  config: GitHubConfig,
  repo: string,
  number: number,
  sha: string,
  gate: GateStatus,
): Promise<{ merged: boolean }> {
  if (gate.status !== "OK") {
    throw new Error(`Refusing to merge PR #${number}: quality gate status is ${gate.status}`);
  }
  const pr = await getPr(config, repo, number);
  if (pr.merged) {
    return { merged: true };
  }
  const merged = await githubJson<GitHubMergeResponse>(
    config,
    "PUT",
    `repos/${repo}/pulls/${number}/merge`,
    { body: { merge_method: "squash", sha } },
  );
  return { merged: merged.merged !== false };
}

export async function pushBranch(
  config: GitHubConfig,
  ws: string,
  branch: string,
  repo: string,
): Promise<void> {
  const basic = Buffer.from(`x-access-token:${config.token}`, "utf8").toString("base64");
  const header = `AUTHORIZATION: basic ${basic}`;
  const base = trimTrailingSlashes(config.gitBaseUrl ?? "https://github.com");
  const url = `${base}/${repo}.git`;
  const result = await execRun("git", ["-c", `http.extraheader=${header}`, "push", url, branch], {
    cwd: ws,
    env: minimalEnv(),
    timeoutMs: 120_000,
  });
  if (result.exitCode !== 0) {
    const raw = result.stderr.trim() || result.stdout.trim();
    const redacted = raw
      .split(config.token)
      .join("***")
      .split(basic)
      .join("***")
      .split(header)
      .join("***");
    throw new Error(`git push failed (exit ${String(result.exitCode)}): ${redacted}`);
  }
}

export function createGitHubClient(config: GitHubConfig): GitHubClient {
  return {
    findByMarker: (repo, kind, marker) => findByMarker(config, repo, kind, marker),
    findPrByHead: (repo, head, base) => findPrByHead(config, repo, head, base),
    createIssue: (repo, input) => createIssue(config, repo, input),
    createPr: (repo, input) => createPr(config, repo, input),
    commentOnce: (repo, number, body, marker) => commentOnce(config, repo, number, body, marker),
    addLabels: (repo, number, labels) => addLabels(config, repo, number, labels),
    updateIssueBody: (repo, number, body) => updateIssueBody(config, repo, number, body),
    checkRuns: (repo, sha) => checkRuns(config, repo, sha),
    getPr: (repo, number) => getPr(config, repo, number),
    mergePr: (repo, number, sha, gate) => mergePr(config, repo, number, sha, gate),
    pushBranch: (ws, branch, repo) => pushBranch(config, ws, branch, repo),
  };
}
