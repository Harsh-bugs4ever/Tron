import type { StoredState } from "../state/store.js";
import type { JobState, Target } from "../types.js";

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

const DURATION_PATTERN = /^\+?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i;

export function parseUntil(value: string, now: number | Date = Date.now()): string {
  const baseMs = now instanceof Date ? now.getTime() : now;
  if (!Number.isFinite(baseMs)) {
    throw new Error("parseUntil requires a finite 'now' time");
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error("Invalid --until value: expected +6h, +30m or ISO time");
  }
  if (trimmed.startsWith("+")) {
    const match = DURATION_PATTERN.exec(trimmed);
    const hasUnit =
      match !== null &&
      (match[1] !== undefined || match[2] !== undefined || match[3] !== undefined);
    if (!hasUnit) {
      throw new Error(`Invalid --until value "${value}": expected +6h, +30m or ISO time`);
    }
    const hours = Number(match[1] ?? 0);
    const minutes = Number(match[2] ?? 0);
    const seconds = Number(match[3] ?? 0);
    const deltaMs = hours * 3_600_000 + minutes * 60_000 + seconds * 1_000;
    return new Date(baseMs + deltaMs).toISOString();
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    throw new Error(`Invalid --until value "${value}": expected +6h, +30m or ISO time`);
  }
  return new Date(parsed).toISOString();
}

export function parsePositiveInt(value: string | undefined, name: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new UsageError(`Invalid --${name} value "${value}": expected a positive integer`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new UsageError(`Invalid --${name} value "${value}": expected a positive integer`);
  }
  return parsed;
}

export function selectTargets(all: readonly Target[], spec?: string): Target[] {
  if (spec === undefined || spec.trim().length === 0) {
    return [...all];
  }
  const ids = Array.from(
    new Set(
      spec
        .split(",")
        .map((value) => value.trim())
        .filter((value) => value.length > 0),
    ),
  );
  const byId = new Map(all.map((target) => [target.id, target]));
  const unknown = ids.filter((id) => !byId.has(id));
  if (unknown.length > 0) {
    const known = all.map((target) => target.id).join(", ") || "(none)";
    throw new UsageError(
      `Unknown target id(s): ${unknown.join(", ")}. Known targets: ${known}`,
    );
  }
  return ids.map((id) => byId.get(id)!);
}

const JOB_STATES: readonly JobState[] = [
  "NEW",
  "TRIAGED",
  "FIXING",
  "GATING",
  "MERGED",
  "READY",
  "ISSUE_RAISED",
  "NEEDS_HUMAN",
  "FAILED",
];

function emptyStateCounts(): Record<JobState, number> {
  return {
    NEW: 0,
    TRIAGED: 0,
    FIXING: 0,
    GATING: 0,
    MERGED: 0,
    READY: 0,
    ISSUE_RAISED: 0,
    NEEDS_HUMAN: 0,
    FAILED: 0,
  };
}

export function formatStatus(state: StoredState, targets?: readonly Target[]): string {
  const run = state.run;
  const current = run?.current;
  const currentText =
    current === undefined
      ? "none"
      : `${current.targetId}/${current.phase}${current.jobId !== undefined ? `/${current.jobId}` : ""}`;
  const lines = [
    `runId: ${run?.runId ?? "(none)"}`,
    `startedAt: ${run?.startedAt ?? "(none)"}`,
    `until: ${run?.until ?? "(none)"}`,
    `restarts: ${String(run?.restarts ?? 0)}`,
    `cycles: ${String(run?.cycles ?? 0)}`,
    `current: ${currentText}`,
    "jobs:",
  ];
  const countsByTarget = new Map<string, Record<JobState, number>>();
  const ensureTarget = (targetId: string): Record<JobState, number> => {
    let counts = countsByTarget.get(targetId);
    if (counts === undefined) {
      counts = emptyStateCounts();
      countsByTarget.set(targetId, counts);
    }
    return counts;
  };
  for (const target of targets ?? []) {
    ensureTarget(target.id);
  }
  for (const job of state.jobs) {
    ensureTarget(job.targetId)[job.state] += 1;
  }
  if (countsByTarget.size === 0) {
    lines.push("  (none)");
  } else {
    for (const [targetId, counts] of countsByTarget) {
      lines.push(
        `  ${targetId}: ${JOB_STATES.map((jobState) => `${jobState}=${String(counts[jobState])}`).join(" ")}`,
      );
    }
  }
  return lines.join("\n");
}
