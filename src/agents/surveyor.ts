import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { LogFn, Logger } from "../log/index.js";
import {
  minimalEnv,
  run as execRun,
  runPackageScript,
  type RunResult,
  type StringEnv,
} from "../tools/exec.js";
import type { ConfirmedCommand, RepoProfile, Target } from "../types.js";

export type SurveyorLog = LogFn | Logger;
export type CommandRunner = typeof execRun;
export type ScriptRunner = typeof runPackageScript;

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const INSTALL_SKIPPED_CMD = "install (skipped)";

export interface SurveyRunnerOverrides {
  run?: CommandRunner;
  runScript?: ScriptRunner;
}

export interface SurveyOptions {
  /** Tron root directory that holds `.tron/` (defaults to process.cwd()). */
  root?: string;
  cwd?: string;
  log?: SurveyorLog;
  logger?: SurveyorLog;
  timeoutMs?: number;
  env?: StringEnv;
  run?: CommandRunner;
  exec?: CommandRunner;
  execRun?: CommandRunner;
  runCommand?: CommandRunner;
  runScript?: ScriptRunner;
  runPackageScript?: ScriptRunner;
  runner?: SurveyRunnerOverrides;
  now?: () => number;
}

export interface ProfileLocation {
  root?: string;
  cwd?: string;
}

function resolveLog(sink: SurveyorLog | undefined): LogFn {
  if (sink === undefined) {
    return () => undefined;
  }
  return typeof sink === "function" ? sink : sink.log;
}

function resolveRoot(opts: ProfileLocation = {}): string {
  return opts.root ?? opts.cwd ?? process.cwd();
}

function resolveRun(opts: SurveyOptions): CommandRunner {
  return (
    opts.run ??
    opts.exec ??
    opts.execRun ??
    opts.runCommand ??
    opts.runner?.run ??
    execRun
  );
}

function resolveScript(opts: SurveyOptions): ScriptRunner {
  return (
    opts.runScript ??
    opts.runPackageScript ??
    opts.runner?.runScript ??
    runPackageScript
  );
}

function readPackageJson(ws: string): { exists: boolean; scripts: Record<string, string> } {
  const file = join(ws, "package.json");
  if (!existsSync(file)) {
    return { exists: false, scripts: {} };
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    const rawScripts =
      parsed !== null && typeof parsed === "object" && "scripts" in parsed
        ? (parsed as { scripts?: unknown }).scripts
        : undefined;
    const scripts: Record<string, string> = {};
    if (rawScripts !== null && typeof rawScripts === "object") {
      for (const [name, value] of Object.entries(rawScripts as Record<string, unknown>)) {
        if (typeof value === "string") {
          scripts[name] = value;
        }
      }
    }
    return { exists: true, scripts };
  } catch {
    return { exists: true, scripts: {} };
  }
}

function hasScript(scripts: Record<string, string>, name: string): boolean {
  return Object.prototype.hasOwnProperty.call(scripts, name);
}

export function detectPackageManager(ws: string): RepoProfile["packageManager"] {
  if (existsSync(join(ws, "pnpm-lock.yaml"))) {
    return "pnpm";
  }
  if (existsSync(join(ws, "yarn.lock"))) {
    return "yarn";
  }
  return "npm";
}

export function detectLanguage(
  ws: string,
  hasPackageJson: boolean,
): RepoProfile["language"] {
  if (existsSync(join(ws, "tsconfig.json"))) {
    return "typescript";
  }
  if (hasPackageJson) {
    return "javascript";
  }
  return "other";
}

function installArgs(pm: RepoProfile["packageManager"]): string[] {
  if (pm === "pnpm") {
    return ["install", "--frozen-lockfile"];
  }
  if (pm === "yarn") {
    return ["install", "--frozen-lockfile"];
  }
  return ["ci"];
}

function installDisplay(pm: RepoProfile["packageManager"]): string {
  return `${pm} ${installArgs(pm).join(" ")}`;
}

function runInstallCommand(
  pm: RepoProfile["packageManager"],
  ws: string,
  runCommand: CommandRunner,
  env: StringEnv,
  timeoutMs: number,
): Promise<RunResult> {
  const args = installArgs(pm);
  const options = { cwd: ws, env, timeoutMs };
  if (process.platform === "win32") {
    const cmdExe = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");
    return runCommand(cmdExe, ["/d", "/s", "/c", pm, ...args], options);
  }
  return runCommand(pm, args, options);
}

async function executeCommand(
  cmd: string,
  run: () => Promise<RunResult>,
  now: () => number,
): Promise<ConfirmedCommand> {
  const startedAt = now();
  try {
    const result = await run();
    const exitCode = result.exitCode ?? -1;
    return {
      cmd,
      ok: !result.timedOut && exitCode === 0,
      exitCode,
      ms: result.ms,
    };
  } catch {
    return {
      cmd,
      ok: false,
      exitCode: -1,
      ms: Math.max(0, now() - startedAt),
    };
  }
}

export function profilePath(targetId: string, opts: ProfileLocation = {}): string {
  return join(resolveRoot(opts), ".tron", "profiles", `${targetId}.json`);
}

export function saveProfile(profile: RepoProfile, opts: ProfileLocation = {}): string {
  const file = profilePath(profile.targetId, opts);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(profile, null, 2)}\n`, "utf8");
  renameSync(tmp, file);
  return file;
}

export function loadProfile(
  targetId: string,
  opts: ProfileLocation | string = {},
): RepoProfile | null {
  const location: ProfileLocation = typeof opts === "string" ? { root: opts } : opts;
  const file = profilePath(targetId, location);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
  return JSON.parse(raw) as RepoProfile;
}

export async function survey(
  target: Target,
  ws: string,
  opts: SurveyOptions = {},
): Promise<RepoProfile> {
  const log = resolveLog(opts.log ?? opts.logger);
  const runCommand = resolveRun(opts);
  const runScript = resolveScript(opts);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const env = opts.env ?? minimalEnv();
  const now = opts.now ?? Date.now;

  const pkg = readPackageJson(ws);
  const packageManager = detectPackageManager(ws);
  const language = detectLanguage(ws, pkg.exists);

  let install: ConfirmedCommand;
  if (target.install === false) {
    install = { cmd: INSTALL_SKIPPED_CMD, ok: true, exitCode: 0, ms: 0 };
  } else {
    install = await executeCommand(
      installDisplay(packageManager),
      () => runInstallCommand(packageManager, ws, runCommand, env, timeoutMs),
      now,
    );
  }

  const profile: RepoProfile = {
    targetId: target.id,
    language,
    packageManager,
    install,
    baselineFailures: [],
    surveyedAt: new Date(now()).toISOString(),
  };

  const runScriptCommand = async (script: string): Promise<ConfirmedCommand> => {
    const cmd = `${packageManager} run ${script}`;
    return executeCommand(
      cmd,
      () => runScript(packageManager, script, { cwd: ws, env, timeoutMs }),
      now,
    );
  };

  if (hasScript(pkg.scripts, "build")) {
    profile.build = await runScriptCommand("build");
  }
  if (hasScript(pkg.scripts, "lint")) {
    profile.lint = await runScriptCommand("lint");
  }
  const testScript = target.testScript === undefined ? "test" : target.testScript;
  if (testScript !== null && hasScript(pkg.scripts, testScript)) {
    const test = await runScriptCommand(testScript);
    profile.test = test;
    if (!test.ok) {
      profile.baselineFailures.push("test");
    }
  }

  saveProfile(profile, { root: resolveRoot(opts) });
  log("Surveyor", null, "onboard.surveyed", {
    targetId: target.id,
    language,
    packageManager,
    install: install.ok,
    build: profile.build?.ok ?? null,
    lint: profile.lint?.ok ?? null,
    test: profile.test?.ok ?? null,
    baselineFailures: profile.baselineFailures,
  });

  return profile;
}

const RUN_SCRIPT_PATTERN = /(?:^|\s)run\s+("[^"]+"|'[^']+'|\S+)\s*$/;

function scriptFromCommand(cmd: string): string | undefined {
  const match = RUN_SCRIPT_PATTERN.exec(cmd.trim());
  if (match === null) {
    return undefined;
  }
  const raw = match[1]!;
  const quoted =
    (raw.startsWith("\"") && raw.endsWith("\"")) ||
    (raw.startsWith("'") && raw.endsWith("'"));
  const script = quoted ? raw.slice(1, -1) : raw;
  return script.length > 0 ? script : undefined;
}

export interface TestCommand {
  pm: RepoProfile["packageManager"];
  script: string;
}

export function testCommandFor(profile: RepoProfile): TestCommand | undefined {
  if (profile.test === undefined || !profile.test.ok) {
    return undefined;
  }
  const script = scriptFromCommand(profile.test.cmd) ?? "test";
  return { pm: profile.packageManager, script };
}
