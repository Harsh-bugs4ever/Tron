# Tron architecture

Tron is a night-shift security engineer for a Git repository. On the first run it onboards the repo: it confirms how to build and test it, writes an `AGENTS.md`, and writes a fix policy. On every run after that, it pulls security findings from SonarQube, decides what to do with each one, has Tirion fix the safe ones, and opens PRs that **merge only when CI and the SonarQube quality gate pass**. In the morning it writes a report.

This document is the contract for every build prompt. If code and this document disagree, fix one of them on purpose.

Facts about Tirion, Omega and SonarQube come from [notes/tooling.md](../notes/tooling.md). Don't use an API or flag that isn't in that file.

---

## 1. Rules that override everything

1. **Never merge a red gate.** Merge only when the SonarQube quality gate for that PR is `OK` **and** every CI check on the PR is green. `NONE`, `WARN`, `ERROR`, a timeout and an unknown state all count as **not passed**.
2. **Never ask a human.** No agent waits for input. Tirion runs with `--prompt-permission-mode fail-on-ask`. Anything uncertain becomes `NEEDS_HUMAN` and goes into the Morning Report. Nothing stops for an answer.
3. **Every side effect is idempotent.** Before creating a branch, PR, issue or comment, look for an existing one with the marker `tron-job:<jobId>`. If one exists, reuse it. A resumed step can safely run twice.
4. **Every state change is checkpointed before the next step.** Kill the process at any moment and a restart continues from the last saved state.
5. **Never touch a target's default branch directly.** All changes go to `tron/fix-<jobId>` or `tron/onboard` branches through PRs.
6. **Secrets stay out of the target and out of the logs.** Tirion gets only the environment it needs (no `GITHUB_TOKEN` or `SONAR_TOKEN`). The logger redacts any value that matches a known secret.

---

## 2. Components

```mermaid
flowchart LR
  CLI["pnpm tron run"] --> NS["night-shift loop"]
  NS -->|no AGENTS.md| ON["Onboarding workflow"]
  ON --> SU[Surveyor] --> CA[Cartographer] --> GU[Guardrails]
  NS --> SC[Scanner] --> TR[Triage]
  TR -->|AUTO_FIX| JOB["Job workflow (one per finding)"]
  TR -->|RAISE_ISSUE| ISS[(GitHub issue)]
  TR -->|NEEDS_HUMAN| REP
  JOB --> FX[Fixer] -->|headless| TI[Tirion]
  FX --> GK[Gatekeeper]
  GK -->|gate OK + CI green| MERGE[(merge / tron-ready)]
  GK -->|gate failed once| FX
  GK -->|failed twice| ISS
  NS --> REP[Reporter] --> MR[(reports/morning-DATE.md + issue)]
  SC & GK -.-> SQ[(SonarQube Cloud API)]
  CA & TR & GK & REP -.-> GH[(GitHub REST API)]
```

**How Omega is used:**
- **Onboarding** and **each job** are Omega workflows (`defineWorkflow` plus `AgentWorkflowRunner`), with a checkpoint saver as in recipe 39.
- **The night-shift loop** is plain TypeScript. It loops over targets every 45 minutes until the stop time. Recipe 41 (cron plus a run store) is the production path, but it's out of scope here.
- **Agents that need judgement** (Cartographer, Triage, Reporter) are Omega `agentStep`s on `TRON_MODEL` (DeepSeek). Everything else is a `toolStep`, which costs no tokens.
- **Tirion** is launched by the Fixer as a CLI worker (`createShellSubagentProfile` plus `CommandSubagentRunner`, recipe 52), with a fallback to `child_process.spawn`.

### The 8 agents

| Agent | Phase | LLM? | Receives | Returns | Side effects |
|---|---|---|---|---|---|
| **Surveyor** | onboard | no | `Target`, workspace path | `RepoProfile` | runs install, build, lint and test commands |
| **Cartographer** | onboard | yes | `RepoProfile`, file tree, key files | `AGENTS.md` text | branch `tron/onboard`, PR "Make this repo agent-ready" |
| **Guardrails** | onboard | no | `RepoProfile`, NO-GO list | `Policy` (`tron.policy.json`) | adds the file to the same onboarding PR |
| **Scanner** | night | no | `Target` | `Job[]` in state `NEW` | none (reads SonarQube and the repo) |
| **Triage** | night | rules, then LLM for unclear cases | `Job`, `Policy`, code snippet | `TriageDecision` | GitHub issue for `RAISE_ISSUE` |
| **Fixer** | night | Tirion | `Job`, workspace, `AGENTS.md` | `FixResult` | branch `tron/fix-<id>`, commits, push |
| **Gatekeeper** | night | no | `Job`, `FixResult` | `GateResult` | opens the PR, waits, merges or labels, comments |
| **Reporter** | both | one short LLM line | the run's state and log | `reports/morning-<date>.md` | GitHub issue labelled `morning-report` |

---

## 3. Types (`src/types.ts`)

```ts
export type TargetId = string;                 // e.g. "ufo"
export interface Target {
  id: TargetId;
  repo: string;                                // "Harsh-bugs4ever/ufo"
  defaultBranch: string;                       // "main" (ufo), "master" (juice-shop)
  sonarProjectKey: string;                     // "Harsh-bugs4ever_ufo"
  autoMerge: boolean;                          // false → label "tron-ready" instead of merging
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
  baselineFailures: string[];                  // failed before Tron changed anything
  surveyedAt: string;                          // ISO
}

export type Action = "AUTO_FIX" | "RAISE_ISSUE" | "NEEDS_HUMAN";
export interface Policy {
  version: 1;
  rules: { match: { softwareQuality?: "SECURITY"; severity?: string[]; tag?: string; rulePrefix?: string };
           action: Action }[];                 // first match wins
  defaultAction: Action;                       // "RAISE_ISSUE"
  maxFilesPerFix: number;                      // 3
  maxLinesPerFix: number;                      // 60
  noGoPaths: string[];                         // globs
  autoFixPerCycle: number;                     // 3
  raiseIssuePerCycle: number;                  // 10
}

export type JobState =
  | "NEW" | "TRIAGED" | "FIXING" | "GATING"
  | "MERGED" | "READY" | "ISSUE_RAISED" | "NEEDS_HUMAN" | "FAILED";
export const TERMINAL: JobState[] = ["MERGED", "READY", "ISSUE_RAISED", "NEEDS_HUMAN", "FAILED"];

export interface Finding {
  source: "sonar" | "todo";
  rule: string;                                // "typescript:S5332" | "todo:security"
  path: string;                                // repo-relative
  line?: number;
  hash?: string;                               // Sonar's line hash (stable when lines move)
  message: string;
  severity: "INFO" | "LOW" | "MEDIUM" | "HIGH" | "BLOCKER";
  tags: string[];                              // includes "former-hotspot" when relevant
  sonarKey?: string;
}

export interface Job {
  id: string;                                  // sha1(targetId|rule|path|hash ?? line), first 12 chars
  targetId: TargetId;
  finding: Finding;
  state: JobState;
  decision?: TriageDecision;
  attempts: number;                            // Tirion attempts, max 2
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
  restarts: number;                            // +1 on every start that finds an unfinished run
  cycles: number;
  current?: { targetId: TargetId; phase: "onboard" | "scan" | "triage" | "jobs" | "report"; jobId?: string };
}
```

---

## 4. Job state machine

```mermaid
stateDiagram-v2
  [*] --> NEW: Scanner
  NEW --> TRIAGED: Triage
  TRIAGED --> FIXING: AUTO_FIX
  TRIAGED --> ISSUE_RAISED: RAISE_ISSUE
  TRIAGED --> NEEDS_HUMAN: NEEDS_HUMAN
  FIXING --> GATING: diff ok
  FIXING --> FIXING: retry once with failure output
  FIXING --> FAILED: 2nd failure / policy limits exceeded
  GATING --> MERGED: gate OK + CI green + autoMerge
  GATING --> READY: gate OK + CI green + !autoMerge
  GATING --> FIXING: gate failed (first time, attempts < 2)
  GATING --> FAILED: gate failed again / timeout
  FAILED --> [*]: issue raised with reason
```

- A job that reaches a terminal state is never reopened by a later scan. Same id means skip.
- If the finding disappears from SonarQube while the job is `NEW` or `TRIAGED`, the job ends as `NEEDS_HUMAN` with the note "no longer reported". It isn't deleted.

---

## 5. State, checkpoints and resume

**Two stores, both atomic (write to `.tmp`, then `rename`):**

| File | What | Who writes |
|---|---|---|
| `.tron/state.json` | `RunState` plus every `Job` (the source of truth) | `src/state/store.ts`, on every state change |
| `.tron/checkpoints/<workflowRunId>.json` | The Omega workflow checkpoint (recipe 39 saver) | the `onEvent` handler on `workflow.checkpointed` |

**On start:**
1. Load `.tron/state.json`. If `current` is set, increment `restarts` and log `run.resumed`.
2. If `current.jobId` has a saved checkpoint, call `runner.resume(workflow, { input }, { checkpoint })`. Completed steps don't run again. The step that was in flight **runs again**, which is safe because of rule 3.
3. Otherwise go to the first non-terminal job in a fixed order (by target, then by job id).

**Each step is written to be re-runnable:**
- **Branch:** if `tron/fix-<id>` exists on the remote, reset the workspace to it, and don't create it again.
- **Tirion:** before running, reset the workspace to `origin/<defaultBranch>` and check out the job branch. A half-finished Tirion run leaves nothing behind.
- **PR, issue, comment:** search for `tron-job:<id>` first (in the PR or issue body, or in the comment).
- **Merge:** merging a PR that's already merged is a no-op. Check `merged` first.

---

## 6. The night shift, step by step

```
tron run --targets ufo,juice-shop --until "+7h"
loop until now >= until:
  for target in targets:
    ensureWorkspace(target)                    # clone or fetch into <workspaceRoot>/<id> (default ../tron-workspaces)
    if no AGENTS.md on default branch and no open onboarding PR:
      onboardingWorkflow(target)               # Surveyor → Cartographer → Guardrails
    policy = load tron.policy.json (onboarding branch or default branch; built-in default if missing)
    jobs  = Scanner(target)                    # upsert NEW jobs, checkpoint
    Triage(each NEW job)                       # checkpoint per job
    for job in AUTO_FIX jobs (max policy.autoFixPerCycle):
      jobWorkflow(job)                         # Fixer → Gatekeeper, checkpoint each step
  Reporter(write/refresh reports/morning-<date>.md)
  sleep 45 min (wake early if until is reached)
Reporter(final), post the morning-report issue
```

- **One job at a time.** That keeps it simple, avoids races on the workspace, and goes easy on rate limits.
- Targets are configured in `tron.config.json` (committed). It holds the `Target[]` from section 3, with no secrets.

---

## 7. Agents in detail

**Surveyor (deterministic).** Read `package.json` and the lockfile name to pick the package manager. The commands are `install`, then `build`, `lint` and `test` when those scripts exist. Run each with a 10-minute timeout and record `ok`, `exitCode` and `ms`. Failing tests go into `baselineFailures`, so Gatekeeper and Fixer don't blame Tron for them.

**Cartographer (LLM).** Its input is the `RepoProfile`, the top 2 levels of the file tree, the README excerpt (first 150 lines) and `package.json`. Its output is `AGENTS.md`, **at most 150 lines**, with these sections: Overview, Architecture, Conventions, Commands (the confirmed ones only), NO-GO zones, How Tron works here. It opens a PR from `tron/onboard` titled **"Make this repo agent-ready"**, with the marker `tron-job:onboard-<targetId>`. Until that PR merges, Fixer uses the `AGENTS.md` from the onboarding branch.

**Guardrails (deterministic).** The default NO-GO list is `**/auth/**`, `**/*crypto*`, `**/payment*/**`, `**/migrations/**`, `.github/**`, `**/*.lock`, `pnpm-lock.yaml`, `package-lock.json`, `.env*`, `**/secrets/**`, plus any NO-GO paths named in `AGENTS.md`. The default rules, first match wins:
1. path in NO-GO → `NEEDS_HUMAN`
2. infrastructure rules (`rulePrefix` `docker:`, `terraform:`, `githubactions:`, `kubernetes:`) → `RAISE_ISSUE`. Repo tests can't prove these fixes.
3. severity `BLOCKER` or `HIGH` → `RAISE_ISSUE`. This includes former hotspots.
4. severity `MEDIUM` or `LOW` → `AUTO_FIX`, which Triage's model double-checks. This includes former hotspots.
5. default → `RAISE_ISSUE`

Policy never auto-fixes the most severe findings. They get an issue, because a human should review those.

> **Changed 2026-12-22, after a dry run on live data.** SonarQube has moved hotspots into security issues, so **84 of Juice Shop's 108** findings carry the `former-hotspot` tag. The original rule "former-hotspot → NEEDS_HUMAN" would have sent 91 of 108 to a human and auto-fixed only 3. Former hotspots are now routed by severity like everything else.

`Policy` also has `raiseIssuePerCycle` (default **10**). Triage creates at most that many new issues per target per cycle. The rest stay `NEW` and are picked up in the next cycle. This stops a first run from flooding a repo with 30 issues at once and hitting GitHub's content-creation rate limits.

**Scanner (deterministic).** Pages through `issues/search` with `impactSoftwareQualities=SECURITY` and `issueStatuses=OPEN,CONFIRMED`, `ps=500`. It also greps the workspace (`git grep -nI`) for `TODO|FIXME` lines that mention `security|auth|inject|xss|sql`, skipping NO-GO paths and `node_modules`. It builds stable ids and upserts jobs: existing ids are left alone. It saves state, then logs `scan.done` with counts.

**Triage (rules, then LLM).** It applies the policy first. Only if the rule result is `AUTO_FIX` does the model double-check, with the finding and ±15 lines of code, asking *"Is this safely fixable in ≤N lines without changing behaviour? Answer JSON {fixable, reason}"*. If the answer is `fixable=false`, the job becomes `RAISE_ISSUE`. If the model's reply is invalid twice, it's `RAISE_ISSUE` as well, so an unclear reply never blocks and never results in an auto-fix. For `RAISE_ISSUE` it creates an issue with: title, rule, `path:line`, severity, why it matters, suggested fix, and the marker. Each job is checkpointed.

**Fixer (Tirion).**
1. Prepare the workspace: `git fetch`, reset to `origin/<default>`, check out `tron/fix-<id>` (reuse it if it exists).
2. Write the task to `runs/tirion/<jobId>.prompt.md`:
   > Fix SonarQube issue `<rule>` at `<path>:<line>`: "<message>". Follow AGENTS.md. Change as little as possible. Do not edit: `<noGoPaths>`. Add or update a test that proves the fix. Run `<test cmd>` and make sure it passes (baseline failures: `<list>`). Do not commit.
3. Run Tirion headless (the command is in notes/tooling.md §1) with `--timeout 900 --max-model-requests 60`. Save the result JSON to `runs/tirion/<jobId>.json`.
4. `ok` requires all of: exit code 0, `outcome.status == "completed"`, a non-empty `git diff`, changed files ≤ `maxFilesPerFix`, changed lines ≤ `maxLinesPerFix`, no NO-GO path touched, and the tests pass (excluding baseline failures).
5. If it's ok, commit as `fix(security): <rule> in <path> [tron-job:<id>]` and push. Otherwise retry **once**, with the failure output added to the prompt. A second failure means `FAILED` plus an issue.
6. Checkpoint before and after the Tirion call.

**Gatekeeper (deterministic).**
1. Find or open the PR (`tron/fix-<id>` → default branch). The body has the finding, Tirion's summary, the test result, and the marker.
2. Wait for the PR's SonarQube analysis: poll `ce/activity` for that PR until the task is `SUCCESS`, then read `qualitygates/project_status?pullRequest=<n>`. Wait for CI checks through `GET /repos/{repo}/commits/{sha}/check-runs`. Use backoff of 10s, 20s, 40s, up to 60s, with a **20-minute timeout**.
3. If the gate is `OK` and CI is green (or the repo has no CI checks at all), merge (squash) when `autoMerge`. Otherwise add the label `tron-ready` and set the state to `READY`.
4. If the gate isn't `OK` or CI is red: the first time, send the gate's failing conditions back to Fixer (`attempts < 2`). The second time, set `FAILED`, post a PR comment explaining why, raise an issue, and **leave the PR open and unmerged**.
5. A timeout is a failure. It is never a pass.

**Reporter.** Builds `reports/morning-<YYYY-MM-DD>.md` from the state and log:
- A headline with counts: found / fixed and gated / issues raised / needs you / failed.
- A table of jobs: target, rule, file, state, PR or issue link.
- A **What went wrong** section with real failures and their reasons.
- Time taken, restarts survived, cycles run.
- One short handover line written by the model.

It refreshes the report every cycle. At the end it posts the report as an issue labelled `morning-report`, on the `tron` repo, finding the issue by the marker `tron-report:<date>` and editing it if it exists.

---

## 8. Run log

`src/log` writes **one JSON line per event** to `runs/tron-night.log`, and a readable copy to `runs/tron-night.txt`. It flushes on every write (`fs.appendFileSync`).

```json
{"ts":"2026-12-21T22:14:03.120Z","agent":"Fixer","jobId":"a1b2c3d4e5f6","event":"tirion.finished","detail":{"exit":0,"files":2,"lines":14,"ms":81234}}
```

- Required fields: `ts` (ISO), `agent` (one of the 8, or `NightShift` / `Store`), `jobId` (or `null`), `event` (dot-separated), `detail` (an object).
- Core events: `run.started`, `run.resumed`, `cycle.started`, `onboard.*`, `scan.done`, `triage.decided`, `job.state` (from and to), `tirion.started`, `tirion.finished`, `gate.waiting`, `gate.result`, `pr.merged`, `issue.created`, `report.written`, `error`.
- Redaction: values of `SONAR_TOKEN`, `GITHUB_TOKEN` and `DEEPSEEK_API_KEY` are replaced with `***` before writing.
- The Omega trace goes to `OMEGA_TRACE_FILE=.omega/trace.json` and isn't committed. **`runs/` is committed**, because it's the evidence of the 6-hour unattended run.

---

## 9. Folder layout

```
src/
  cli.ts                      # pnpm tron run | status | report
  types.ts
  config.ts                   # loads .env + tron.config.json, validates with zod
  log/index.ts
  state/store.ts              # atomic JSON store, job transitions, checkpoint files
  tools/
    sonar.ts                  # issues, ce activity, gate status, waitForGate
    github.ts                 # branches, PRs, issues, comments, labels, checks, merge, findByMarker
    workspace.ts              # clone/fetch/reset/branch/diff stats
    tirion-worker.ts          # headless Tirion, result parsing
    exec.ts                   # spawn with timeout, explicit env, output capture
  agents/
    surveyor.ts cartographer.ts guardrails.ts
    scanner.ts triage.ts fixer.ts gatekeeper.ts reporter.ts
  workflow/
    onboarding.ts             # Omega workflow
    job.ts                    # Omega workflow: fix → gate (with one retry loop)
    night-shift.ts            # the loop, resume logic
test/                         # vitest; fixtures under test/fixtures (recorded Sonar/GitHub JSON, fake tirion)
tron.config.json              # targets (committed, no secrets)
runs/                         # committed logs
reports/                      # committed morning reports
.tron/  .omega/  # gitignored runtime state; workspaces default to ../tron-workspaces (TRON_WORKSPACES overrides)
```

**Dependencies:** `@future-agi/omega-core` (**not** `@omega/core`), `zod`, `vitest`, `@vitest/coverage-v8`, `eslint`, `typescript`, `tsx`. For GitHub, use `fetch` against the REST API with `GITHUB_TOKEN`. No `gh` CLI and no Octokit needed.

---

## 10. Budgets and limits (to keep a 7-hour run safe)

| Limit | Value |
|---|---|
| Auto-fixes per target per cycle | 3 |
| Tirion attempts per job | 2 |
| Tirion timeout / model requests | 900 s / 60 |
| Gate wait | 20 min |
| Cycle interval | 45 min |
| SonarQube/GitHub 429 | back off 60s → 120s → 240s, then skip the target for this cycle |
| Model reply invalid | retry once, then the safe default (`RAISE_ISSUE`) |
| Any uncaught error in a job | job → `FAILED` with `lastError`. The loop continues. |

---

## 11. Cut from scope

Parallel jobs, a web dashboard, Omega society/handoff routing, cron/durable-task scheduling, dependency upgrades, non-JS targets, and Vortex. Vortex is blocked by the SonarQube plan; if it's enabled later, Tirion uses it automatically and nothing else changes.

## 12. Known risks (check early)

1. **PR gate on the forks:** with Automatic Analysis, it's UNVERIFIED whether a PR gets a gate result. **Test it in step 2.2** with one manual PR on `ufo`. Fallback: add a minimal Sonar CI workflow to each fork.
2. **Fork CI:** GitHub disables Actions on forks by default. Either enable them on each fork, or rely on the "no CI checks" rule plus the SonarQube gate.
3. **Tirion's environment on Windows:** check that a minimal env still finds Tirion's saved config (`LOCALAPPDATA`). The overnight run should be on a Linux VM anyway.
4. **Plug test on Windows:** use `taskkill /F /PID <pid>` instead of SIGKILL. On the VM, use `kill -9`.
