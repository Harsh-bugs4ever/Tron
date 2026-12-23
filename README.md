# Tron

Point it at a repo and go to sleep. It fixes the security issues it can prove, and raises the ones it can't.

Scanners find the problem and leave. Tron stays until the SonarQube quality gate passes, and if it can't get there, it says so.

[![CI](https://github.com/Harsh-bugs4ever/Tron/actions/workflows/ci.yml/badge.svg)](https://github.com/Harsh-bugs4ever/Tron/actions/workflows/ci.yml)
[![Quality Gate](https://sonarcloud.io/api/project_badges/measure?project=Harsh-bugs4ever_Tron&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=Harsh-bugs4ever_Tron)
[![Coverage](https://sonarcloud.io/api/project_badges/measure?project=Harsh-bugs4ever_Tron&metric=coverage)](https://sonarcloud.io/summary/new_code?id=Harsh-bugs4ever_Tron)

> **The 6-hour run** (Dec 23, 09:44 → 15:45 IST, 9 cycles, unattended): 114 findings handled across 2 repos, **7 fixes written by Tirion, 7 of 7 passed the SonarQube gate**, 66 issues raised for a human, 33 held back as protected paths, **0 failed**, and **1 restart survived** (killed on purpose, resumed the same run). Full log: [`runs/six-hour-run.log`](runs/six-hour-run.log) · Morning Report: [Tron issue #1](https://github.com/Harsh-bugs4ever/Tron/issues/1)

---

## The problem

SonarQube flags 108 security findings in OWASP Juice Shop. Nobody fixes 108 findings. A few get fixed in a hurry, the rest rot, and the dashboard turns into wallpaper.

Detection is solved. **Repair is not**, and unattended repair is worse: an agent that "fixes" things at 3 AM with nobody watching is how you wake up to a broken `main`.

Tron is built around one rule: **the agent's claim of success counts for nothing.** A fix is done when the SonarQube quality gate on its pull request says `OK`, not when the model says so. A timeout counts as a failure. A finding Tron can't prove it fixed becomes an issue for a human, not a pull request.

## The flow

```mermaid
flowchart TD
    A[Target repository] --> B{Onboarded?}
    B -->|no| C[Surveyor<br/>which commands really work]
    C --> D[Cartographer<br/>AGENTS.md · PR: Make this repo agent-ready]
    D --> E[Guardrails<br/>tron.policy.json]
    B -->|yes| F
    E --> F[Scanner<br/>SonarQube security findings]
    F --> G{Triage<br/>policy first, model second}
    G -->|BLOCKER · HIGH · infra| H[GitHub issue<br/>for a human]
    G -->|no-go path| I[Needs you<br/>in the Morning Report]
    G -->|MEDIUM · LOW| J[Fixer<br/>Tirion headless · smallest fix + test]
    J --> K{Diff small?<br/>No-go untouched?<br/>Repo tests pass?}
    K -->|no, twice| H
    K -->|yes| L[Gatekeeper<br/>PR · wait for SonarQube + CI]
    L -->|gate failed| J
    L -->|failed twice| H
    L -->|gate OK| M[Merge, or ready for review]
    M --> N[Reporter<br/>Morning Report]
    H --> N
    I --> N

    style L fill:#a855f7,stroke:#7e22ce,color:#fff
    style H fill:#f59e0b,stroke:#b45309,color:#000
    style M fill:#22c55e,stroke:#15803d,color:#000
```

Two parts of that diagram matter most, and both come from not trusting the agent:
- **The gate is the only judge.** Tron's merge function throws unless it's handed a gate result with status `OK`.
- **The escape hatch.** Every path that can't be verified ends in an issue, not a guess.

## How it works

1. **Onboard once.** The **Surveyor** detects the package manager and actually runs install, build, lint and test, so it knows which commands work rather than which ones exist. The **Cartographer** writes an `AGENTS.md` (architecture, conventions, confirmed commands, no-go zones) and opens it as a PR. **Guardrails** writes the policy.
2. **Scan.** The **Scanner** pulls SonarQube's open security findings, plus security-related `TODO`/`FIXME` comments. Each finding gets a stable id, so re-scanning never creates duplicates.
3. **Triage by rules first.** The **Triage** agent applies the policy: BLOCKER and HIGH findings always go to a human, and so do infrastructure findings, because a repo's tests can't prove those fixes. The model is consulted only to double-check what the rules already marked as safe to fix. An unclear answer means an issue, never a fix.
4. **Fix small.** The **Fixer** hands one finding to **Tirion** running headless. The result is checked: at most N files and N lines changed, no no-go path touched, and the repo's own tests pass. A failure gets one retry, with the failure added to the task.
5. **Gate.** The **Gatekeeper** opens the PR and waits for SonarQube's analysis of *that PR* and for CI. If the gate is `OK`, it merges (or labels the PR ready, on repos where a human must merge). If the gate fails, its failing conditions go back to the Fixer once. A second failure leaves the PR open and unmerged, with a comment explaining why, and raises an issue.
6. **Report.** The **Reporter** writes the Morning Report after every cycle and posts it as a GitHub issue: found, fixed, raised, needs you, failed, and what went wrong.

### Why the gate wait is harder than it looks

A naive "wait for the quality gate" is wrong in two quiet ways, and both of them lead to the wrong verdict without any error:

- **The gate reads `NONE` for about 30 seconds after the analysis reports success.** If you treat that as "no gate configured", unverified code gets merged. If you treat it as a failure, a good fix gets failed. Tron keeps polling until there's a real verdict, and a timeout is a failure.
- **After a crash, "wait for an analysis newer than now" waits forever.** The analysis already happened before the crash. Tron takes the time from the fix commit on the branch instead, so a resumed run judges the right analysis.

## The system

```mermaid
flowchart LR
    subgraph Laptop["Your machine"]
        CLI[pnpm tron run] --> NS[Night shift loop<br/>Omega workflows]
        NS <--> ST[(.tron/state.json<br/>jobs + checkpoints)]
        NS --> LOG[(runs/<br/>night log · Tirion runs)]
        NS --> WS[(../tron-workspaces/ufo · juice-shop<br/>git clones; TRON_WORKSPACES overrides)]
        subgraph Sandbox["Tirion sandbox · DEEPSEEK_API_KEY only"]
            TI[Tirion headless]
        end
        NS -->|task on stdin| TI
        TI -->|edits + runs tests| WS
    end

    NS -->|SONAR_TOKEN<br/>findings · PR gate| SQ[SonarQube Cloud]
    NS -->|GITHUB_TOKEN<br/>push · PR · issue · merge| GH[GitHub]
    NS -->|Triage · Cartographer · Reporter| DS[DeepSeek]
    TI -->|code fixes| DS
    GH -->|PR opened| SQ
    SQ -->|gate status| GH

    style Sandbox fill:#fef3c7,stroke:#b45309,color:#000
    style SQ fill:#a855f7,stroke:#7e22ce,color:#fff
    style GH fill:#22c55e,stroke:#15803d,color:#000
```

- **Tron does the orchestration and Tirion does the coding.** The night-shift loop owns state, git, GitHub and SonarQube. Tirion only edits files and runs tests inside the workspace it's given.
- **The secrets are split.** The GitHub and SonarQube tokens stay in the Tron process. Tirion's sandbox gets a minimal environment with only its model key, so a fix can't push, merge or read findings by itself.
- **Everything that matters is on disk.** Job state and checkpoints are saved atomically to `.tron/state.json` after every step. That's what lets a killed run resume where it stopped.
- **SonarQube analyses each PR on its own.** Opening a PR triggers the analysis, and the Gatekeeper reads that PR's gate status through the API before anything can merge.

## It survives the night

Every step is checkpointed with Omega. Kill the process mid-fix, run the same command, and Tron resumes the same job at the same step:

- **No duplicate PRs or issues.** Every PR, issue and comment carries a `tron-job:<id>` marker, and Tron looks the marker up before it creates anything.
- **No double merges.** Merging an already-merged PR is a no-op.
- **No unlimited retries.** The attempt count is saved *before* Tirion starts, so a crash can't reset it.
- **The original stop time survives restarts.** `--until +6h` is fixed when the run first starts.

### What happened when we pulled the plug

At 09:55 IST, eleven minutes into the real 6-hour run, Tron's Node process was force-killed (`taskkill /F /T`). This is what the log shows ([`runs/six-hour-run.log`](runs/six-hour-run.log), [`runs/watchdog.txt`](runs/watchdog.txt)):

- `09:55:40` the watchdog records `exit 1`, waits 30 seconds and starts the same command again.
- `09:56:15` Tron logs `run.resumed` with the **same run id** (`3645cdf7`), `restarts: 1`, and the **same stop time** (15:44 IST). It didn't start a new 6 hours.
- The next scan found **0 new** findings for ufo: everything finished before the kill (its merged PRs, its issue, its needs-human list) was recognised from the saved state and markers, not done again.
- The run carried on and finished on time at 15:45. The restart didn't create any PR or issue twice.

![The watchdog restarting Tron after the kill](runs/screens/100000-watchdog-restart-after-kill.png)

### Pull the plug yourself

1. Start a short run with the watchdog:
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/night.ps1 -Targets ufo -Until +30m
   ```
2. Watch the log in a second window: `Get-Content runs\tron-night.log -Wait -Tail 20`.
3. When a `tirion.started` or `gate.waiting` line appears, kill it any way you like: close the window, end the `node` process, or cut the power.
4. If the watchdog survived, it restarts Tron after 30 seconds. If you killed everything, run the command from step 1 again.
5. Check: the log shows `run.resumed` with the same `runId` and `until`, `pnpm tron status` shows `restarts: 1`, and the job carries on from its last saved step. Finished work (an opened PR, a raised issue, a merge) is never done twice. A Tirion attempt that was cut off counts as one attempt and is retried, up to the limit.

## Where each sponsor tool is used

Check it yourself rather than take my word for it.

| Tool | What it does in Tron | Verify it |
|---|---|---|
| **Tirion** | Writes every code fix, headless, with only its model key in the environment | [`src/tools/tirion-worker.ts`](src/tools/tirion-worker.ts), and every prompt and result in [`runs/tirion/`](runs/tirion/) |
| **Tirion** | Wrote Tron's product code; every change was reviewed before commit (see below) | the commit history |
| **Omega** | The job, onboarding and night-shift workflows, with checkpoint and resume | [`src/workflow/`](src/workflow/) |
| **Omega** | Runs Tirion through `CommandSubagentRunner` in a `LocalSandbox` with `inheritEnv: false` | [`src/tools/tirion-worker.ts`](src/tools/tirion-worker.ts) |
| **Omega** | The model-backed agents: Triage, Cartographer, Reporter | [`src/agents/`](src/agents/) |
| **SonarQube Cloud** | The source of findings, and the merge gate for every PR | [`src/tools/sonar.ts`](src/tools/sonar.ts), [`src/agents/gatekeeper.ts`](src/agents/gatekeeper.ts) |
| **SonarQube Cloud** | Gates Tron itself: CI runs the scan on every push to `main` | the badges above, [`.github/workflows/ci.yml`](.github/workflows/ci.yml) |

**The agent isn't asked politely not to merge a red gate.** [`mergePr`](src/tools/github.ts) takes the gate result as an argument and throws unless its status is `OK`. No prompt can talk its way past that.

**Tirion never sees the keys that matter.** It runs with a minimal environment and its own model key only: no `GITHUB_TOKEN`, no `SONAR_TOKEN`. Pushing and opening PRs happen outside it.

## Review evidence

Tirion wrote the product code. Every change was reviewed before commit: the code was read, lint, tests and build were re-run, and live checks were made against SonarQube and GitHub. The findings went back to Tirion as fix prompts.

| Commit | What it added | What review caught |
|---|---|---|
| [a017357](https://github.com/Harsh-bugs4ever/Tron/commit/a017357) → [90703a6](https://github.com/Harsh-bugs4ever/Tron/commit/90703a6) | Scaffold, CI, SonarQube | **SonarQube failed the gate** at 77.1% coverage on new code; the untested entry block was removed |
| [2f0304f](https://github.com/Harsh-bugs4ever/Tron/commit/2f0304f) | Run log, exec, workspace, Tirion worker | Relative paths cloned into nested workspace folders; the fallback could run Tirion twice on one job; two timeouts collided; saved Tirion output wasn't redacted |
| [f2f993c](https://github.com/Harsh-bugs4ever/Tron/commit/f2f993c) | SonarQube and GitHub clients | GitHub search lag could create duplicate PRs and issues; the gate wait compared timestamps as strings and accepted an *older* failed analysis |
| [83ad80c](https://github.com/Harsh-bugs4ever/Tron/commit/83ad80c) | Fixes | **SonarQube failed the gate on Tron's own code**: `taskkill` resolved through `PATH` (S4036), and 3 regexes were open to backtracking (S8786) |
| [dac99e7](https://github.com/Harsh-bugs4ever/Tron/commit/dac99e7) | Config, state, Guardrails, Scanner, Triage | A live dry run on real SonarQube data showed the policy sending **91 of 108** findings to a human (see below) |
| [d03e152](https://github.com/Harsh-bugs4ever/Tron/commit/d03e152) | Fixer, Gatekeeper, job workflow | A resumed gate crashed on an illegal state change; a resumed gate would time out and fail a good fix; a retry inherited the failed attempt's changes; a job could get stuck mid-gate forever; a crash didn't count toward the attempt limit |
| [1d12f73](https://github.com/Harsh-bugs4ever/Tron/commit/1d12f73) | Surveyor, Cartographer, Reporter | ufo's `build` runs `automd`, which rewrites the README, and `git add -A` would have put that into the onboarding PR; the report issue could stop refreshing |
| [5079fb0](https://github.com/Harsh-bugs4ever/Tron/commit/5079fb0) → [eaacd4e](https://github.com/Harsh-bugs4ever/Tron/commit/eaacd4e) | Night-shift loop, CLI, watchdog | Three dry runs on real repos: CRLF line endings broke lint, Tirion's permission mode blocked unattended runs, target repos picked up Tron's own test config, and SonarQube's 404 before it registers a PR crashed the gate wait |
| [1ed7b49](https://github.com/Harsh-bugs4ever/Tron/commit/1ed7b49) | Fixes from the 6-hour run | The three problems in "What the 6-hour run taught us" below |

### What the review actually caught

Almost every bug was the same kind: **a way for Tron to do the wrong thing quietly while everything looked fine.** A gate that times out instead of passing judgement on the fix. A job that never finishes, and so never shows up as failed. A retry that fails for the previous attempt's reason. None of these throw an error, and all of them produce a calm, wrong Morning Report. The fixes make each of those paths end in a clear `FAILED` with a reason.

### The policy that was wrong on real data

The first policy sent SonarQube's former security hotspots to a human. On paper that's cautious. On Juice Shop's live data it meant **84 of 108 findings were former hotspots**, so Tron would have auto-fixed 3 findings and asked a human about 91. The policy now routes by severity instead: BLOCKER and HIGH go to an issue, MEDIUM and LOW go to the Fixer. Re-run on live data, that gives 24 auto-fix, 47 issues and 37 for a human, out of 108. The change and the reason are recorded in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

### What the 6-hour run taught us

The run itself was reviewed like code. Every PR was read before anything was merged, and three things were wrong:

- **Tirion "fixed" Juice Shop's teaching material.** Two of the seven PRs ([#13](https://github.com/Harsh-bugs4ever/juice-shop/pull/13), [#24](https://github.com/Harsh-bugs4ever/juice-shop/pull/24)) changed `http` to `https` in `data/static/codefixes/`. Those files are the deliberately insecure answer options for Juice Shop's coding challenges. Both passed the gate, because nothing was technically broken. A human closed them, and the folder is now on Juice Shop's no-go list through a new per-target `extraNoGoPaths` setting.
- **Tron found a problem in its own unmerged code.** After a fix, the workspace stayed on the fix branch, so the next scan read Tron's own new test file and opened a near-duplicate PR ([#67](https://github.com/Harsh-bugs4ever/juice-shop/pull/67), closed). The workspace is now reset to the default branch before every scan.
- **The first Juice Shop clone timed out.** Every git call had a 2-minute limit, and cloning Juice Shop takes about 2m45s. Clones now get 15 minutes.

The fixes are in [1ed7b49](https://github.com/Harsh-bugs4ever/Tron/commit/1ed7b49). One more PR ([#26](https://github.com/Harsh-bugs4ever/juice-shop/pull/26)) only reworded a `FIXME` comment, so it was closed as not worth merging. The other three ([#11](https://github.com/Harsh-bugs4ever/juice-shop/pull/11), [#12](https://github.com/Harsh-bugs4ever/juice-shop/pull/12), [#25](https://github.com/Harsh-bugs4ever/juice-shop/pull/25)) are real fixes. This is why Juice Shop is a human-merge repo: **the gate proves a fix is safe, a human decides whether it's wanted.**

The model also said no where a careless fixer would have said yes. It refused to change `http` to `https` in `lib/insecurity.ts`, because the redirect allowlist matches those exact strings, and it refused to replace `Math.random()` in `denyAll`, which is meant to be a throwaway secret. Both became issues instead.

## Quick start

Requires Node 22+, pnpm 10, git, and the [Tirion CLI](https://tirioncode.com) set up with a model provider.

```bash
git clone https://github.com/Harsh-bugs4ever/Tron.git
cd Tron
pnpm install
cp .env.example .env        # fill in the values
```

| Variable | What it's for |
|---|---|
| `SONAR_TOKEN`, `SONAR_ORG` | SonarQube Cloud API |
| `GITHUB_TOKEN` | Fine-grained token: contents, pull requests and issues, read/write, on the target repos |
| `DEEPSEEK_API_KEY`, `TRON_MODEL` | The model behind the Omega agents and Tirion |

Targets live in [tron.config.json](tron.config.json): the repo, its default branch, its SonarQube project key, and whether auto-merge is allowed.

Workspaces live outside the Tron repo by default, at `../tron-workspaces/<targetId>` (relative to the Tron checkout), so target repos do not pick up Tron's own `vitest.config.ts`. Set `TRON_WORKSPACES` to use a different root.

```bash
pnpm tron run --targets ufo,juice-shop --until +6h   # start the night shift
pnpm tron status                                     # what it's doing right now
pnpm tron report                                     # write and post the report now
```

## The targets

| Repo | Why | Merge |
|---|---|---|
| [ufo](https://github.com/Harsh-bugs4ever/ufo) (fork of unjs/ufo) | A small, real, well-tested library: fixes can be proven by its own tests | Tron merges on gate `OK` |
| [juice-shop](https://github.com/Harsh-bugs4ever/juice-shop) (fork of OWASP Juice Shop) | Deliberately vulnerable and large: a stress test for triage | PRs only; a human merges |

## Evidence from the run

- **Morning Report:** [Tron issue #1](https://github.com/Harsh-bugs4ever/Tron/issues/1), refreshed after every cycle, and the copy in [`reports/`](reports/)
- **The 6-hour run log:** [`runs/six-hour-run.log`](runs/six-hour-run.log), 904 events from `run.started` to `run.finished` (one JSON line per event, secrets redacted)
- **Every log line ever written**, dry runs included: [`runs/tron-night.log`](runs/tron-night.log)
- **The restart:** [`runs/watchdog.txt`](runs/watchdog.txt) and the screenshot in [`runs/screens/`](runs/screens/), with status snapshots and time-lapse frames taken during the run
- **Every Tirion run:** [`runs/tirion/`](runs/tirion/) (the prompt, the result and the output for each fix)
- **The PRs:** [Juice Shop](https://github.com/Harsh-bugs4ever/juice-shop/pulls?q=is%3Apr) and [ufo](https://github.com/Harsh-bugs4ever/ufo/pulls?q=is%3Apr), each with SonarQube's own gate comment
- **The dry runs** before the real run: [`runs/dry-run-1/`](runs/dry-run-1/) and `runs/dry-run-*-console.txt`. ufo's merged PRs [#6](https://github.com/Harsh-bugs4ever/ufo/pull/6) and [#7](https://github.com/Harsh-bugs4ever/ufo/pull/7) came from these: Tron merged them after the gate passed. In the 6-hour run ufo had nothing new to fix.

## Repository layout

```
src/agents/      the 8 agents
src/workflow/    job, onboarding and night-shift workflows (Omega)
src/tools/       SonarQube, GitHub, git workspace, Tirion worker, exec
src/state/       job state machine, checkpoints
docs/            ARCHITECTURE.md: the full design
notes/           verified notes on Tirion, Omega and the SonarQube API
runs/, reports/  evidence from the night run
```

## Limitations

Stated plainly, because they affect anyone who runs this.

- **Tron fixes only what it can verify.** If a repo has no tests that cover a finding, the SonarQube gate is the only check. Infrastructure findings (Docker, Terraform, CI config) always become issues.
- **Juice Shop runs without its install and tests.** Its install builds a full Angular frontend and is too slow and fragile for a night loop. Fixes there are checked by SonarQube only, and a human merges.
- **One job at a time, on purpose.** That keeps the workspace simple and stays well inside GitHub and SonarQube rate limits. It's slow on a repo with hundreds of findings.
- **Tirion's built-in SonarQube check (Vortex) isn't used**, because it needs a paid SonarQube subscription. Tron checks the gate through the SonarQube Web API instead.
- **The model can be wrong about "safe to fix".** That's why it only ever narrows the policy (fix becomes issue) and never widens it.
- **A passing gate doesn't mean a fix is wanted.** On a deliberately vulnerable repo, some "insecure" code is the point. Tron can't always tell, so such repos are human-merge and get their teaching folders on the no-go list (`extraNoGoPaths`).
- **Single user.** Tokens belong to whoever runs it. There are no accounts and no hosted mode.

## Built with

- [Tirion](https://tirioncode.com): headless coding agent, writes every fix
- [Omega](https://github.com/future-agi/omega) (`@future-agi/omega-core`): agents, workflows, checkpoints
- [SonarQube Cloud](https://sonarcloud.io): findings and the merge gate
- DeepSeek: the model behind the agents and Tirion
- TypeScript, Node 22, Vitest, GitHub Actions

## AI tools used

- **Tirion**: the main coding tool. It wrote Tron's product code, and it is the Fixer inside Tron.
- **Claude Code**: research, design review, code review, testing and docs.
