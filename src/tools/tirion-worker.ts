import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  CommandSubagentRunner,
  LocalSandbox,
  createShellSubagentProfile,
  type SubagentRunResult,
} from "@future-agi/omega-core";
import { createLogger, type Logger } from "../log/index.js";
import { minimalEnv, run as execRun, type StringEnv } from "./exec.js";
import { diffStats, type DiffStats } from "./workspace.js";

export interface TirionOptions {
  jobId: string;
  workspace: string;
  task: string;
  timeoutSec?: number;
  maxModelRequests?: number;
  tirionBin?: string | readonly string[];
  runsDir?: string;
  secrets?: readonly string[];
  logger?: Logger;
  runner?: Pick<CommandSubagentRunner, "run">;
}

export interface TirionResult {
  ok: boolean;
  summary: string;
  changedFiles: string[];
  linesChanged: number;
  tirionExit: number;
  outcome: string;
  logPath: string;
  permissions: string[];
  permissionCount?: number;
  reason?: string;
}

interface TirionJson {
  outcome?: { status?: string; reason?: string };
  final_text?: string;
  permissions?: { auto_approved?: unknown } | unknown;
}

function resolveBin(tirionBin: string | readonly string[]): { command: string; prefixArgs: string[] } {
  if (typeof tirionBin === "string") {
    return { command: tirionBin, prefixArgs: [] };
  }
  const [command, ...prefixArgs] = tirionBin;
  if (command === undefined || command.length === 0) {
    throw new Error("tirionBin must contain a command");
  }
  return { command, prefixArgs };
}

const START_ERROR_CODES = new Set(["ENOENT", "EINVAL", "EACCES"]);

function isStartFailure(error: unknown): boolean {
  const parts: unknown[] = [error];
  if (error !== null && typeof error === "object" && "cause" in error) {
    parts.push((error as { cause?: unknown }).cause);
  }
  for (const part of parts) {
    if (part !== null && typeof part === "object") {
      const code = (part as { code?: unknown }).code;
      if (typeof code === "string" && START_ERROR_CODES.has(code)) {
        return true;
      }
      const message = (part as { message?: unknown }).message;
      if (typeof message === "string" && message.toLowerCase().includes("not supported")) {
        return true;
      }
    } else if (typeof part === "string" && part.toLowerCase().includes("not supported")) {
      return true;
    }
  }
  return false;
}

function redactSecrets(value: string, secrets: readonly string[]): string {
  let result = value;
  for (const secret of secrets) {
    result = result.split(secret).join("***");
  }
  return result;
}

function stderrLines(stderr: string): string[] {
  return stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function parsePermissions(stderr: string): string[] {
  return stderrLines(stderr).filter((line) => line.startsWith("permission:"));
}

function parseAutoApprovedCount(permissions: unknown): number | undefined {
  if (permissions === null || typeof permissions !== "object" || Array.isArray(permissions)) {
    return undefined;
  }
  const raw = (permissions as Record<string, unknown>).auto_approved;
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return Math.trunc(raw);
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    return Number(raw.trim());
  }
  if (Array.isArray(raw)) {
    return raw.length;
  }
  return undefined;
}

function pickFailureDetail(stderr: string): string | undefined {
  const lines = stderrLines(stderr);
  const errorLines = lines.filter((line) => line.startsWith("error:"));
  if (errorLines.length > 0) {
    return errorLines[errorLines.length - 1];
  }
  return lines.find(
    (line) => !line.startsWith("tirion: session") && !line.startsWith("warning:"),
  );
}

function parseResult(stdout: string): { parsed?: TirionJson; error?: string } {
  const text = stdout.trim();
  if (text.length === 0) {
    return { error: "tirion produced no result JSON" };
  }
  try {
    const value: unknown = JSON.parse(text);
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return { error: "tirion result JSON is not an object" };
    }
    return { parsed: value as TirionJson };
  } catch (error) {
    return { error: `invalid tirion result JSON: ${(error as Error).message}` };
  }
}

export async function runTirion(options: TirionOptions): Promise<TirionResult> {
  const {
    jobId,
    workspace,
    task,
    timeoutSec = 900,
    maxModelRequests = 60,
    tirionBin = "tirion",
    runsDir = "runs/tirion",
  } = options;

  const { command, prefixArgs } = resolveBin(tirionBin);
  const tirionArgs = [
    ...prefixArgs,
    "-C",
    workspace,
    "--prompt",
    "-",
    "--format",
    "result-json",
    "--access",
    "workspace",
    "--prompt-permission-mode",
    "allow-and-record",
    "--timeout",
    String(timeoutSec),
    "--max-model-requests",
    String(maxModelRequests),
    "--ephemeral",
    "--quiet",
  ];
  const env: StringEnv = minimalEnv({ DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY });
  const secrets = [process.env.DEEPSEEK_API_KEY ?? "", ...(options.secrets ?? [])].filter(
    (secret) => secret.length > 0,
  );
  const timeoutMs = Math.max(1, Math.round(timeoutSec * 1000) + 60_000);

  mkdirSync(runsDir, { recursive: true });
  const promptPath = join(runsDir, `${jobId}.prompt.md`);
  const jsonPath = join(runsDir, `${jobId}.json`);
  const errPath = join(runsDir, `${jobId}.err`);
  writeFileSync(promptPath, task, "utf8");

  const logger =
    options.logger ??
    createLogger({
      dir: dirname(runsDir),
      secrets,
    });

  const profile = createShellSubagentProfile({
    id: "tirion",
    name: "Tirion",
    command,
    args: tirionArgs,
    cwd: workspace,
    env,
    timeoutMs,
  });
  const sandbox = new LocalSandbox({ mode: "local", root: workspace, inheritEnv: false });
  const runner = options.runner ?? new CommandSubagentRunner();

  let stdout = "";
  let stderr = "";
  let exitCode = -1;
  let timedOut = false;
  let pathUsed: "omega" | "exec" = "omega";
  let runnerError: string | undefined;
  let shouldFallback = false;

  try {
    const result: SubagentRunResult = await runner.run({ task, profile, sandbox, timeoutMs });
    stdout = result.stdout;
    stderr = result.stderr;
    exitCode = result.exitCode;
    timedOut = result.timedOut;
  } catch (error) {
    if (isStartFailure(error)) {
      shouldFallback = true;
    } else {
      runnerError = error instanceof Error ? error.message : String(error);
    }
  } finally {
    await sandbox.dispose().catch(() => undefined);
  }

  if (shouldFallback) {
    pathUsed = "exec";
    const fallback = await execRun(command, tirionArgs, {
      cwd: workspace,
      env,
      timeoutMs,
      stdin: task,
    });
    stdout = fallback.stdout;
    stderr = fallback.stderr;
    exitCode = fallback.exitCode ?? -1;
    timedOut = fallback.timedOut;
  }

  stdout = redactSecrets(stdout, secrets);
  stderr = redactSecrets(stderr, secrets);

  logger.log("Fixer", jobId, "tirion.path", { path: pathUsed });
  writeFileSync(jsonPath, stdout, "utf8");
  writeFileSync(errPath, stderr, "utf8");

  let diff: DiffStats = { changedFiles: [], linesChanged: 0 };
  try {
    diff = await diffStats(workspace);
  } catch {
    // A failed diff must not hide the Tirion failure reason.
  }

  const parsed = parseResult(stdout);
  const parsedStatus = parsed.parsed?.outcome?.status;
  const outcome = typeof parsedStatus === "string" ? parsedStatus : "";
  const summary = typeof parsed.parsed?.final_text === "string" ? parsed.parsed.final_text : "";
  const outcomeReason = parsed.parsed?.outcome?.reason;
  const permissions = parsePermissions(stderr);
  const jsonAutoApproved = parseAutoApprovedCount(parsed.parsed?.permissions);
  const permissionCount =
    permissions.length > 0 ? permissions.length : (jsonAutoApproved ?? 0);

  let reason: string | undefined;
  if (runnerError !== undefined) {
    reason = `tirion failed to run: ${runnerError}`;
  } else if (timedOut) {
    reason = `tirion timed out after ${timeoutSec}s`;
  } else if (exitCode !== 0) {
    const detail = pickFailureDetail(stderr) ?? outcomeReason ?? "";
    reason = `tirion exited with code ${exitCode}${detail.length > 0 ? `: ${detail}` : ""}`;
  } else if (parsed.error !== undefined) {
    reason = parsed.error;
  } else if (outcome !== "completed") {
    reason = `tirion outcome was "${outcome.length > 0 ? outcome : "missing"}"${outcomeReason !== undefined ? `: ${outcomeReason}` : ""}`;
  } else if (diff.changedFiles.length === 0) {
    reason = "tirion completed but made no changes";
  }

  const result: TirionResult = {
    ok: reason === undefined,
    summary,
    changedFiles: diff.changedFiles,
    linesChanged: diff.linesChanged,
    tirionExit: exitCode,
    outcome,
    logPath: jsonPath,
    permissions,
    permissionCount,
  };
  if (reason !== undefined) {
    result.reason = reason.length > 300 ? reason.slice(0, 300) : reason;
  }
  return result;
}
