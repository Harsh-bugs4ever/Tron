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
      { event: "tirion.started", detail: {} },
      { event: "error", detail: { error: "bare error" } },
      { event: "error", detail: { other: 1 } },
      { event: "error" },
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
