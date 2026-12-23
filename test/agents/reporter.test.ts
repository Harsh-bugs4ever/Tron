import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelProvider } from "@future-agi/omega-core";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FALLBACK_HANDOVER,
  buildReport,
  countJobs,
  fetchReadyPrStates,
  formatDuration,
  formatLocalDate,
  postReport,
  writeReport,
  type ReportState,
} from "../../src/agents/reporter.js";
import type { Finding, Job, JobState, RunState, Target } from "../../src/types.js";

let tmp: string | undefined;

afterEach(() => {
  if (tmp !== undefined) {
    rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  }
});

const run: RunState = {
  runId: "run-1",
  startedAt: "2026-12-21T22:00:00.000Z",
  until: "2026-12-22T05:00:00.000Z",
  restarts: 2,
  cycles: 5,
};

const ufoTarget: Target = {
  id: "ufo",
  repo: "Harsh-bugs4ever/ufo",
  defaultBranch: "main",
  sonarProjectKey: "Harsh-bugs4ever_ufo",
  autoMerge: true,
};

const juiceTarget: Target = {
  id: "juice-shop",
  repo: "Harsh-bugs4ever/juice-shop",
  defaultBranch: "master",
  sonarProjectKey: "Harsh-bugs4ever_juice-shop",
  autoMerge: false,
};

function makeJob(
  id: string,
  state: JobState,
  overrides: Partial<Job> = {},
  findingOverrides: Partial<Finding> = {},
): Job {
  return {
    id,
    targetId: "ufo",
    finding: {
      source: "sonar",
      rule: "typescript:S5332",
      path: "src/app.ts",
      line: 10,
      message: "Use HTTPS",
      severity: "MEDIUM",
      tags: [],
      ...findingOverrides,
    },
    state,
    attempts: 0,
    history: [],
    ...overrides,
  };
}

describe("reporter", () => {
  it("builds counts, a jobs table with links, failures, errors and run stats", () => {
    const jobs = [
      makeJob("j1", "MERGED", { prNumber: 5 }),
      makeJob("j2", "READY", { prNumber: 6 }),
      makeJob("j3", "ISSUE_RAISED", { targetId: "juice-shop", issueNumber: 9 }),
      makeJob("j4", "NEEDS_HUMAN", { targetId: "juice-shop" }),
      makeJob(
        "j5",
        "FAILED",
        { lastError: "tests failed" },
        { path: "src/bad.ts", line: 3 },
      ),
      makeJob("j6", "NEW", { targetId: "other" }),
    ];
    const state: ReportState = { run, jobs };
    const logLines = [
      JSON.stringify({
        ts: "2026-12-21T22:10:00.000Z",
        agent: "Scanner",
        jobId: null,
        event: "error",
        detail: { message: "sonar 500" },
      }),
      {
        ts: "2026-12-21T22:20:00.000Z",
        agent: "Gatekeeper",
        jobId: "j1",
        event: "error",
        detail: { reason: "gate timeout" },
      },
      { ts: "2026-12-21T22:05:00.000Z", event: "tirion.started", detail: {} },
      { ts: "2026-12-21T22:06:00.000Z", event: "error", detail: { error: "bare error" } },
      { ts: "2026-12-21T22:07:00.000Z", event: "error", detail: { other: 1 } },
      { ts: "2026-12-21T22:08:00.000Z", event: "error" },
      "{bad json",
      "[1,2]",
      "   ",
    ];
    const report = buildReport(state, logLines, {
      date: "2026-12-21",
      now: Date.parse(run.startedAt) + 90 * 60 * 1000,
      handover: "Everything looks safe today.",
      targets: [ufoTarget],
      repos: { "juice-shop": "Harsh-bugs4ever/juice-shop" },
    });

    expect(report).toContain("# Tron morning report — 2026-12-21");
    expect(report).toContain("**Found:** 6");
    expect(report).toContain("**Fixed and gated:** 2");
    expect(report).toContain("**Issues raised:** 1");
    expect(report).toContain("**Needs you:** 1");
    expect(report).toContain("**Failed:** 1");
    expect(report).toContain("Everything looks safe today.");
    const sectionOrder = [
      "## Needs you this morning",
      "## Fixed while you slept",
      "## What went wrong",
      "## The night in numbers",
      "## All findings",
    ].map((heading) => report.indexOf(heading));
    for (let index = 1; index < sectionOrder.length; index += 1) {
      expect(sectionOrder[index]).toBeGreaterThan(sectionOrder[index - 1]!);
    }
    expect(report).toContain(
      "- [PR #6](https://github.com/Harsh-bugs4ever/ufo/pull/6) — ufo: typescript:S5332 in src/app.ts:10 — review and merge if you agree",
    );
    expect(report).toContain(
      "- [PR #5](https://github.com/Harsh-bugs4ever/ufo/pull/5) — ufo: typescript:S5332 in src/app.ts:10",
    );
    expect(report).toContain("ufo: 0 issues raised, 0 marked needs-human (protected paths)");
    expect(report).toContain("juice-shop: 1 issues raised, 1 marked needs-human (protected paths)");
    expect(report).toContain("other: 0 issues raised, 0 marked needs-human (protected paths)");
    expect(report).toContain("<details><summary>All 6 findings</summary>");
    expect(report.trimEnd().endsWith("<!-- tron-report:2026-12-21 -->")).toBe(true);
    expect(report).toContain(
      "| ufo | typescript:S5332 | src/app.ts:10 | MERGED | [PR #5](https://github.com/Harsh-bugs4ever/ufo/pull/5) |",
    );
    expect(report).toContain(
      "| juice-shop | typescript:S5332 | src/app.ts:10 | ISSUE_RAISED | [Issue #9](https://github.com/Harsh-bugs4ever/juice-shop/issues/9) |",
    );
    expect(report).toContain("| other | typescript:S5332 | src/app.ts:10 | NEW | — |");
    expect(report).toContain("tests failed");
    expect(report).toContain("sonar 500");
    expect(report).toContain("gate timeout");
    expect(report).toContain("bare error");
    expect(report).toContain("unknown error");
    expect(report).toContain('{"other":1}');
    expect(report).toContain("- Time taken: 1h 30m");
    expect(report).toContain("- Restarts survived: 2");
    expect(report).toContain("- Cycles run: 5");
    expect(report).toContain("<!-- tron-report:2026-12-21 -->");
  });

  it("lists READY jobs with PR link and review prompt", () => {
    const report = buildReport(
      {
        run,
        jobs: [
          makeJob("ready", "READY", { prNumber: 8 }, { path: "src/ready.ts", line: 42 }),
        ],
      },
      [],
      { date: "2026-12-21", targets: [ufoTarget] },
    );
    expect(report).toContain("## Needs you this morning");
    expect(report).toContain(
      "- [PR #8](https://github.com/Harsh-bugs4ever/ufo/pull/8) — ufo: typescript:S5332 in src/ready.ts:42 — review and merge if you agree",
    );
    expect(report).toContain("ufo: 0 issues raised, 0 marked needs-human (protected paths)");
    expect(report).not.toContain("- Nothing to review.");
  });

  it("lists MERGED jobs under Fixed while you slept", () => {
    const report = buildReport(
      {
        run,
        jobs: [
          makeJob("merged", "MERGED", { prNumber: 7 }, { path: "src/fixed.ts", line: 9 }),
        ],
      },
      [],
      { date: "2026-12-21", targets: [ufoTarget] },
    );
    expect(report).toContain("## Fixed while you slept");
    expect(report).toContain(
      "- [PR #7](https://github.com/Harsh-bugs4ever/ufo/pull/7) — ufo: typescript:S5332 in src/fixed.ts:9",
    );
    expect(report).not.toContain("- Nothing merged tonight.");
  });

  it("writes empty-state lines when nothing needs review or was merged", () => {
    const report = buildReport({ run, jobs: [] }, [], {
      date: "2026-12-21",
      handover: "Quiet night.",
    });
    expect(report).toContain("## Needs you this morning\n\n- Nothing to review.");
    expect(report).toContain("## Fixed while you slept\n\n- Nothing merged tonight.");
    expect(report).toContain("## What went wrong\n\n- None.");
    expect(report).toContain("- Fix attempts by Tirion: 0");
    expect(report).toContain("- Quality gate passes: 0");
  });

  it("counts fix attempts and passing quality gates in the night numbers", () => {
    const ts = "2026-12-21T22:05:00.000Z";
    const logLines = [
      { ts, event: "tirion.finished", detail: {} },
      { ts, event: "tirion.finished", detail: {} },
      { ts, event: "tirion.finished", detail: {} },
      { ts, event: "gate.result", detail: { passed: true } },
      { ts, event: "gate.result", detail: { passed: true } },
      { ts, event: "gate.result", detail: { passed: false } },
      { ts, event: "gate.result", detail: { passed: "true" } },
      { ts, event: "gate.result" },
    ];
    const report = buildReport({ run, jobs: [] }, logLines, {
      date: "2026-12-21",
      now: Date.parse(run.startedAt) + 60_000,
    });
    expect(report).toContain("## The night in numbers");
    expect(report).toContain("- Time taken: 1m 0s");
    expect(report).toContain("- Restarts survived: 2");
    expect(report).toContain("- Cycles run: 5");
    expect(report).toContain("- Fix attempts by Tirion: 3");
    expect(report).toContain("- Quality gate passes: 2");
  });

  it("ignores log records from before the run started", () => {
    const logLines = [
      {
        ts: "2026-12-21T21:59:59.000Z",
        event: "error",
        detail: { message: "old error" },
      },
      { ts: "2026-12-21T21:59:59.000Z", event: "tirion.finished", detail: {} },
      {
        ts: "2026-12-21T21:59:59.000Z",
        event: "gate.result",
        detail: { passed: true },
      },
      { event: "error", detail: { message: "missing ts error" } },
      { ts: "bad-ts", event: "tirion.finished", detail: {} },
      { ts: "bad-ts", event: "gate.result", detail: { passed: true } },
      {
        ts: "2026-12-21T22:00:00.000Z",
        event: "error",
        detail: { message: "at start error" },
      },
      { ts: "2026-12-21T22:05:00.000Z", event: "tirion.finished", detail: {} },
      {
        ts: "2026-12-21T22:06:00.000Z",
        event: "gate.result",
        detail: { passed: true },
      },
    ];
    const report = buildReport({ run, jobs: [] }, logLines, {
      date: "2026-12-21",
      now: Date.parse(run.startedAt) + 60_000,
    });
    expect(report).toContain("at start error");
    expect(report).not.toContain("old error");
    expect(report).not.toContain("missing ts error");
    expect(report).toContain("- Fix attempts by Tirion: 1");
    expect(report).toContain("- Quality gate passes: 1");
  });

  it("caps Time taken at the run until when rebuilt later", () => {
    const report = buildReport({ run, jobs: [] }, [], {
      date: "2026-12-22",
      now: Date.parse(run.until) + 2 * 3_600_000,
    });
    expect(report).toContain("- Time taken: 7h 0m");
  });

  it("moves READY jobs with closed PRs to Reviewed and closed by you", () => {
    const report = buildReport(
      {
        run,
        jobs: [
          makeJob("ready", "READY", { prNumber: 11 }, { path: "src/closed.ts", line: 4 }),
        ],
      },
      [],
      {
        date: "2026-12-21",
        targets: [ufoTarget],
        prStates: { 11: { state: "closed", merged: false } },
      },
    );
    const needsSection = report.slice(
      report.indexOf("## Needs you this morning"),
      report.indexOf("## Fixed while you slept"),
    );
    expect(needsSection).not.toContain("review and merge if you agree");
    expect(needsSection).toContain("Reviewed and closed by you:");
    expect(needsSection).toContain(
      "- [PR #11](https://github.com/Harsh-bugs4ever/ufo/pull/11) — ufo: typescript:S5332 in src/closed.ts:4",
    );
  });

  it("lists READY jobs with merged PRs under Fixed while you slept", () => {
    const report = buildReport(
      {
        run,
        jobs: [
          makeJob("ready", "READY", { prNumber: 12 }, { path: "src/merged.ts", line: 8 }),
        ],
      },
      [],
      {
        date: "2026-12-21",
        targets: [ufoTarget],
        prStates: { 12: { state: "closed", merged: true } },
      },
    );
    const fixedSection = report.slice(
      report.indexOf("## Fixed while you slept"),
      report.indexOf("## What went wrong"),
    );
    expect(report).not.toContain("review and merge if you agree");
    expect(fixedSection).not.toContain("- Nothing merged tonight.");
    expect(fixedSection).toContain(
      "- [PR #12](https://github.com/Harsh-bugs4ever/ufo/pull/12) — ufo: typescript:S5332 in src/merged.ts:8 — merged by you",
    );
  });

  it("keeps READY jobs with unknown PR state in Needs you", () => {
    const report = buildReport(
      { run, jobs: [makeJob("ready", "READY", { prNumber: 13 })] },
      [],
      {
        date: "2026-12-21",
        targets: [ufoTarget],
        prStates: { 99: { state: "closed", merged: false } },
      },
    );
    const needsSection = report.slice(
      report.indexOf("## Needs you this morning"),
      report.indexOf("## Fixed while you slept"),
    );
    expect(needsSection).toContain("review and merge if you agree");
    expect(needsSection).not.toContain("Reviewed and closed by you:");
  });

  it("skips failed PR lookups when fetching READY PR states", async () => {
    const jobs = [
      makeJob("a", "READY", { prNumber: 1 }),
      makeJob("b", "READY", { prNumber: 2 }),
      makeJob("c", "READY", { prNumber: 3, targetId: "juice-shop" }),
      makeJob("merged", "MERGED", { prNumber: 4 }),
    ];
    const getPr = vi.fn(async (_repo: string, number: number) => {
      if (number === 2) {
        throw new Error("not found");
      }
      return { state: "open", merged: false };
    });
    const states = await fetchReadyPrStates(
      { run, jobs },
      { getPr },
      { targets: [ufoTarget, juiceTarget] },
    );
    expect(getPr).toHaveBeenCalledTimes(3);
    expect(getPr).toHaveBeenCalledWith("Harsh-bugs4ever/ufo", 1);
    expect(getPr).toHaveBeenCalledWith("Harsh-bugs4ever/ufo", 2);
    expect(getPr).toHaveBeenCalledWith("Harsh-bugs4ever/juice-shop", 3);
    expect(states).toEqual({
      1: { state: "open", merged: false },
      3: { state: "open", merged: false },
    });
  });

  it("wraps the full findings table in a details block with blank lines", () => {
    const report = buildReport(
      { run, jobs: [makeJob("j1", "MERGED", { prNumber: 5 })] },
      [],
      { date: "2026-12-21", targets: [ufoTarget] },
    );
    expect(report).toContain("## All findings");
    expect(report).toContain(
      "<details><summary>All 1 findings</summary>\n\n| Target | Rule | File | State | Link |",
    );
    expect(report).toContain(
      "| ufo | typescript:S5332 | src/app.ts:10 | MERGED | [PR #5](https://github.com/Harsh-bugs4ever/ufo/pull/5) |\n\n</details>",
    );
    expect(report.trimEnd().endsWith("<!-- tron-report:2026-12-21 -->")).toBe(true);
  });

  it("limits What went wrong to max problems and handles a missing run", () => {
    const state: ReportState = {
      run: null,
      jobs: [makeJob("f1", "FAILED", { lastError: "boom" })],
    };
    const report = buildReport(
      state,
      [
        { event: "error", detail: { message: "err1" } },
        { event: "error", detail: { message: "err2" } },
      ],
      { date: "2026-12-21", maxProblems: 2, repos: { ufo: "owner/repo" } },
    );
    expect(report).toContain("boom");
    expect(report).toContain("err1");
    expect(report).not.toContain("err2");
    expect(report).toContain("Time taken: 0s");
    expect(report).toContain("Restarts survived: 0");
    expect(report).toContain("Cycles run: 0");
    expect(report).toContain(FALLBACK_HANDOVER);

    const empty = buildReport({ run: null, jobs: [] }, [], { now: Date.parse("2026-12-21T12:00:00.000Z") });
    expect(empty).toContain("**Found:** 0");
    expect(empty).toContain("- None.");
    expect(empty).toContain("| Target | Rule | File | State | Link |");
  });

  it("normalizes handover lines and has deterministic formatting helpers", () => {
    const longHandover = Array.from({ length: 45 }, (_, index) => `word${String(index + 1)}`).join("  ");
    const state: ReportState = { run, jobs: [] };
    const capped = buildReport(state, [], { date: "2026-12-21", handover: longHandover });
    expect(capped).toContain("word40");
    expect(capped).not.toContain("word41");
    expect(buildReport(state, [], { date: "2026-12-21", handover: "   " })).toContain(
      FALLBACK_HANDOVER,
    );
    expect(countJobs([])).toEqual({
      found: 0,
      fixed: 0,
      issuesRaised: 0,
      needsYou: 0,
      failed: 0,
    });
    expect(formatDuration(0)).toBe("0s");
    expect(formatDuration(-5)).toBe("0s");
    expect(formatDuration(5_000)).toBe("5s");
    expect(formatDuration(125_000)).toBe("2m 5s");
    expect(formatDuration(3_660_000)).toBe("1h 1m");
    expect(formatLocalDate(new Date(2026, 11, 21, 23, 59, 0))).toBe("2026-12-21");
    expect(formatLocalDate("not a date")).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(formatLocalDate(new Date(2026, 0, 2, 1, 2, 3))).toBe("2026-01-02");
  });

  it("writes reports/morning-DATE.md with a model handover and logs report.written", async () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-reporter-"));
    const state: ReportState = {
      run,
      jobs: [makeJob("j1", "MERGED", { prNumber: 5 })],
    };
    const model = scriptedModel({ turns: ["One fix merged; nothing needs attention."] });
    const log = vi.fn();

    const written = await writeReport(state, [], {
      dir: tmp,
      date: "2026-12-21",
      now: Date.parse(run.startedAt) + 60_000,
      log,
      model,
      targets: [ufoTarget],
    });

    expect(model.calls).toBe(1);
    expect(written.date).toBe("2026-12-21");
    expect(written.path).toBe(join(tmp, "reports", "morning-2026-12-21.md"));
    expect(existsSync(written.path)).toBe(true);
    const file = readFileSync(written.path, "utf8");
    expect(file).toBe(written.content);
    expect(file).toContain("One fix merged; nothing needs attention.");
    expect(file).toContain("[PR #5](https://github.com/Harsh-bugs4ever/ufo/pull/5)");
    expect(written.counts).toEqual({
      found: 1,
      fixed: 1,
      issuesRaised: 0,
      needsYou: 0,
      failed: 0,
    });
    expect(log).toHaveBeenCalledWith(
      "Reporter",
      null,
      "report.written",
      expect.objectContaining({ date: "2026-12-21", found: 1, fixed: 1 }),
    );
  });

  it("uses a fixed handover sentence when the model fails, replies empty or is missing", async () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-reporter-"));
    const state: ReportState = { run, jobs: [] };
    const brokenModel = { provider: null as unknown as ModelProvider };
    const first = await writeReport(state, [], {
      dir: tmp,
      date: "2026-12-21",
      now: Date.parse(run.startedAt) + 5_000,
      model: brokenModel,
    });
    expect(first.content).toContain(FALLBACK_HANDOVER);

    const emptyModel = scriptedModel({ turns: ["   "] });
    const second = await writeReport(state, [], {
      dir: tmp,
      date: "2026-12-22",
      now: Date.parse(run.startedAt) + 5_000,
      model: emptyModel,
    });
    expect(second.content).toContain(FALLBACK_HANDOVER);

    const third = await writeReport(state, [], {
      dir: tmp,
      date: "2026-12-23",
      now: Date.parse(run.startedAt) + 5_000,
      handover: "Human handover.",
    });
    expect(third.content).toContain("Human handover.");

    const fourth = await writeReport(state, [], {
      dir: tmp,
      date: "2026-12-24",
      now: Date.parse(run.startedAt) + 5_000,
    });
    expect(fourth.content).toContain(FALLBACK_HANDOVER);

    const withErrors = await writeReport(
      { run, jobs: [makeJob("f1", "FAILED", { lastError: "broken" })] },
      [{ event: "error", detail: { message: "log failure" } }],
      {
        dir: tmp,
        date: "2026-12-25",
        now: Date.parse(run.startedAt) + 5_000,
        model: scriptedModel({ turns: ["Watch the failure."] }),
      },
    );
    expect(withErrors.content).toContain("Watch the failure.");
  });

  it("posts a new morning-report issue with the marker and labels", async () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-reporter-"));
    const createIssue = vi.fn(async () => ({
      number: 12,
      state: "open",
      url: "https://github.com/Harsh-bugs4ever/Tron/issues/12",
    }));
    const updateIssueBody = vi.fn(async () => undefined);
    const findByMarker = vi.fn(async () => null);
    const log = vi.fn();

    const posted = await postReport(
      { date: "2026-12-21", content: "# Report\n\nAll good." },
      {
        github: { createIssue, updateIssueBody, findByMarker },
        root: tmp,
        log,
      },
    );

    expect(findByMarker).toHaveBeenCalledWith(
      "Harsh-bugs4ever/Tron",
      "issue",
      "tron-report:2026-12-21",
    );
    expect(createIssue).toHaveBeenCalledTimes(1);
    const [repo, input] = createIssue.mock.calls[0] as unknown as [
      string,
      { title: string; body: string; labels: string[] },
    ];
    expect(repo).toBe("Harsh-bugs4ever/Tron");
    expect(input.title).toBe("Tron morning report — 2026-12-21");
    expect(input.body).toContain("# Report");
    expect(input.body).toContain("<!-- tron-report:2026-12-21 -->");
    expect(input.labels).toEqual(["tron", "morning-report"]);
    expect(updateIssueBody).toHaveBeenCalledTimes(1);
    expect(updateIssueBody).toHaveBeenCalledWith("Harsh-bugs4ever/Tron", 12, input.body);
    expect(posted).toEqual({
      number: 12,
      url: "https://github.com/Harsh-bugs4ever/Tron/issues/12",
      created: true,
      updated: true,
    });
    expect(log).toHaveBeenCalledWith(
      "Reporter",
      null,
      "report.posted",
      expect.objectContaining({ repo: "Harsh-bugs4ever/Tron", number: 12, updated: true }),
    );
    const cacheFile = join(tmp, ".tron", "report-issue-2026-12-21.json");
    const cached = JSON.parse(readFileSync(cacheFile, "utf8")) as { issueNumber: number };
    expect(cached.issueNumber).toBe(12);
  });

  it("updates an existing morning-report issue in place instead of creating another", async () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-reporter-"));
    const createIssue = vi.fn(async () => ({
      number: 99,
      state: "open",
      url: "https://example.test/99",
    }));
    const updateIssueBody = vi.fn(async () => undefined);
    const findByMarker = vi.fn(async () => ({
      number: 12,
      state: "open",
      url: "https://github.com/Harsh-bugs4ever/Tron/issues/12",
    }));
    const log = vi.fn();

    const posted = await postReport(
      { date: "2026-12-21", content: "# Report\n\nUpdated.\n<!-- tron-report:2026-12-21 -->" },
      {
        github: { createIssue, updateIssueBody, findByMarker },
        reportRepo: "owner/repo",
        root: tmp,
        log,
      },
    );

    expect(findByMarker).toHaveBeenCalledWith("owner/repo", "issue", "tron-report:2026-12-21");
    expect(createIssue).not.toHaveBeenCalled();
    expect(updateIssueBody).toHaveBeenCalledWith(
      "owner/repo",
      12,
      "# Report\n\nUpdated.\n<!-- tron-report:2026-12-21 -->",
    );
    expect(posted).toEqual({
      number: 12,
      url: "https://github.com/Harsh-bugs4ever/Tron/issues/12",
      created: false,
      updated: true,
    });
    expect(log).toHaveBeenCalledWith(
      "Reporter",
      null,
      "report.posted",
      expect.objectContaining({ repo: "owner/repo", number: 12, updated: true }),
    );
    expect(
      JSON.parse(readFileSync(join(tmp, ".tron", "report-issue-2026-12-21.json"), "utf8")),
    ).toMatchObject({ issueNumber: 12 });

    const createIssueWithoutFinder = vi.fn(async () => ({
      number: 13,
      state: "open",
      url: "https://example.test/13",
    }));
    updateIssueBody.mockClear();
    const fallback = await postReport(
      { date: "2026-12-22", content: "Body without marker" },
      {
        github: { createIssue: createIssueWithoutFinder, updateIssueBody },
        root: tmp,
        logger: undefined,
      },
    );
    expect(fallback.created).toBe(true);
    expect(fallback.updated).toBe(true);
    expect(createIssueWithoutFinder).toHaveBeenCalledTimes(1);
    const [, fallbackInput] = createIssueWithoutFinder.mock.calls[0] as unknown as [
      string,
      { body: string },
    ];
    expect(fallbackInput.body).toContain("<!-- tron-report:2026-12-22 -->");
    expect(updateIssueBody).toHaveBeenCalledWith(
      "Harsh-bugs4ever/Tron",
      13,
      fallbackInput.body,
    );
    expect(
      JSON.parse(readFileSync(join(tmp, ".tron", "report-issue-2026-12-22.json"), "utf8")),
    ).toMatchObject({ issueNumber: 13 });
  });

  it("checks the cached report issue number before findByMarker and createIssue", async () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-reporter-"));
    const createIssue = vi.fn(async () => ({
      number: 12,
      state: "open",
      url: "https://github.com/Harsh-bugs4ever/Tron/issues/12",
    }));
    const updateIssueBody = vi.fn(async () => undefined);
    const findByMarker = vi.fn(async () => null);
    const log = vi.fn();

    const first = await postReport(
      { date: "2026-12-21", content: "first body" },
      { github: { createIssue, updateIssueBody, findByMarker }, root: tmp, log },
    );
    expect(first.number).toBe(12);
    expect(createIssue).toHaveBeenCalledTimes(1);
    expect(findByMarker).toHaveBeenCalledTimes(1);

    const second = await postReport(
      { date: "2026-12-21", content: "second body" },
      { github: { createIssue, updateIssueBody, findByMarker }, root: tmp, log },
    );
    expect(second).toEqual({
      number: 12,
      url: "https://github.com/Harsh-bugs4ever/Tron/issues/12",
      created: false,
      updated: true,
    });
    expect(createIssue).toHaveBeenCalledTimes(1);
    expect(findByMarker).toHaveBeenCalledTimes(1);
    expect(updateIssueBody).toHaveBeenLastCalledWith(
      "Harsh-bugs4ever/Tron",
      12,
      expect.stringContaining("second body"),
    );
  });

  it("ignores malformed cache files and accepts a bare number cache", async () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-reporter-"));
    const cacheDir = join(tmp, ".tron");
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, "report-issue-2026-12-21.json"), "{bad", "utf8");
    const createIssue = vi.fn(async () => ({
      number: 21,
      state: "open",
      url: "https://example.test/21",
    }));
    const updateIssueBody = vi.fn(async () => undefined);
    const findByMarker = vi.fn(async () => null);
    const first = await postReport(
      { date: "2026-12-21", content: "body" },
      {
        github: { createIssue, updateIssueBody, findByMarker },
        root: tmp,
      },
    );
    expect(first.number).toBe(21);
    expect(createIssue).toHaveBeenCalledTimes(1);

    writeFileSync(join(cacheDir, "report-issue-2026-12-22.json"), "42", "utf8");
    const second = await postReport(
      { date: "2026-12-22", content: "cached" },
      {
        github: { createIssue, updateIssueBody, findByMarker },
        root: tmp,
      },
    );
    expect(second).toEqual({ number: 42, url: "", created: false, updated: true });
    expect(createIssue).toHaveBeenCalledTimes(1);
    expect(updateIssueBody).toHaveBeenLastCalledWith(
      "Harsh-bugs4ever/Tron",
      42,
      expect.stringContaining("cached"),
    );
  });
});
