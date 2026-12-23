import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { LogFn, Logger } from "../log/index.js";
import type { Target } from "../types.js";
import { minimalEnv, run, type StringEnv } from "./exec.js";

export interface WorkspaceOptions {
  env?: StringEnv;
  root?: string;
  remoteUrl?: string;
  log?: LogFn | Logger;
}

export function defaultWorkspaceRoot(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string {
  const configured = env.TRON_WORKSPACES?.trim();
  if (configured !== undefined && configured.length > 0) {
    return resolve(cwd, configured);
  }
  return resolve(cwd, "..", "tron-workspaces");
}

export interface DiffStats {
  changedFiles: string[];
  linesChanged: number;
}

const GIT_TIMEOUT_MS = 120_000;
const CLONE_TIMEOUT_MS = 900_000;

async function git(
  cwd: string,
  args: readonly string[],
  env?: StringEnv,
  timeoutMs: number = GIT_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string }> {
  const result = await run("git", args, {
    cwd,
    env: env ?? minimalEnv(),
    timeoutMs,
  });
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim();
    throw new Error(`git ${args.join(" ")} failed (exit ${String(result.exitCode)}): ${detail}`);
  }
  return { stdout: result.stdout, stderr: result.stderr };
}

function resolveLog(sink: LogFn | Logger | undefined): LogFn {
  if (sink === undefined) {
    return () => undefined;
  }
  return typeof sink === "function" ? sink : sink.log;
}

async function cloneWorkspace(
  root: string,
  ws: string,
  remoteUrl: string,
  env: StringEnv | undefined,
): Promise<void> {
  await git(
    root,
    ["-c", "core.autocrlf=false", "-c", "core.eol=lf", "clone", remoteUrl, ws],
    env,
    CLONE_TIMEOUT_MS,
  );
  await git(ws, ["config", "core.autocrlf", "false"], env);
  await git(ws, ["config", "core.eol", "lf"], env);
}

async function localAutocrlf(ws: string, env: StringEnv | undefined): Promise<string | null> {
  try {
    const result = await run("git", ["config", "--local", "--get", "core.autocrlf"], {
      cwd: ws,
      env: env ?? minimalEnv(),
      timeoutMs: GIT_TIMEOUT_MS,
    });
    if (result.exitCode !== 0) {
      return null;
    }
    const value = result.stdout.trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

export async function ensureWorkspace(target: Target, options: WorkspaceOptions = {}): Promise<string> {
  const root = resolve(options.root ?? defaultWorkspaceRoot());
  const ws = join(root, target.id);
  const remoteUrl = options.remoteUrl ?? `https://github.com/${target.repo}.git`;
  const log = resolveLog(options.log);
  mkdirSync(root, { recursive: true });

  if (existsSync(join(ws, ".git"))) {
    const autocrlf = await localAutocrlf(ws, options.env);
    if (autocrlf === null || autocrlf.toLowerCase() !== "false") {
      rmSync(ws, { recursive: true, force: true });
      await cloneWorkspace(root, ws, remoteUrl, options.env);
      log("NightShift", null, "workspace.recloned", {
        targetId: target.id,
        path: ws,
        previousAutocrlf: autocrlf,
      });
    } else {
      await git(ws, ["fetch", "origin", "--prune"], options.env);
    }
  } else {
    await cloneWorkspace(root, ws, remoteUrl, options.env);
  }
  return ws;
}

export async function resetToDefault(
  ws: string,
  defaultBranch: string,
  options: WorkspaceOptions = {},
): Promise<void> {
  if (!defaultBranch) {
    throw new Error("defaultBranch is required");
  }
  await git(ws, ["fetch", "origin"], options.env);
  await git(ws, ["checkout", "-f", defaultBranch], options.env);
  await git(ws, ["reset", "--hard", `origin/${defaultBranch}`], options.env);
  await git(ws, ["clean", "-fdx", "-e", "node_modules"], options.env);
}

export async function checkoutJobBranch(
  ws: string,
  branch: string,
  defaultBranch: string,
  options: WorkspaceOptions = {},
): Promise<void> {
  if (!branch || branch === defaultBranch) {
    throw new Error(`Refusing to touch default branch "${defaultBranch}" while a job branch is expected`);
  }
  const env = options.env ?? minimalEnv();
  await git(ws, ["fetch", "origin"], env);
  const remoteBranch = await run("git", ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`], {
    cwd: ws,
    env,
    timeoutMs: GIT_TIMEOUT_MS,
  });
  if (remoteBranch.exitCode === 0) {
    await git(ws, ["checkout", "-f", "-B", branch, `origin/${branch}`], env);
  } else {
    await git(ws, ["checkout", "-f", "-B", branch, `origin/${defaultBranch}`], env);
  }
}

function countLines(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines.length;
}

export async function diffStats(ws: string, options: WorkspaceOptions = {}): Promise<DiffStats> {
  const env = options.env ?? minimalEnv();
  const status = await git(ws, ["status", "--porcelain", "-uall"], env);
  const statusLines = status.stdout.split(/\r?\n/).filter((line) => line.length > 0);
  const changedFiles = statusLines.map((line) => {
    const rawPath = line.slice(3).trim();
    const arrow = rawPath.lastIndexOf(" -> ");
    return arrow >= 0 ? rawPath.slice(arrow + 4) : rawPath;
  });

  let linesChanged = 0;
  const numstat = await git(ws, ["diff", "--numstat"], env);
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

  for (const line of statusLines) {
    if (line.startsWith("?? ")) {
      const path = line.slice(3).trim();
      const fullPath = join(ws, path);
      if (existsSync(fullPath) && statSync(fullPath).isFile()) {
        linesChanged += countLines(readFileSync(fullPath, "utf8"));
      }
    }
  }

  return { changedFiles, linesChanged };
}

async function assertCommittableBranch(ws: string, env: StringEnv): Promise<void> {
  const branchResult = await git(ws, ["rev-parse", "--abbrev-ref", "HEAD"], env);
  const branch = branchResult.stdout.trim();
  if (branch === "HEAD") {
    throw new Error("Refusing to commit on a detached HEAD");
  }

  const remoteHead = await run("git", ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], {
    cwd: ws,
    env,
    timeoutMs: GIT_TIMEOUT_MS,
  });
  const remoteDefault =
    remoteHead.exitCode === 0 ? remoteHead.stdout.trim().replace(/^origin\//, "") : "";
  const isDefault =
    remoteDefault.length > 0
      ? branch === remoteDefault
      : branch === "main" || branch === "master";
  if (isDefault) {
    throw new Error(`Refusing to commit on default branch "${branch}" while a job branch is expected`);
  }
}

async function commitStaged(ws: string, message: string, env: StringEnv): Promise<void> {
  await git(
    ws,
    [
      "-c",
      "user.name=Tron",
      "-c",
      "user.email=tron@users.noreply.github.com",
      "commit",
      "--author=Tron <tron@users.noreply.github.com>",
      "-m",
      message,
    ],
    env,
  );
}

export async function commitAll(ws: string, message: string, options: WorkspaceOptions = {}): Promise<void> {
  const env = options.env ?? minimalEnv();
  await assertCommittableBranch(ws, env);
  await git(ws, ["add", "-A"], env);
  await commitStaged(ws, message, env);
}

export async function commitFiles(
  ws: string,
  files: readonly string[],
  message: string,
  options: WorkspaceOptions = {},
): Promise<void> {
  const env = options.env ?? minimalEnv();
  await assertCommittableBranch(ws, env);
  await git(ws, ["add", "-f", "--", ...files], env);
  await commitStaged(ws, message, env);
}
