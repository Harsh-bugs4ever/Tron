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
