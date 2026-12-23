export type TargetId = string;
export interface Target {
  id: TargetId;
  repo: string;
  defaultBranch: string;
  sonarProjectKey: string;
  autoMerge: boolean;
  install?: boolean;
  testScript?: string | null;
  extraNoGoPaths?: string[];
}

export interface ConfirmedCommand { cmd: string; ok: boolean; exitCode: number; ms: number }
export interface RepoProfile {
  targetId: TargetId;
  language: "typescript" | "javascript" | "other";
  packageManager: "pnpm" | "npm" | "yarn";
  install: ConfirmedCommand;
  build?: ConfirmedCommand;
  lint?: ConfirmedCommand;
  test?: ConfirmedCommand;
  baselineFailures: string[];
  surveyedAt: string;
}

export type Action = "AUTO_FIX" | "RAISE_ISSUE" | "NEEDS_HUMAN";
export interface Policy {
  version: 1;
  rules: { match: { softwareQuality?: "SECURITY"; severity?: string[]; tag?: string; rulePrefix?: string };
           action: Action }[];
  defaultAction: Action;
  maxFilesPerFix: number;
  maxLinesPerFix: number;
  noGoPaths: string[];
  autoFixPerCycle: number;
  raiseIssuePerCycle: number;
  testTimeoutMs: number;
}

export type JobState =
  | "NEW" | "TRIAGED" | "FIXING" | "GATING"
  | "MERGED" | "READY" | "ISSUE_RAISED" | "NEEDS_HUMAN" | "FAILED";
export const TERMINAL: JobState[] = ["MERGED", "READY", "ISSUE_RAISED", "NEEDS_HUMAN", "FAILED"];

export interface Finding {
  source: "sonar" | "todo";
  rule: string;
  path: string;
  line?: number;
  hash?: string;
  message: string;
  severity: "INFO" | "LOW" | "MEDIUM" | "HIGH" | "BLOCKER";
  tags: string[];
  sonarKey?: string;
}

export interface Job {
  id: string;
  targetId: TargetId;
  finding: Finding;
  state: JobState;
  decision?: TriageDecision;
  attempts: number;
  branch?: string;
  prNumber?: number;
  issueNumber?: number;
  lastError?: string;
  history: { at: string; from: JobState; to: JobState; note?: string }[];
}

export interface TriageDecision { action: Action; reason: string; by: "policy" | "model" }
export interface FixResult { ok: boolean; summary: string; changedFiles: string[]; linesChanged: number;
                             tirionExit: number; outcome: string; logPath: string }
export interface GateResult { status: "OK" | "ERROR" | "WARN" | "NONE" | "TIMEOUT";
                              ci: "green" | "red" | "pending" | "none"; reasons: string[] }

export interface RunState {
  runId: string; startedAt: string; until: string;
  restarts: number;
  cycles: number;
  current?: { targetId: TargetId; phase: "onboard" | "scan" | "triage" | "jobs" | "report"; jobId?: string };
}
