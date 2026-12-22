# Tooling notes (step 1.1)

Researched 2026-12-21. **VERIFIED** means it was run on this machine or against the live API. **DOCS** means it comes from official docs but wasn't run. **UNVERIFIED** means not confirmed. Don't rely on it.

Versions on this machine: Node 24.24, pnpm 10.12.1, Tirion `0.5.0.983`, `@future-agi/omega-core@1.8.3`.

---

## 1. Tirion (Fixer's coding worker)

### Headless command (VERIFIED)

```bash
tirion -C <workspace> \
  --prompt "<task>" \
  --format result-json \
  --access workspace \
  --prompt-permission-mode fail-on-ask \
  --timeout 900 \
  --max-model-requests 60 \
  --ephemeral --quiet \
  > runs/tirion/<jobId>.json 2> runs/tirion/<jobId>.err
```

Verified run: a scratch repo with a bug in `add` was fixed correctly, the exit code was 0, and the result had `outcome.status = "completed"`.

| Flag | Meaning |
|---|---|
| `-C, --cd DIR` | Workspace to run in (the target repo checkout). |
| `-p, --prompt` | The task. `--prompt @file.md` expands a file. `--prompt -` reads stdin. Long prompts go in a file. |
| `--format result-json` | One JSON object on stdout. `--result-file FILE` writes the same object to a file. |
| `--access workspace` | Edits and commands only inside `-C`. |
| `--prompt-permission-mode fail-on-ask` | **Never blocks.** Anything that needs approval is denied and the run exits 1 (`permission_fail`). |
| `--timeout SECONDS` | Hard stop. The run exits 143. |
| `--max-model-requests N` | Step cap. The run exits 1 with `step_limit`. |
| `--ephemeral` | No session kept to resume. |
| `--build-provider-profile deepseek --build-base-model <m>` | Pin the model for the run. Env: `TIRION_BUILD_PROVIDER_PROFILE`, `TIRION_BUILD_BASE_MODEL` (DOCS). |
| `--extra-instructions "<text>"` | Text added after the base instructions (DOCS). |

If Tirion needs to ask a clarifying question in headless mode, it makes an assumption, keeps going, and says what it assumed (DOCS).

### Result JSON fields (VERIFIED keys)

The top-level keys are: `schema_version`, `session_id`, `outcome {status, reason}`, `exit_code`, `exit_classification`, `turn_ids`, `final_text`, `stop_reason`, `tools`, `permissions`, `usage`, `provider`, `configured_model`, `effective_model`, `model_steps`, `sandbox_degraded`, `approval_bypass`, `vortex`.

- `outcome.status` is one of `completed | incomplete | failed | cancelled`.
- `exit_classification` is one of `success | incomplete | structured_output_invalid | cancelled | permission_fail | connection_lost | budget_cap | failure` (DOCS).
- **There is no "changed files" field.** Work out the changed files with `git status --porcelain` / `git diff --name-only` in the workspace after the run. The summary is `final_text`.

### Exit codes (DOCS, 0 VERIFIED)

| Code | Meaning |
|---|---|
| 0 | Success |
| 1 | Incomplete or failed (`step_limit`, `permission_fail`, etc.). Read `outcome.reason`. |
| 2 | Bad arguments |
| 3 | Unknown session or slash command |
| 75 | Provider connection failed after retries |
| 130 | SIGINT |
| 143 | SIGTERM or `--timeout` expired |

**Tron rule:** the run counts as ok only if the exit code is 0, `outcome.status` is `completed`, and the git diff is not empty.

### Instructions files (DOCS)

Tirion reads `AGENTS.md` automatically, from the repository root down to the folder it was started in. It also falls back to `CLAUDE.md`. The default size budget is 32 KiB. So Cartographer's `AGENTS.md` in the target repo is picked up with no flag.

### Model (VERIFIED)

`tirion providers models deepseek` lists these as live: `deepseek-flash`, `deepseek-v4-pro`. The interactive setup saved `deepseek/deepseek-flash` with high effort.

### Vortex (Tirion's SonarQube check): **BLOCKED**

- `tirion vortex status` reports *not available*: "Vortex is not enabled for organization 'harsh-bugs4ever'". This is still true on the Team-plan trial. Sonar's docs say Vortex needs a separate subscription on the Enterprise or annual Team plan.
- Headless runs **continue without Vortex** and print a warning on stderr. In the result, `vortex.phase` is `"unavailable"` (VERIFIED).
- If it gets enabled: `printf '%s' "$SONAR_TOKEN" | tirion vortex setup --cloud eu --organization harsh-bugs4ever --project <key>`, then `tirion vortex status` (exits 0 when ready). The per-run env vars are `TIRION_VORTEX_TOKEN`, `TIRION_VORTEX_CLOUD=eu`, `TIRION_VORTEX_ORGANIZATION`, `TIRION_VORTEX_PROJECT` (DOCS).
- **Consequence:** Tron's gate is the CI SonarQube scan plus the Web API (section 3). In TIRION prompts, "run the SonarQube check" means "run lint and tests; CI runs the SonarQube scan."

Sources: tirioncode.com/reference/automate/headless/, /reference/cli/exit-codes/, /reference/extending/instruction-files/, /reference/extending/vortex/, /docs/vortex/

---

## 2. Omega (orchestrator)

### Package names (VERIFIED). Important.

| Use | Don't use |
|---|---|
| `@future-agi/omega-core` 1.8.3 | `@omega/core`. **On npm this is an unrelated alpha package from a different maintainer (piglovesyou).** `@omega/*` is only the internal workspace name inside the Omega source repo. |
| `@future-agi/omega-core/testing` (scripted and echo models for tests) | |
| `@future-agi/omega` (the CLI), `@future-agi/omega-sdk`, `-memory`, `-code-worker-adapter`, `-workflow-local-provider`, `-workflow-runtime-adapter`, all 1.8.3 | |

When you copy examples from `~/omega-src`, rewrite `from "@omega/core"` as `from "@future-agi/omega-core"`.

Verified exports: `defineWorkflow`, `AgentWorkflowRunner`, `agentStep`, `toolStep`, `inputStep`, `outputStep`, `tool`, `OmegaRuntime`, `ToolRegistry`, `ProviderRegistry`, `createProviderFromModel`, `CommandSubagentRunner`, `createShellSubagentProfile`, `LocalSandbox`, `FileTraceSink`, `runAgent`. `runJson` is **not** a top-level export (UNVERIFIED where it lives; the docs call it a method on the app).

### Models: DeepSeek (VERIFIED, live call)

- `model: "deepseek:deepseek-chat"` and `model: "deepseek:deepseek-flash"` both answered a live call. Omega reads `DEEPSEEK_API_KEY` automatically.
- Omega has no built-in price for DeepSeek. A spend cap needs a manually set price (DOCS: how-to/models/cap-spend.md).
- Structured output only goes into the prompt (no JSON mode). Validate replies with zod and retry once.

### Multi-agent design: use a **workflow**, not handoffs

Omega's docs say: *"The steps are known and some need no model: use a workflow, where tool steps cost nothing."* Handoffs (`omega_handoff`) are for model-chosen routing. Tron's flow is fixed, so:

- `defineWorkflow({ id, steps: [inputStep(), toolStep(...), agentStep(id, spec, {input}), outputStep(...)] })`
- `toolStep(id, toolName, { arguments: { x: "{{input.x}}" }, retry: { maxAttempts, backoffMs } })`. Templates can read `{{input.*}}` and `{{nodes.<id>.content.*}}`.
- Edges and conditions exist for branching (docs: orchestration/workflows.md, "Edges and conditions"). A team (`defineTeam`) is strictly sequential.
- Recommendation: **one small workflow per job** (Fixer → Gatekeeper), driven by a plain TypeScript loop over jobs. That keeps each checkpoint small and the resume simple.

### Checkpoints and crash resume (recipe 39, DOCS, CI-backed)

```ts
const runner = new AgentWorkflowRunner({ runtime, agents, onEvent: async (e) => {
  if (e.kind !== "workflow.checkpointed") return;
  writeFileSync(tmp, JSON.stringify({ workflowRunId: e.workflowRunId, checkpoint: e.checkpoint }));
  renameSync(tmp, file);           // atomic: a kill mid-write keeps the previous checkpoint
}});
await runner.run(workflow, { input });
// after a crash:
await runner.resume(workflow, { input: checkpoint.state.input }, { checkpoint });
```

- The runner **awaits** `onEvent`, so each checkpoint is on disk before the next superstep starts.
- Checkpoint fields: `phase`, `superstep`, `completedNodeIds`, `nextNodeIds`, `state.input`.
- **Limit:** the step that was running when the process died **runs again** on resume. Every side effect (branch, PR, issue, Tirion call) must therefore be idempotent. This matches the architecture rule: check for the `tron-job:<id>` marker before creating anything.
- The resume needs the same workflow ids, tools and models.
- `omega workflow run` (the CLI) saves only at the end. **Use the in-code saver, not the CLI.**

### Scheduling (recipe 41)

Recipe 41 is cron plus `omega durable-task due-run` plus `omega worker` with a SQLite run store, at a **daily** cadence. That's overkill for "rescan every 45 min until a stop time". **Recommendation:** a plain loop in `src/workflow/night-shift.ts` (`while (now < until) { cycle(); sleep(45 min) }`), with the job state file as the source of truth. Mention recipe 41 in the README as the production path.

### CLI coding agent as a worker (recipe 52, DOCS)

```ts
const profile = createShellSubagentProfile({ id: "tirion", name: "Tirion", command: "tirion",
  args: ["-C", ws, "--prompt", `@${promptFile}`, "--format", "result-json", "--access", "workspace",
         "--prompt-permission-mode", "fail-on-ask", "--timeout", "900", "--ephemeral", "--quiet"],
  env: { DEEPSEEK_API_KEY }, timeoutMs: 960_000 });
const result = await new CommandSubagentRunner().run({ task, profile,
  sandbox: new LocalSandbox({ mode: "local", root: ws, inheritEnv: false }), trace });
// result: status, exit code, stdout/stderr, bounded evidence
```

- The task is written to the worker's **stdin**. Tirion reads piped stdin and puts it before the first prompt. Either pass the task through stdin and drop `--prompt`, or keep `--prompt @file` and send an empty task. UNVERIFIED which works better: test it in step 2.5.
- `inheritEnv: false` means the worker gets only PATH/HOME/TMPDIR plus `env`. So `GITHUB_TOKEN` and `SONAR_TOKEN` don't leak into Tirion. 
- UNVERIFIED: whether Tirion finds its saved config and key with `inheritEnv: false` on Windows (it needs `LOCALAPPDATA`). Fallback: pass `TIRION_HOME`/`LOCALAPPDATA` in `env`, or use plain `child_process.spawn` with an explicit env.

### Trace and log (DOCS)

- `OMEGA_TRACE_FILE=.omega/trace.json` writes a `FileTraceSink`: a JSON array, one event per line, crash-tolerant (the last line may be cut short but is recovered). An explicit `trace` sink in code overrides it. `teeWithDefaultTraceEgress(sink)` writes to both.
- `omega trace` reads the file back.
- The trace holds prompts and outputs as plain text. **Don't commit `.omega/`** (it's already in `.gitignore`).

---

## 3. SonarQube Cloud Web API (VERIFIED with the live token)

- Base URL `https://sonarcloud.io/api` (EU). Header `Authorization: Bearer <SONAR_TOKEN>` (Basic auth with `token:` also works).
- Org `harsh-bugs4ever`. Projects `Harsh-bugs4ever_Tron`, `Harsh-bugs4ever_juice-shop` (**default branch `master`**), `Harsh-bugs4ever_ufo`.

### Vulnerabilities

```
GET /api/issues/search?componentKeys=<project>&impactSoftwareQualities=SECURITY
    &issueStatuses=OPEN,CONFIRMED&ps=500&p=<n>[&pullRequest=<id>|&branch=<b>]
```
- Juice Shop: **108** open security issues. The legacy `types=VULNERABILITY` also returns 108, but it's deprecated.
- Paging: `p` starts at 1, `ps` is at most 500. `paging.total` gives the count.
- Real fields of one issue: `key`, `rule` (e.g. `githubactions:S6505`), `component` (`<project>:<path>`), `line`, `hash`, `textRange {startLine,endLine,startOffset,endOffset}`, `message`, `severity` (legacy), `impacts [{softwareQuality, severity}]`, `issueStatus`, `type`, `tags` (`former-hotspot`, `cwe`...), `effort`, `cleanCodeAttribute`.
- **Stable job id** = `sha1(rule + path + hash)`. Sonar's `hash` is stable when lines move, unlike `line`.

### Hotspots

`GET /api/hotspots/search?projectKey=<p>&status=TO_REVIEW` returns **0** for Juice Shop. Sonar has **moved hotspots into security issues** (they're tagged `former-hotspot`), and the hotspots API is deprecated. **Scanner should just treat `tags` containing `former-hotspot` as a hotspot**, which policy sends to NEEDS_HUMAN.

### Quality gate

```
GET /api/qualitygates/project_status?projectKey=<p>[&pullRequest=<id>|&branch=<b>]
→ {"projectStatus":{"status":"OK|WARN|ERROR|NONE","conditions":[...]}}
```
- Right now all 3 projects return `NONE`, because no gate has been computed yet. **Only `OK` counts as a pass. Treat `NONE`, `WARN` and `ERROR` as not passed.**

### Waiting for an analysis

- `GET /api/ce/activity?component=<p>&ps=1` returns tasks with `status` (`PENDING | IN_PROGRESS | SUCCESS | FAILED | CANCELED`), `analysisId`, `branch` and `pullRequest` (VERIFIED shape).
- The flow: poll `ce/activity` for the PR until the latest task is `SUCCESS`, then read `project_status&pullRequest=<id>`. Use backoff of 10s, 20s, 40s, up to 60s, with a 20-minute timeout. A timeout means FAILED, never a pass.
- Alternatively, set `sonar.qualitygate.wait=true` in CI so the CI job itself fails on a red gate (DOCS), and have Gatekeeper wait for **both** CI to be green and the gate to be `OK`.

### Rate limits (DOCS)

Some endpoints return **429**. The docs say to wait a few minutes before retrying. No numbers are published. **Handling:** on a 429, back off 60s, then 120s, then 240s; after 3 times, mark the job as needing a later rescan. Don't crash.

### Plan limits that matter (DOCS)

- **Free plan:** PR analysis only for PRs into the main branch. That's fine, because all Tron PRs target main. No custom quality gates (Sonar way is the default, which is fine).
- You're on the **Team trial** now. If it lapses, check that PR analysis into main still works.

---

## 4. CI for the `tron` repo (DOCS)

```yaml
# .github/workflows/ci.yml (sketch)
on: { push: { branches: [main] }, pull_request: { types: [opened, synchronize, reopened] } }
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4      # docs show newer majors; pin what exists
        with: { fetch-depth: 0 }
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22, cache: pnpm }
      - run: pnpm install --frozen-lockfile
      - run: pnpm lint
      - run: pnpm test --coverage      # vitest → coverage/lcov.info
      - uses: SonarSource/sonarqube-scan-action@v7   # UNVERIFIED latest tag; check Marketplace
        env: { SONAR_TOKEN: "${{ secrets.SONAR_TOKEN }}" }
```

```properties
# sonar-project.properties
sonar.organization=harsh-bugs4ever
sonar.projectKey=Harsh-bugs4ever_Tron
sonar.sources=src
sonar.tests=test
sonar.javascript.lcov.reportPaths=coverage/lcov.info
```

- **Before the first CI scan:** in SonarQube, go to Tron › **Administration › Analysis Method** and **turn off Automatic Analysis**. Otherwise the CI analysis fails.
- Add `SONAR_TOKEN` as a GitHub Actions secret on the `tron` repo (Settings › Secrets and variables › Actions).
- The target forks (Juice Shop, ufo) keep **Automatic Analysis**, so Tron's PRs to them get analysed without a CI setup. UNVERIFIED: whether automatic analysis analyses PRs on forks and reports a PR gate. **Test this early in step 2.2 by opening one PR on the ufo fork by hand.**

---

## 5. Open items (on the critical path)

1. ~~PR gate on the forks~~ **VERIFIED 2026-12-21** (ufo PR #1, now closed). Automatic Analysis analysed the PR without any CI, and `project_status?pullRequest=1` returned `OK`. It also posted a GitHub check run **"SonarCloud Code Analysis"** (pass), so `checkRuns` sees the gate too.
   **Gotcha:** right after `ce/activity` showed `SUCCESS`, the gate read **`NONE` for ~30 s** before turning `OK`. `waitForGate` must keep polling while the gate is `NONE` after a SUCCESS task (until the deadline), not return `NONE` at once.
2. ~~Tirion under `LocalSandbox inheritEnv:false` on Windows~~ **VERIFIED 2026-12-21:** `src/tools/tirion-worker.ts` ran real Tirion through Omega's `CommandSubagentRunner` with `minimalEnv({ DEEPSEEK_API_KEY })`. The task went on stdin with `--prompt -`. It fixed a scratch-repo bug, `ok: true`, path `omega` (no fallback needed), and no secrets appeared in the saved output.
3. **Vortex** stays blocked unless the organizers enable it. The design doesn't depend on it.

---

## 6. Running the night shift continuously on Windows

Start the PowerShell watchdog from the repo root:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/night.ps1 -Targets ufo,juice-shop -Until +6h
```

It runs `pnpm.cmd tron run --targets <Targets> --until <Until>` and restarts after unexpected exit codes (anything other than 0 or 130), logging each restart to `runs/watchdog.txt` and waiting 30 seconds between attempts. Restarts resume the stored run and its `until`; the watchdog gives up after 20 restarts.
