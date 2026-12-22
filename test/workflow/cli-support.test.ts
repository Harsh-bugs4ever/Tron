import { describe, expect, it } from "vitest";
import type { StoredState } from "../../src/state/store.js";
import type { Job, JobState, Target } from "../../src/types.js";
import {
  UsageError,
  formatStatus,
  parsePositiveInt,
  parseUntil,
  selectTargets,
} from "../../src/workflow/cli-support.js";

const targets: Target[] = [
  {
    id: "ufo",
    repo: "Harsh-bugs4ever/ufo",
    defaultBranch: "main",
    sonarProjectKey: "Harsh-bugs4ever_ufo",
    autoMerge: true,
  },
  {
    id: "juice-shop",
    repo: "Harsh-bugs4ever/juice-shop",
    defaultBranch: "master",
    sonarProjectKey: "Harsh-bugs4ever_juice-shop",
    autoMerge: false,
  },
];

function makeJob(id: string, targetId: string, state: JobState): Job {
  return {
    id,
    targetId,
    finding: {
      source: "sonar",
      rule: "typescript:S5332",
      path: "src/app.ts",
      line: 1,
      message: "Use HTTPS",
      severity: "MEDIUM",
      tags: [],
    },
    state,
    attempts: 0,
    history: [],
  };
}

describe("parseUntil", () => {
  const base = Date.parse("2026-12-21T22:00:00.000Z");

  it("parses relative hours, minutes, seconds, combined values and Date now", () => {
    expect(parseUntil("+6h", base)).toBe("2026-12-22T04:00:00.000Z");
    expect(parseUntil("+30m", base)).toBe("2026-12-21T22:30:00.000Z");
    expect(parseUntil("+1h30m", base)).toBe("2026-12-21T23:30:00.000Z");
    expect(parseUntil("+45s", base)).toBe("2026-12-21T22:00:45.000Z");
    expect(parseUntil(" +30m ", new Date(base))).toBe("2026-12-21T22:30:00.000Z");
  });

  it("parses and normalizes ISO timestamps", () => {
    expect(parseUntil("2026-12-22T04:00:00Z", base)).toBe("2026-12-22T04:00:00.000Z");
    expect(parseUntil("2026-12-22T05:00:00+01:00", base)).toBe("2026-12-22T04:00:00.000Z");
  });

  it("rejects empty, malformed and non-finite times", () => {
    expect(() => parseUntil("", base)).toThrow(/Invalid --until/);
    expect(() => parseUntil("+", base)).toThrow(/Invalid --until/);
    expect(() => parseUntil("+abc", base)).toThrow(/Invalid --until/);
    expect(() => parseUntil("+5d", base)).toThrow(/Invalid --until/);
    expect(() => parseUntil("not-a-date", base)).toThrow(/Invalid --until/);
    expect(() => parseUntil("+6h", Number.NaN)).toThrow(/finite/);
  });
});

describe("parsePositiveInt", () => {
  it("parses positive integers and leaves undefined alone", () => {
    expect(parsePositiveInt(undefined, "cycle-minutes")).toBeUndefined();
    expect(parsePositiveInt("45", "cycle-minutes")).toBe(45);
    expect(parsePositiveInt(" 3 ", "max-cycles")).toBe(3);
  });

  it("rejects zero, negative, fractional and non-numeric values", () => {
    for (const value of ["0", "-1", "1.5", "abc", ""]) {
      expect(() => parsePositiveInt(value, "max-cycles")).toThrow(UsageError);
    }
  });
});

describe("selectTargets", () => {
  it("returns all targets when no spec is given", () => {
    expect(selectTargets(targets)).toEqual(targets);
    expect(selectTargets(targets, "")).toEqual(targets);
  });

  it("selects and deduplicates ids in the requested order", () => {
    const selected = selectTargets(targets, "juice-shop, ufo,juice-shop");
    expect(selected.map((target) => target.id)).toEqual(["juice-shop", "ufo"]);
  });

  it("throws a clear UsageError for unknown target ids", () => {
    expect(() => selectTargets(targets, "ufo,nope")).toThrow(UsageError);
    expect(() => selectTargets(targets, "ufo,nope")).toThrow(/Unknown target id\(s\): nope/);
    expect(() => selectTargets(targets, "ufo,nope")).toThrow(/Known targets: ufo, juice-shop/);
  });
});

describe("formatStatus", () => {
  it("prints run fields, current phase and job counts per target", () => {
    const state: StoredState = {
      run: {
        runId: "run-1",
        startedAt: "2026-12-21T22:00:00.000Z",
        until: "2026-12-22T04:00:00.000Z",
        restarts: 2,
        cycles: 3,
        current: { targetId: "ufo", phase: "jobs", jobId: "j1" },
      },
      jobs: [
        makeJob("j1", "ufo", "MERGED"),
        makeJob("j2", "ufo", "FAILED"),
        makeJob("j3", "juice-shop", "NEW"),
      ],
    };
    const text = formatStatus(state, targets);
    expect(text).toContain("runId: run-1");
    expect(text).toContain("startedAt: 2026-12-21T22:00:00.000Z");
    expect(text).toContain("until: 2026-12-22T04:00:00.000Z");
    expect(text).toContain("restarts: 2");
    expect(text).toContain("cycles: 3");
    expect(text).toContain("current: ufo/jobs/j1");
    expect(text).toContain(
      "  ufo: NEW=0 TRIAGED=0 FIXING=0 GATING=0 MERGED=1 READY=0 ISSUE_RAISED=0 NEEDS_HUMAN=0 FAILED=1",
    );
    expect(text).toContain(
      "  juice-shop: NEW=1 TRIAGED=0 FIXING=0 GATING=0 MERGED=0 READY=0 ISSUE_RAISED=0 NEEDS_HUMAN=0 FAILED=0",
    );
  });

  it("handles a current phase without a job id, missing runs and no jobs", () => {
    const text = formatStatus({
      run: {
        runId: "run-2",
        startedAt: "2026-12-21T22:00:00.000Z",
        until: "2026-12-22T04:00:00.000Z",
        restarts: 0,
        cycles: 1,
        current: { targetId: "ufo", phase: "scan" },
      },
      jobs: [],
    });
    expect(text).toContain("current: ufo/scan");
    expect(text).toContain("  (none)");

    const empty = formatStatus({ run: null, jobs: [] });
    expect(empty).toContain("runId: (none)");
    expect(empty).toContain("startedAt: (none)");
    expect(empty).toContain("until: (none)");
    expect(empty).toContain("restarts: 0");
    expect(empty).toContain("cycles: 0");
    expect(empty).toContain("current: none");
    expect(empty).toContain("  (none)");
  });

  it("includes configured targets with zero jobs", () => {
    const text = formatStatus({ run: null, jobs: [] }, [targets[0]!]);
    expect(text).toContain("  ufo: NEW=0");
  });
});
