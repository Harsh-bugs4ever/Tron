import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { fetchReadyPrStates, postReport, writeReport } from "./agents/reporter.js";
import { loadConfig, loadTargets, type TronConfig } from "./config.js";
import { createLogger, type LogFn, type Logger } from "./log/index.js";
import { createStore } from "./state/store.js";
import { createGitHubClient } from "./tools/github.js";
import {
  UsageError,
  formatStatus,
  parsePositiveInt,
  parseUntil,
  selectTargets,
} from "./workflow/cli-support.js";
import { readNightLogLines, runNightShift } from "./workflow/night-shift.js";

export { parseUntil };

let runLog: LogFn = createLogger({ dir: "runs" }).log;
let errorHandlersInstalled = false;

function createRunLogger(config: TronConfig): Logger {
  const logger = createLogger({
    dir: "runs",
    secrets: [config.sonarToken, config.githubToken, config.deepseekKey],
  });
  runLog = logger.log;
  return logger;
}

function installErrorHandlers(): void {
  if (errorHandlersInstalled) {
    return;
  }
  errorHandlersInstalled = true;
  const handle = (source: string) => (reason: unknown): void => {
    const message =
      reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
    try {
      runLog("NightShift", null, "error", { source, message });
    } catch {
      // Never mask the original failure with a logging error.
    }
    process.exit(1);
  };
  process.on("unhandledRejection", handle("unhandledRejection"));
  process.on("uncaughtException", handle("uncaughtException"));
}

const RUN_OPTIONS = {
  targets: { type: "string" },
  until: { type: "string" },
  "cycle-minutes": { type: "string" },
  "max-cycles": { type: "string" },
  fresh: { type: "boolean" },
} as const;

function parseArgsError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string" &&
    (error as { code: string }).code.startsWith("ERR_PARSE_ARGS")
  );
}

async function runCommand(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: RUN_OPTIONS,
    allowPositionals: false,
    strict: true,
  });
  if (values.until === undefined) {
    throw new UsageError("Missing required option --until");
  }
  let untilIso: string;
  try {
    untilIso = parseUntil(values.until, Date.now());
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const cycleMinutes = parsePositiveInt(values["cycle-minutes"], "cycle-minutes");
  const maxCycles = parsePositiveInt(values["max-cycles"], "max-cycles");
  const selectedTargets = selectTargets(loadTargets(), values.targets);
  const config = loadConfig();
  const logger = createRunLogger(config);
  const configTargets = new Map(config.targets.map((target) => [target.id, target]));
  const targets = selectedTargets.map((target) => configTargets.get(target.id) ?? target);
  const result = await runNightShift({
    config: { ...config, targets },
    logger,
    until: untilIso,
    ...(cycleMinutes !== undefined ? { cycleMinutes } : {}),
    ...(maxCycles !== undefined ? { maxCycles } : {}),
    fresh: values.fresh === true,
  });
  return result.exitCode;
}

function statusCommand(): number {
  const targets = loadTargets();
  const store = createStore({ root: process.cwd(), log: () => undefined });
  console.log(formatStatus(store.load(), targets));
  return 0;
}

async function reportCommand(): Promise<number> {
  const config = loadConfig();
  if (!process.env.DEEPSEEK_API_KEY) {
    process.env.DEEPSEEK_API_KEY = config.deepseekKey;
  }
  const logger = createRunLogger(config);
  const log = logger.log;
  const store = createStore({ root: process.cwd(), log });
  const logLines = readNightLogLines(process.cwd());
  const state = store.load();
  const github = createGitHubClient({ token: config.githubToken });
  let prStates: Record<number, { state: string; merged: boolean }> | undefined;
  try {
    prStates = await fetchReadyPrStates(state, github, { targets: config.targets });
  } catch (error) {
    log("NightShift", null, "error", {
      phase: "report",
      message: error instanceof Error ? error.message : String(error),
    });
  }
  const written = await writeReport(state, logLines, {
    dir: process.cwd(),
    targets: config.targets,
    log,
    model: config.model,
    ...(prStates !== undefined ? { prStates } : {}),
  });
  await postReport(
    { date: written.date, content: written.content },
    { github, reportRepo: config.reportRepo, log },
  );
  console.log(written.path);
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  installErrorHandlers();
  const [command, ...rest] = argv;
  try {
    if (command === "run") {
      return await runCommand(rest);
    }
    if (command === "status") {
      parseArgs({ args: rest, options: {}, allowPositionals: false, strict: true });
      return statusCommand();
    }
    if (command === "report") {
      parseArgs({ args: rest, options: {}, allowPositionals: false, strict: true });
      return await reportCommand();
    }
    throw new UsageError(`Unknown command "${command ?? ""}". Usage: tron run|status|report`);
  } catch (error) {
    if (error instanceof UsageError || parseArgsError(error)) {
      console.error(error instanceof Error ? error.message : String(error));
      return 2;
    }
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  try {
    return pathToFileURL(resolve(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
