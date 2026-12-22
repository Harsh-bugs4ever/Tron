import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SubagentRunResult } from "@future-agi/omega-core";
import { afterEach, describe, expect, it } from "vitest";
import { minimalEnv, run } from "../src/tools/exec.js";
import { runTirion } from "../src/tools/tirion-worker.js";

const fakeTirion = fileURLToPath(new URL("./fixtures/fake-tirion.mjs", import.meta.url));
let tmp: string | undefined;
let workspace: string;
let runsDir: string;

const savedEnv = {
  DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
  GITHUB_TOKEN: process.env.GITHUB_TOKEN,
  SONAR_TOKEN: process.env.SONAR_TOKEN,
};

function restoreEnv(key: keyof typeof savedEnv): void {
  const value = savedEnv[key];
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

async function git(cwd: string, args: readonly string[]): Promise<void> {
  const result = await run("git", args, {
    cwd,
    env: minimalEnv(),
    timeoutMs: 30000,
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}${result.stdout}`);
  }
}

async function setup(): Promise<void> {
  tmp = mkdtempSync(join(tmpdir(), "tron-tirion-"));
  workspace = join(tmp, "workspace");
  runsDir = join(tmp, "runs", "tirion");
  await git(tmp, ["init", workspace]);
  writeFileSync(join(workspace, "target.txt"), "old\n");
  await git(workspace, ["add", "."]);
  await git(workspace, [
    "-c",
    "user.name=Tron",
    "-c",
    "user.email=tron@users.noreply.github.com",
    "commit",
    "-m",
    "init",
  ]);
  process.env.DEEPSEEK_API_KEY = "test-deepseek-key";
  process.env.GITHUB_TOKEN = "gh-secret-must-not-leak";
  process.env.SONAR_TOKEN = "sonar-secret-must-not-leak";
}

function commonOptions(jobId: string, task: string) {
  return {
    jobId,
    workspace,
    task,
    timeoutSec: 10,
    maxModelRequests: 5,
    tirionBin: [process.execPath, fakeTirion] as const,
    runsDir,
  };
}

function fakeRunnerResult(
  stdout: string,
  overrides: Partial<SubagentRunResult> = {},
): SubagentRunResult {
  return {
    id: "subagent-test",
    profileId: "tirion",
    profileName: "Tirion",
    runtime: "shell",
    status: "succeeded",
    command: "tirion",
    args: [],
    cwd: workspace,
    startedAt: new Date(0).toISOString(),
    endedAt: new Date(0).toISOString(),
    durationMs: 0,
    exitCode: 0,
    stdout,
    stderr: "",
    timedOut: false,
    cancelled: false,
    timeoutMs: 1000,
    summary: "",
    evidence: {
      commandLine: [],
      sandboxMode: "local",
      taskPreview: "",
      stdoutPreview: "",
      stderrPreview: "",
      stdoutBytes: 0,
      stderrBytes: 0,
    },
    ...overrides,
  };
}

function lastPathUsed(): string {
  const logFile = join(dirname(runsDir), "tron-night.log");
  const lines = readFileSync(logFile, "utf8").trim().split(/\r?\n/);
  const record = JSON.parse(lines[lines.length - 1] ?? "{}") as {
    event: string;
    detail: { path: string };
  };
  expect(record.event).toBe("tirion.path");
  return record.detail.path;
}

afterEach(() => {
  restoreEnv("DEEPSEEK_API_KEY");
  restoreEnv("GITHUB_TOKEN");
  restoreEnv("SONAR_TOKEN");
  if (tmp !== undefined) {
    rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  }
});

describe("runTirion", () => {
  it("runs the fake tirion through Omega, saves artifacts and passes only minimal env", async () => {
    await setup();
    const task = "MODE:success ECHO_ENV";
    const result = await runTirion(commonOptions("job-ok", task));

    expect(result.ok).toBe(true);
    expect(result.outcome).toBe("completed");
    expect(result.tirionExit).toBe(0);
    expect(result.changedFiles).toEqual(["target.txt"]);
    expect(result.linesChanged).toBe(1);
    expect(result.logPath).toBe(join(runsDir, "job-ok.json"));
    expect(result.reason).toBeUndefined();

    const envInfo = JSON.parse(result.summary) as Record<string, boolean>;
    expect(envInfo.hasGithub).toBe(false);
    expect(envInfo.hasSonar).toBe(false);
    expect(envInfo.hasDeepseek).toBe(true);

    expect(readFileSync(join(runsDir, "job-ok.prompt.md"), "utf8")).toBe(task);
    expect(JSON.parse(readFileSync(result.logPath, "utf8")).outcome.status).toBe("completed");
    expect(readFileSync(join(runsDir, "job-ok.err"), "utf8")).toBe("");
    expect(["omega", "exec"]).toContain(lastPathUsed());
  });

  it("reports non-zero exit with a reason", async () => {
    await setup();
    const result = await runTirion(commonOptions("job-nonzero", "MODE:nonzero"));
    expect(result.ok).toBe(false);
    expect(result.tirionExit).toBe(7);
    expect(result.reason).toContain("exited with code 7");
    expect(result.reason).toContain("fake tirion failed");
    expect(result.changedFiles).toEqual([]);
    expect(readFileSync(join(runsDir, "job-nonzero.err"), "utf8")).toContain("fake tirion failed");
  });

  it("reports timeout when fake tirion exits on its own --timeout", async () => {
    await setup();
    const result = await runTirion({
      ...commonOptions("job-timeout", "MODE:timeout"),
      timeoutSec: 0.05,
    });
    expect(result.ok).toBe(false);
    expect(result.tirionExit).toBe(143);
    expect(result.reason).toContain("exited with code 143");
    expect(existsSync(result.logPath)).toBe(true);
  });

  it("reports a wrapper timeout when the runner returns timedOut", async () => {
    await setup();
    const result = await runTirion({
      ...commonOptions("job-wrapper-timeout", "MODE:nochange"),
      timeoutSec: 1,
      runner: {
        run: async () =>
          fakeRunnerResult("", { timedOut: true, exitCode: 143, status: "timed_out" }),
      },
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("tirion timed out after 1s");
  });

  it("reports invalid, empty and non-object JSON", async () => {
    await setup();
    const invalid = await runTirion(commonOptions("job-invalid", "MODE:invalid"));
    expect(invalid.ok).toBe(false);
    expect(invalid.reason).toContain("invalid tirion result JSON");
    expect(invalid.tirionExit).toBe(0);
    expect(invalid.outcome).toBe("");

    const empty = await runTirion(commonOptions("job-empty", "MODE:empty"));
    expect(empty.ok).toBe(false);
    expect(empty.reason).toBe("tirion produced no result JSON");

    const array = await runTirion(commonOptions("job-array", "MODE:array"));
    expect(array.ok).toBe(false);
    expect(array.reason).toBe("tirion result JSON is not an object");
  });

  it("reports completed but no changes", async () => {
    await setup();
    const result = await runTirion(commonOptions("job-nochange", "MODE:nochange"));
    expect(result.ok).toBe(false);
    expect(result.outcome).toBe("completed");
    expect(result.tirionExit).toBe(0);
    expect(result.summary).toBe("nothing changed");
    expect(result.changedFiles).toEqual([]);
    expect(result.reason).toBe("tirion completed but made no changes");
  });

  it("reports a non-completed outcome with its reason", async () => {
    await setup();
    const result = await runTirion(commonOptions("job-incomplete", "MODE:incomplete"));
    expect(result.ok).toBe(false);
    expect(result.outcome).toBe("incomplete");
    expect(result.summary).toBe("partial");
    expect(result.reason).toBe('tirion outcome was "incomplete": step_limit');
  });

  it("falls back to exec.run on a start error code", async () => {
    await setup();
    const result = await runTirion({
      ...commonOptions("job-fallback", "MODE:success ECHO_ENV"),
      runner: {
        run: async () => {
          throw Object.assign(new Error("spawn tirion ENOENT"), { code: "ENOENT" });
        },
      },
    });
    expect(result.ok).toBe(true);
    expect(result.changedFiles).toEqual(["target.txt"]);
    const envInfo = JSON.parse(result.summary) as Record<string, boolean>;
    expect(envInfo.hasGithub).toBe(false);
    expect(envInfo.hasSonar).toBe(false);
    expect(envInfo.hasDeepseek).toBe(true);
    expect(lastPathUsed()).toBe("exec");
  });

  it("falls back when the error message says not supported", async () => {
    await setup();
    const result = await runTirion({
      ...commonOptions("job-fallback-msg", "MODE:success"),
      runner: {
        run: async () => {
          throw new Error("sandbox is not supported on this platform");
        },
      },
    });
    expect(result.ok).toBe(true);
    expect(result.changedFiles).toEqual(["target.txt"]);
    expect(lastPathUsed()).toBe("exec");
  });

  it("does not run twice on a non-start error and passes the timeout buffer", async () => {
    await setup();
    let seenTimeoutMs: number | undefined;
    const result = await runTirion({
      ...commonOptions("job-runner-error", "MODE:success"),
      timeoutSec: 5,
      runner: {
        run: async (input) => {
          seenTimeoutMs = input.timeoutMs;
          throw new Error("boom after spawn");
        },
      },
    });
    expect(seenTimeoutMs).toBe(65_000);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("boom after spawn");
    expect(result.changedFiles).toEqual([]);
    expect(readFileSync(join(workspace, "target.txt"), "utf8")).toBe("old\n");
    expect(lastPathUsed()).toBe("omega");
  });

  it("redacts DEEPSEEK_API_KEY and options.secrets from stdout and stderr", async () => {
    await setup();
    const customSecret = "custom-secret-value-123";
    const result = await runTirion({
      ...commonOptions("job-redact", `MODE:leak ${customSecret}`),
      secrets: [customSecret],
    });
    expect(result.ok).toBe(true);
    expect(result.changedFiles).toEqual(["target.txt"]);

    const json = readFileSync(result.logPath, "utf8");
    const err = readFileSync(join(runsDir, "job-redact.err"), "utf8");
    expect(json).toContain("***");
    expect(json).not.toContain("test-deepseek-key");
    expect(json).not.toContain(customSecret);
    expect(err).toContain("***");
    expect(err).not.toContain("test-deepseek-key");
    expect(err).not.toContain(customSecret);
    expect(result.summary).not.toContain("test-deepseek-key");
    expect(result.summary).not.toContain(customSecret);
  });

  it("uses allow-and-record without allowing network and parses permission lines", async () => {
    await setup();
    writeFileSync(join(workspace, "target.txt"), "fixed\n", "utf8");
    let seenArgs: readonly string[] = [];
    const result = await runTirion({
      ...commonOptions("job-permissions", "MODE:success"),
      runner: {
        run: async (input) => {
          seenArgs = input.profile.args ?? [];
          return fakeRunnerResult(
            JSON.stringify({ outcome: { status: "completed" }, final_text: "ok" }),
            {
              stderr:
                "permission: denied network\nwarning: be careful\npermission: recorded tool\n",
            },
          );
        },
      },
    });

    const modeIndex = seenArgs.indexOf("--prompt-permission-mode");
    expect(seenArgs[modeIndex + 1]).toBe("allow-and-record");
    expect(seenArgs).not.toContain("fail-on-ask");
    expect(seenArgs).not.toContain("--allow-network");
    expect(result.ok).toBe(true);
    expect(result.permissions).toEqual([
      "permission: denied network",
      "permission: recorded tool",
    ]);
  });

  it("builds failure reasons from the last error line or first meaningful stderr line and caps at 300 chars", async () => {
    await setup();
    const lastError = await runTirion({
      ...commonOptions("job-reason-error", "MODE:x"),
      runner: {
        run: async () =>
          fakeRunnerResult("not json", {
            exitCode: 1,
            stderr:
              "tirion: session abc\nwarning: caution\nerror: first error\nerror: last error\npermission: p\n",
          }),
      },
    });
    expect(lastError.reason).toContain("tirion exited with code 1");
    expect(lastError.reason).toContain("error: last error");
    expect(lastError.reason).not.toContain("error: first error");
    expect(lastError.permissions).toEqual(["permission: p"]);

    const fallback = await runTirion({
      ...commonOptions("job-reason-fallback", "MODE:x"),
      runner: {
        run: async () =>
          fakeRunnerResult("", {
            exitCode: 1,
            stderr:
              "tirion: session abc\nwarning: caution\nactual failure\npermission: p\n",
          }),
      },
    });
    expect(fallback.reason).toContain("actual failure");

    const fromOutcome = await runTirion({
      ...commonOptions("job-reason-outcome", "MODE:x"),
      runner: {
        run: async () =>
          fakeRunnerResult(
            JSON.stringify({ outcome: { status: "incomplete", reason: "step_limit" } }),
            { exitCode: 1, stderr: "tirion: session abc\nwarning: caution\n" },
          ),
      },
    });
    expect(fromOutcome.reason).toContain("step_limit");

    const capped = await runTirion({
      ...commonOptions("job-reason-cap", "MODE:x"),
      runner: {
        run: async () =>
          fakeRunnerResult("", {
            exitCode: 1,
            stderr: `error: ${"x".repeat(400)}\n`,
          }),
      },
    });
    expect(capped.reason).toBeDefined();
    expect(capped.reason!.length).toBeLessThanOrEqual(300);
    expect(capped.reason).toContain("tirion exited with code 1");
  });

  it("uses permissions.auto_approved from result JSON when stderr has no permission lines", async () => {
    await setup();
    writeFileSync(join(workspace, "target.txt"), "fixed\n", "utf8");
    const fromJson = await runTirion({
      ...commonOptions("job-auto-approved", "MODE:success"),
      runner: {
        run: async () =>
          fakeRunnerResult(
            JSON.stringify({
              outcome: { status: "completed" },
              final_text: "ok",
              permissions: { auto_approved: 3 },
            }),
            { stderr: "" },
          ),
      },
    });
    expect(fromJson.ok).toBe(true);
    expect(fromJson.permissions).toEqual([]);
    expect(fromJson.permissionCount).toBe(3);

    const fromStderr = await runTirion({
      ...commonOptions("job-auto-approved-stderr", "MODE:success"),
      runner: {
        run: async () =>
          fakeRunnerResult(
            JSON.stringify({
              outcome: { status: "completed" },
              final_text: "ok",
              permissions: { auto_approved: 9 },
            }),
            { stderr: "permission: one\n" },
          ),
      },
    });
    expect(fromStderr.permissions).toEqual(["permission: one"]);
    expect(fromStderr.permissionCount).toBe(1);
  });

  it("rejects an empty tirionBin array", async () => {
    await setup();
    await expect(
      runTirion({
        ...commonOptions("job-bin", "MODE:success"),
        tirionBin: [],
      }),
    ).rejects.toThrow("tirionBin must contain a command");
  });
});
