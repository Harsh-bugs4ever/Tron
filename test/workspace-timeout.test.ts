import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run, type RunResult } from "../src/tools/exec.js";
import { ensureWorkspace, resetToDefault } from "../src/tools/workspace.js";
import type { Target } from "../src/types.js";

vi.mock("../src/tools/exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/tools/exec.js")>();
  return { ...actual, run: vi.fn() };
});

let tmp: string | undefined;

afterEach(() => {
  if (tmp !== undefined) {
    rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  }
});

const target: Target = {
  id: "ufo",
  repo: "Harsh-bugs4ever/ufo",
  defaultBranch: "main",
  sonarProjectKey: "Harsh-bugs4ever_ufo",
  autoMerge: false,
};

function okResult(): RunResult {
  return { exitCode: 0, stdout: "", stderr: "", timedOut: false, ms: 1 };
}

describe("workspace git timeouts", () => {
  const runMock = vi.mocked(run);

  beforeEach(() => {
    runMock.mockReset();
    runMock.mockResolvedValue(okResult());
  });

  it("clones with the 15 minute timeout and keeps 120000 for other git calls", async () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-ws-timeout-"));
    const ws = await ensureWorkspace(target, {
      root: join(tmp, "workspaces"),
      remoteUrl: "https://example.test/ufo.git",
    });
    expect(ws).toBe(join(tmp, "workspaces", "ufo"));

    const calls = runMock.mock.calls.map((call) => ({
      args: call[1],
      timeoutMs: call[2].timeoutMs,
    }));
    const cloneCalls = calls.filter((call) => call.args.includes("clone"));
    expect(cloneCalls).toHaveLength(1);
    expect(cloneCalls[0]?.timeoutMs).toBe(900_000);
    expect(calls.length).toBeGreaterThan(1);
    for (const call of calls.filter((candidate) => !candidate.args.includes("clone"))) {
      expect(call.timeoutMs).toBe(120_000);
    }
  });

  it("keeps the 120000 timeout for resetToDefault git calls", async () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-ws-timeout-"));
    const ws = join(tmp, "ws");
    await resetToDefault(ws, "main");
    expect(runMock).toHaveBeenCalledTimes(4);
    for (const call of runMock.mock.calls) {
      expect(call[2].timeoutMs).toBe(120_000);
    }
  });
});
