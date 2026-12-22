import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createLogger, type LogFn, type Logger } from "../log/index.js";
import { TERMINAL, type Job, type JobState, type RunState, type TargetId } from "../types.js";

export interface StoredState {
  run: RunState | null;
  jobs: Job[];
}

export interface StartRunResult {
  resumed: boolean;
  run: RunState;
  state: StoredState;
}

export interface UpsertJobsResult {
  added: number;
  existing: number;
  jobs: Job[];
}

export type StoreLog = LogFn | Logger;

export interface StoreOptions {
  root?: string;
  dir?: string;
  logger?: StoreLog;
  log?: StoreLog;
  now?: () => number;
}

const TRANSITIONS: Record<JobState, readonly JobState[]> = {
  NEW: ["TRIAGED", "ISSUE_RAISED", "NEEDS_HUMAN"],
  TRIAGED: ["FIXING", "ISSUE_RAISED", "NEEDS_HUMAN"],
  FIXING: ["GATING", "FIXING", "FAILED"],
  GATING: ["MERGED", "READY", "FIXING", "FAILED"],
  MERGED: [],
  READY: [],
  ISSUE_RAISED: [],
  NEEDS_HUMAN: [],
  FAILED: [],
};

function resolveLog(sink: StoreLog | undefined): LogFn | undefined {
  if (sink === undefined) {
    return undefined;
  }
  return typeof sink === "function" ? sink : sink.log;
}

function writeJsonAtomic(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmp, file);
}

function normalizeRawState(value: unknown): StoredState {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid state.json: expected an object");
  }
  const record = value as Record<string, unknown>;
  const jobs = Array.isArray(record.jobs) ? (record.jobs as Job[]) : [];
  if ("run" in record) {
    return { run: (record.run as RunState | null) ?? null, jobs };
  }
  if (typeof record.runId === "string") {
    const { jobs: _jobs, ...run } = record;
    void _jobs;
    return { run: run as unknown as RunState, jobs };
  }
  return { run: null, jobs };
}

export class Store {
  readonly root: string;
  readonly stateDir: string;
  readonly stateFile: string;
  readonly checkpointDir: string;
  private readonly log: LogFn;
  private readonly now: () => number;

  constructor(rootOrOptions: string | StoreOptions = {}, maybeLog?: StoreLog) {
    const opts: StoreOptions =
      typeof rootOrOptions === "string" ? { root: rootOrOptions } : rootOrOptions;
    this.root = opts.root ?? (opts.dir !== undefined ? dirname(opts.dir) : process.cwd());
    this.stateDir = opts.dir ?? join(this.root, ".tron");
    this.stateFile = join(this.stateDir, "state.json");
    this.checkpointDir = join(this.stateDir, "checkpoints");
    this.now = opts.now ?? Date.now;
    this.log =
      resolveLog(opts.logger ?? opts.log ?? maybeLog) ??
      createLogger({ dir: join(this.root, "runs") }).log;
  }

  load(): StoredState {
    let raw: string;
    try {
      raw = readFileSync(this.stateFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { run: null, jobs: [] };
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(`Invalid JSON in ${this.stateFile}: ${(error as Error).message}`);
    }
    return normalizeRawState(parsed);
  }

  private save(state: StoredState): void {
    writeJsonAtomic(this.stateFile, state);
  }

  startRun(until: string): StartRunResult {
    const state = this.load();
    const nowMs = this.now();
    const existing = state.run;
    const existingUntil = existing === undefined || existing === null ? NaN : Date.parse(existing.until);
    const unfinished =
      existing !== undefined &&
      existing !== null &&
      (existing.current !== undefined || (!Number.isNaN(existingUntil) && existingUntil > nowMs));

    if (unfinished && existing !== null && existing !== undefined) {
      const resumed: RunState = { ...existing, restarts: existing.restarts + 1 };
      const next: StoredState = { run: resumed, jobs: state.jobs };
      this.save(next);
      this.log("NightShift", null, "run.resumed", { runId: resumed.runId, restarts: resumed.restarts });
      return { resumed: true, run: resumed, state: next };
    }

    const run: RunState = {
      runId: randomUUID(),
      startedAt: new Date(nowMs).toISOString(),
      until,
      restarts: 0,
      cycles: 0,
    };
    const next: StoredState = { run, jobs: state.jobs };
    this.save(next);
    this.log("NightShift", null, "run.started", { runId: run.runId, until });
    return { resumed: false, run, state: next };
  }

  setCurrent(current: RunState["current"] | null | undefined): RunState;
  setCurrent(
    targetId: TargetId,
    phase: NonNullable<RunState["current"]>["phase"],
    jobId?: string,
  ): RunState;
  setCurrent(
    currentOrTargetId: RunState["current"] | null | TargetId,
    phase?: NonNullable<RunState["current"]>["phase"],
    jobId?: string,
  ): RunState {
    const state = this.load();
    if (state.run === null) {
      throw new Error("Cannot set current state without an active run");
    }
    if (typeof currentOrTargetId === "string") {
      state.run = {
        ...state.run,
        current: {
          targetId: currentOrTargetId,
          phase: phase ?? "scan",
          ...(jobId !== undefined ? { jobId } : {}),
        },
      };
    } else if (currentOrTargetId === null || currentOrTargetId === undefined) {
      const { current: _current, ...rest } = state.run;
      void _current;
      state.run = rest;
    } else {
      state.run = { ...state.run, current: currentOrTargetId };
    }
    this.save(state);
    return state.run;
  }

  upsertJobs(jobs: readonly Job[]): UpsertJobsResult {
    const state = this.load();
    const seen = new Set(state.jobs.map((job) => job.id));
    const added: Job[] = [];
    let existing = 0;
    for (const job of jobs) {
      if (seen.has(job.id)) {
        existing += 1;
        continue;
      }
      seen.add(job.id);
      const copy: Job = {
        ...job,
        finding: { ...job.finding, tags: [...job.finding.tags] },
        history: job.history.map((entry) => ({ ...entry })),
      };
      state.jobs.push(copy);
      added.push(copy);
    }
    this.save(state);
    return { added: added.length, existing, jobs: added };
  }

  transition(
    jobId: string,
    to: JobState,
    note?: string,
    patch?: Partial<Job>,
  ): Job {
    const state = this.load();
    const job = state.jobs.find((candidate) => candidate.id === jobId);
    if (job === undefined) {
      throw new Error(`Unknown job: ${jobId}`);
    }
    const from = job.state;
    if (TERMINAL.includes(from)) {
      throw new Error(`Cannot reopen terminal job ${jobId} (${from})`);
    }
    if (!TRANSITIONS[from].includes(to)) {
      throw new Error(`Illegal transition for job ${jobId}: ${from} -> ${to}`);
    }
    if (patch !== undefined) {
      if (patch.decision !== undefined) job.decision = patch.decision;
      if (patch.attempts !== undefined) job.attempts = patch.attempts;
      if (patch.branch !== undefined) job.branch = patch.branch;
      if (patch.prNumber !== undefined) job.prNumber = patch.prNumber;
      if (patch.issueNumber !== undefined) job.issueNumber = patch.issueNumber;
      if (patch.lastError !== undefined) job.lastError = patch.lastError;
    }
    job.history.push({
      at: new Date(this.now()).toISOString(),
      from,
      to,
      ...(note !== undefined ? { note } : {}),
    });
    job.state = to;
    this.save(state);
    this.log("Store", jobId, "job.state", {
      from,
      to,
      ...(note !== undefined ? { note } : {}),
    });
    return job;
  }

  incrementCycles(): RunState {
    const state = this.load();
    if (state.run === null) {
      throw new Error("Cannot increment cycles without an active run");
    }
    state.run = { ...state.run, cycles: state.run.cycles + 1 };
    this.save(state);
    return state.run;
  }

  endRun(): RunState {
    const state = this.load();
    if (state.run === null) {
      throw new Error("Cannot end run without an active run");
    }
    const until = new Date(this.now()).toISOString();
    const { current: _current, ...rest } = state.run;
    void _current;
    const ended: RunState = { ...rest, until };
    state.run = ended;
    this.save(state);
    this.log("NightShift", null, "run.finished", { runId: ended.runId, until });
    return ended;
  }

  saveCheckpoint(workflowRunId: string, checkpoint: unknown): void {
    writeJsonAtomic(join(this.checkpointDir, `${workflowRunId}.json`), checkpoint);
  }

  loadCheckpoint<T = unknown>(workflowRunId: string): T | null {
    const file = join(this.checkpointDir, `${workflowRunId}.json`);
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw error;
    }
    try {
      return JSON.parse(raw) as T;
    } catch (error) {
      throw new Error(`Invalid JSON in checkpoint ${file}: ${(error as Error).message}`);
    }
  }

  clearCheckpoint(workflowRunId: string): void {
    rmSync(join(this.checkpointDir, `${workflowRunId}.json`), { force: true });
  }
}

export function createStore(options?: string | StoreOptions): Store {
  return new Store(options);
}
