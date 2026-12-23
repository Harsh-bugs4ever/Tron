import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  agentsMdCachePath,
  needsOnboarding as defaultNeedsOnboarding,
} from "../agents/cartographer.js";
import {
  defaultPolicy,
  extractNoGoPathsFromAgentsMd,
  loadPolicy as defaultLoadPolicy,
} from "../agents/guardrails.js";
import {
  fetchReadyPrStates as defaultFetchReadyPrStates,
  postReport as defaultPostReport,
  writeReport as defaultWriteReport,
  type ReportLogLine,
} from "../agents/reporter.js";
import { scan as defaultScan } from "../agents/scanner.js";
import {
  loadProfile as defaultLoadProfile,
  survey as defaultSurvey,
  testCommandFor as defaultTestCommandFor,
} from "../agents/surveyor.js";
import { triage as defaultTriage } from "../agents/triage.js";
import type { TronConfig } from "../config.js";
import { createLogger, type LogFn, type Logger } from "../log/index.js";
import { Store } from "../state/store.js";
import { defaultSleep, type SleepFn } from "../tools/http.js";
import { createGitHubClient, type GitHubClient } from "../tools/github.js";
import {
  createSonarClient,
  type SonarClient,
  type SonarConfig,
} from "../tools/sonar.js";
import {
  defaultWorkspaceRoot,
  ensureWorkspace as defaultEnsureWorkspace,
  resetToDefault,
} from "../tools/workspace.js";
import type { Policy, RunState } from "../types.js";
import { parseUntil } from "./cli-support.js";
import { runJob as defaultRunJob, type JobWorkflowGitHub } from "./job.js";
import {
  runOnboarding as defaultRunOnboarding,
  type OnboardingGitHub,
} from "./onboarding.js";

export { parseUntil, parsePositiveInt } from "./cli-support.js";

export type NightShiftLog = LogFn | Logger;
export type NightShiftGitHub = GitHubClient;
export type NightShiftSonar = SonarClient | SonarConfig;

export interface NightShiftOptions {
  config: TronConfig;
  until?: string;
  fresh?: boolean;
  cycleMinutes?: number;
  maxCycles?: number;
  store?: Store;
  logger?: NightShiftLog;
  log?: NightShiftLog;
  github?: NightShiftGitHub;
  sonar?: NightShiftSonar;
  now?: () => number;
  sleep?: SleepFn;
  exit?: (code: number) => void;
  root?: string;
  workspaceRoot?: string;
  onboarding?: typeof defaultRunOnboarding;
  runOnboarding?: typeof defaultRunOnboarding;
  survey?: typeof defaultSurvey;
  scan?: typeof defaultScan;
  triage?: typeof defaultTriage;
  runJob?: typeof defaultRunJob;
  writeReport?: typeof defaultWriteReport;
  postReport?: typeof defaultPostReport;
  fetchReadyPrStates?: typeof defaultFetchReadyPrStates;
  ensureWorkspace?: typeof defaultEnsureWorkspace;
  resetWorkspace?: typeof resetToDefault;
  loadProfile?: typeof defaultLoadProfile;
  loadPolicy?: typeof defaultLoadPolicy;
  needsOnboarding?: typeof defaultNeedsOnboarding;
  testCommandFor?: typeof defaultTestCommandFor;
  readLogLines?: (
    root: string,
  ) => readonly ReportLogLine[] | Promise<readonly ReportLogLine[]>;
}

export interface NightShiftResult {
  interrupted: boolean;
  exitCode: number;
  run: RunState | null;
}

const FORTY_MINUTES_MS = 40 * 60 * 1000;

function resolveLog(sink: NightShiftLog | undefined): LogFn {
  if (sink === undefined) {
    return () => undefined;
  }
  return typeof sink === "function" ? sink : sink.log;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "string") {
    return error;
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function readTextFile(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

export function readNightLogLines(root: string = process.cwd()): string[] {
  const text = readTextFile(join(root, "runs", "tron-night.log"));
  if (text === undefined) {
    return [];
  }
  return text.split(/\r?\n/).filter((line) => line.trim().length > 0);
}

export async function runNightShift(opts: NightShiftOptions): Promise<NightShiftResult> {
  const { config } = opts;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? defaultSleep;
  const root = opts.root ?? process.cwd();

  if (!process.env.DEEPSEEK_API_KEY) {
    process.env.DEEPSEEK_API_KEY = config.deepseekKey;
  }

  const sink = opts.logger ?? opts.log;
  const log =
    sink === undefined
      ? createLogger({
          dir: "runs",
          secrets: [config.sonarToken, config.githubToken, config.deepseekKey],
        }).log
      : resolveLog(sink);

  const store =
    opts.store ?? new Store({ root, log, now });
  const github =
    opts.github ??
    createGitHubClient({
      token: config.githubToken,
      ...(opts.sleep !== undefined ? { sleep: opts.sleep } : {}),
    });
  const sonar =
    opts.sonar ??
    createSonarClient({
      token: config.sonarToken,
      ...(opts.sleep !== undefined ? { sleep: opts.sleep } : {}),
    });

  const onboardingFn = opts.onboarding ?? opts.runOnboarding ?? defaultRunOnboarding;
  const surveyFn = opts.survey ?? defaultSurvey;
  const scanFn = opts.scan ?? defaultScan;
  const triageFn = opts.triage ?? defaultTriage;
  const runJobFn = opts.runJob ?? defaultRunJob;
  const writeReportFn = opts.writeReport ?? defaultWriteReport;
  const postReportFn = opts.postReport ?? defaultPostReport;
  const fetchReadyPrStatesFn = opts.fetchReadyPrStates ?? defaultFetchReadyPrStates;
  const ensureWorkspaceFn = opts.ensureWorkspace ?? defaultEnsureWorkspace;
  const resetWorkspaceFn = opts.resetWorkspace ?? resetToDefault;
  const loadProfileFn = opts.loadProfile ?? defaultLoadProfile;
  const loadPolicyFn = opts.loadPolicy ?? defaultLoadPolicy;
  const needsOnboardingFn = opts.needsOnboarding ?? defaultNeedsOnboarding;
  const testCommandForFn = opts.testCommandFor ?? defaultTestCommandFor;

  const profileLocation = (): { root?: string } =>
    opts.root !== undefined ? { root: opts.root } : {};
  const loadProfileFor = (targetId: string): ReturnType<typeof loadProfileFn> =>
    opts.root !== undefined
      ? loadProfileFn(targetId, { root: opts.root })
      : loadProfileFn(targetId);
  const cachePathFor = (targetId: string): string =>
    opts.root !== undefined
      ? agentsMdCachePath(targetId, { root: opts.root })
      : agentsMdCachePath(targetId);

  const exitFn = opts.exit ?? ((code: number) => process.exit(code));
  let interrupted = false;
  let exitRequested = false;
  let resolveStop: (() => void) | undefined;
  const stopPromise = new Promise<void>((resolve) => {
    resolveStop = resolve;
  });
  const handleSignal = (signal: "SIGINT" | "SIGTERM"): void => {
    if (exitRequested) {
      return;
    }
    exitRequested = true;
    interrupted = true;
    log("NightShift", null, "run.interrupted", { signal });
    resolveStop?.();
    exitFn(130);
  };
  const onSigint = (): void => handleSignal("SIGINT");
  const onSigterm = (): void => handleSignal("SIGTERM");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);

  try {
    const existingBefore = store.load().run;
    if (opts.fresh === true && existingBefore !== null) {
      store.endRun();
    }
    const nowMs = now();
    const existingAfter = store.load().run;
    const resuming =
      opts.fresh !== true &&
      existingAfter !== null &&
      (existingAfter.current !== undefined || Date.parse(existingAfter.until) > nowMs);
    const untilArg = resuming
      ? existingAfter.until
      : parseUntil(opts.until ?? "+6h", nowMs);
    const started = store.startRun(untilArg);
    const untilMs = Date.parse(started.run.until);
    const cycleMinutes = opts.cycleMinutes ?? 45;
    const maxCycles = opts.maxCycles;
    let cyclesCompleted = 0;

    const writeAndPostReport = async (): Promise<void> => {
      try {
        const logLines =
          opts.readLogLines !== undefined
            ? await opts.readLogLines(root)
            : readNightLogLines(root);
        const state = store.load();
        let prStates: Record<number, { state: string; merged: boolean }> | undefined;
        try {
          prStates = await fetchReadyPrStatesFn(state, github, { targets: config.targets });
        } catch (error) {
          log("NightShift", null, "error", {
            phase: "report",
            message: errorMessage(error),
          });
        }
        const written = await writeReportFn(state, logLines, {
          dir: root,
          targets: config.targets,
          log,
          model: config.model,
          now: now(),
          ...(prStates !== undefined ? { prStates } : {}),
        });
        await postReportFn(
          { date: written.date, content: written.content },
          { github, reportRepo: config.reportRepo, log },
        );
      } catch (error) {
        if (exitRequested) {
          throw error;
        }
        log("NightShift", null, "error", {
          phase: "report",
          message: errorMessage(error),
        });
      }
    };

    while (
      !interrupted &&
      now() < untilMs &&
      (maxCycles === undefined || cyclesCompleted < maxCycles)
    ) {
      const cycleStart = now();
      const currentRun = store.incrementCycles();
      log("NightShift", null, "cycle.started", {
        cycle: currentRun.cycles,
        runId: currentRun.runId,
        until: currentRun.until,
      });
      const issueCounter = new Map<string, number>();

      for (const target of config.targets) {
        try {
          const ws = await ensureWorkspaceFn(target, {
            root: opts.workspaceRoot ?? defaultWorkspaceRoot(),
            ...(opts.ensureWorkspace === undefined ? { log } : {}),
          });
          await resetWorkspaceFn(ws, target.defaultBranch, {
            ...(opts.resetWorkspace === undefined ? { log } : {}),
          });
          log("NightShift", null, "workspace.reset", {
            targetId: target.id,
            branch: target.defaultBranch,
          });
          store.setCurrent(target.id, "onboard");
          const initialProfile = loadProfileFor(target.id);
          const needs =
            initialProfile === null ||
            (await needsOnboardingFn(target, ws, github));
          if (needs) {
            await onboardingFn(target, {
              target,
              ws,
              store,
              github: github as OnboardingGitHub,
              model: config.model,
              log,
              ...profileLocation(),
              ...(surveyFn !== undefined ? { survey: surveyFn } : {}),
            });
          }
          let profile = loadProfileFor(target.id);
          if (target.install !== false && !existsSync(join(ws, "node_modules"))) {
            profile = await surveyFn(target, ws, {
              log,
              ...profileLocation(),
            });
            log("Surveyor", null, "onboard.resurveyed", {
              targetId: target.id,
              workspace: ws,
            });
          }
          const cachedAgents = readTextFile(cachePathFor(target.id));

          store.setCurrent(target.id, "scan");
          const policyPath = join(ws, "tron.policy.json");
          let policy: Policy;
          if (existsSync(policyPath)) {
            policy = loadPolicyFn(ws);
          } else {
            policy = defaultPolicy(extractNoGoPathsFromAgentsMd(cachedAgents ?? ""));
          }
          const extraNoGoPaths = target.extraNoGoPaths ?? [];
          if (extraNoGoPaths.length > 0) {
            policy = {
              ...policy,
              noGoPaths: Array.from(new Set([...policy.noGoPaths, ...extraNoGoPaths])),
            };
          }
          await scanFn(target, ws, { sonar, store, log, policy });

          store.setCurrent(target.id, "triage");
          const newJobs = store
            .load()
            .jobs.filter((job) => job.targetId === target.id && job.state === "NEW");
          for (const job of newJobs) {
            try {
              await triageFn(job, {
                policy,
                ws,
                store,
                github,
                model: config.model,
                log,
                target,
                repo: target.repo,
                issueCounter,
              });
            } catch (error) {
              if (exitRequested) {
                throw error;
              }
              log("NightShift", job.id, "error", {
                targetId: target.id,
                phase: "triage",
                message: errorMessage(error),
              });
            }
          }

          store.setCurrent(target.id, "jobs");
          const targetJobs = store
            .load()
            .jobs.filter((job) => job.targetId === target.id);
          const leftovers = targetJobs.filter(
            (job) => job.state === "FIXING" || job.state === "GATING",
          );
          const triaged = targetJobs.filter(
            (job) => job.state === "TRIAGED" && job.decision?.action === "AUTO_FIX",
          );
          const cap = Math.max(0, policy.autoFixPerCycle);
          const jobsToRun = [...leftovers, ...triaged.slice(0, cap)];
          const testCommand = profile !== null ? testCommandForFn(profile) : undefined;
          const baselineFailures = profile?.baselineFailures ?? [];

          for (const job of jobsToRun) {
            const remainingMs = untilMs - now();
            if (remainingMs < FORTY_MINUTES_MS) {
              log("NightShift", null, "jobs.skipped_time", {
                targetId: target.id,
                remainingMs,
              });
              break;
            }
            store.setCurrent(target.id, "jobs", job.id);
            try {
              await runJobFn(job, {
                target,
                ws,
                policy,
                store,
                github: github as JobWorkflowGitHub,
                sonar,
                log,
                testCommand,
                baselineFailures,
                agentsMd: cachedAgents,
                runsDir: "runs/tirion",
              });
            } catch (error) {
              if (exitRequested) {
                throw error;
              }
              log("NightShift", job.id, "error", {
                targetId: target.id,
                phase: "jobs",
                message: errorMessage(error),
              });
            }
          }
        } catch (error) {
          if (exitRequested) {
            throw error;
          }
          log("NightShift", null, "error", {
            targetId: target.id,
            message: errorMessage(error),
          });
        }
      }

      cyclesCompleted += 1;
      await writeAndPostReport();
      const nextCycleAt = cycleStart + cycleMinutes * 60_000;
      const wakeAt = Math.min(nextCycleAt, untilMs);
      const currentNow = now();
      if (
        !interrupted &&
        wakeAt > currentNow &&
        (maxCycles === undefined || cyclesCompleted < maxCycles)
      ) {
        await Promise.race([sleep(wakeAt - currentNow), stopPromise]);
        if (interrupted) {
          break;
        }
      }
    }

    if (interrupted) {
      return { interrupted: true, exitCode: 130, run: store.load().run };
    }

    await writeAndPostReport();
    const ended = store.endRun();
    return { interrupted: false, exitCode: 0, run: ended };
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  }
}
