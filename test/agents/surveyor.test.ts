import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  loadProfile,
  profilePath,
  saveProfile,
  survey,
  testCommandFor,
  type CommandRunner,
  type ScriptRunner,
} from "../../src/agents/surveyor.js";
import type { RunResult, StringEnv } from "../../src/tools/exec.js";
import type { ConfirmedCommand, RepoProfile, Target } from "../../src/types.js";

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
  autoMerge: true,
};

function runResult(overrides: Partial<RunResult> = {}): RunResult {
  return { exitCode: 0, stdout: "", stderr: "", timedOut: false, ms: 15, ...overrides };
}

function makeWs(files: Record<string, string>): string {
  tmp = mkdtempSync(join(tmpdir(), "tron-surveyor-"));
  const ws = join(tmp, "ws");
  mkdirSync(ws, { recursive: true });
  for (const [relative, content] of Object.entries(files)) {
    const file = join(ws, relative);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, "utf8");
  }
  return ws;
}

function command(overrides: Partial<ConfirmedCommand> = {}): ConfirmedCommand {
  return { cmd: "cmd", ok: true, exitCode: 0, ms: 1, ...overrides };
}

describe("surveyor", () => {
  it("detects pnpm and typescript, runs install/build/lint/test and saves the profile", async () => {
    const ws = makeWs({
      "package.json": JSON.stringify({
        scripts: { build: "tsc", lint: "eslint .", test: "vitest" },
      }),
      "pnpm-lock.yaml": "lockfileVersion: 9\n",
      "tsconfig.json": "{}",
    });
    const calls: Array<{
      cmd: string;
      args: readonly string[];
      cwd: string;
      timeoutMs: number | undefined;
    }> = [];
    const runCommand = vi.fn(
      async (cmd: string, args: readonly string[], options: { cwd: string; timeoutMs?: number }) => {
        calls.push({ cmd, args, cwd: options.cwd, timeoutMs: options.timeoutMs });
        return runResult({ ms: 10 });
      },
    ) as unknown as CommandRunner;
    const scripts: string[] = [];
    const runScript = vi.fn(
      async (pm: string, script: string, options: { timeoutMs?: number }) => {
        expect(options.timeoutMs).toBe(600_000);
        scripts.push(`${pm}:${script}`);
        return runResult({ ms: 20 });
      },
    ) as unknown as ScriptRunner;
    const log = vi.fn();

    const profile = await survey(target, ws, {
      root: tmp!,
      log,
      run: runCommand,
      runScript,
    });

    expect(profile.targetId).toBe("ufo");
    expect(profile.language).toBe("typescript");
    expect(profile.packageManager).toBe("pnpm");
    expect(profile.install).toEqual({
      cmd: "pnpm install --frozen-lockfile",
      ok: true,
      exitCode: 0,
      ms: 10,
    });
    expect(profile.build).toEqual({ cmd: "pnpm run build", ok: true, exitCode: 0, ms: 20 });
    expect(profile.lint).toEqual({ cmd: "pnpm run lint", ok: true, exitCode: 0, ms: 20 });
    expect(profile.test).toEqual({ cmd: "pnpm run test", ok: true, exitCode: 0, ms: 20 });
    expect(profile.baselineFailures).toEqual([]);
    expect(scripts).toEqual(["pnpm:build", "pnpm:lint", "pnpm:test"]);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.cwd).toBe(ws);
    expect(calls[0]?.timeoutMs).toBe(600_000);
    if (process.platform === "win32") {
      expect(calls[0]?.cmd).toMatch(/cmd\.exe$/i);
      expect(calls[0]?.args.slice(-3)).toEqual(["pnpm", "install", "--frozen-lockfile"]);
    } else {
      expect(calls[0]?.cmd).toBe("pnpm");
      expect(calls[0]?.args).toEqual(["install", "--frozen-lockfile"]);
    }

    const saved = loadProfile("ufo", { root: tmp! });
    expect(saved).toEqual(profile);
    const savedPath = profilePath("ufo", { root: tmp! });
    expect(existsSync(savedPath)).toBe(true);
    expect(existsSync(`${savedPath}.tmp`)).toBe(false);
    expect(log).toHaveBeenCalledWith(
      "Surveyor",
      null,
      "onboard.surveyed",
      expect.objectContaining({
        targetId: "ufo",
        language: "typescript",
        packageManager: "pnpm",
        baselineFailures: [],
      }),
    );
  });

  it("detects yarn and javascript, skips install and a null test script, and records failed build", async () => {
    const ws = makeWs({
      "package.json": JSON.stringify({
        scripts: { build: "broken", lint: "eslint .", test: "vitest" },
      }),
      "yarn.lock": "",
    });
    const scripts: string[] = [];
    const runScript = vi.fn(async (_pm: string, script: string) => {
      scripts.push(script);
      return runResult({ exitCode: script === "build" ? 1 : 0, ms: 7 });
    }) as unknown as ScriptRunner;
    const runCommand = vi.fn(async () => {
      throw new Error("install should not run");
    }) as unknown as CommandRunner;

    const profile = await survey(
      { ...target, id: "juice-shop", install: false, testScript: null },
      ws,
      { root: tmp!, run: runCommand, runScript },
    );

    expect(profile.language).toBe("javascript");
    expect(profile.packageManager).toBe("yarn");
    expect(profile.install).toEqual({
      cmd: "install (skipped)",
      ok: true,
      exitCode: 0,
      ms: 0,
    });
    expect(profile.build).toEqual({ cmd: "yarn run build", ok: false, exitCode: 1, ms: 7 });
    expect(profile.lint).toEqual({ cmd: "yarn run lint", ok: true, exitCode: 0, ms: 7 });
    expect(profile.test).toBeUndefined();
    expect(profile.baselineFailures).toEqual([]);
    expect(scripts).toEqual(["build", "lint"]);
    expect(runCommand).not.toHaveBeenCalled();
  });

  it("uses npm ci, a custom test script and records failing or timed-out tests as baseline failures", async () => {
    const ws = makeWs({
      "package.json": JSON.stringify({ scripts: { "test:unit": "vitest" } }),
    });
    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const runCommand = vi.fn(async (cmd: string, args: readonly string[]) => {
      calls.push({ cmd, args });
      return runResult({ ms: 3 });
    }) as unknown as CommandRunner;
    const runScript = vi.fn(async () => runResult({ exitCode: 1, ms: 9 })) as unknown as ScriptRunner;

    const profile = await survey(
      { ...target, testScript: "test:unit" },
      ws,
      { root: tmp!, run: runCommand, runScript },
    );

    expect(profile.language).toBe("javascript");
    expect(profile.packageManager).toBe("npm");
    expect(profile.install).toEqual({ cmd: "npm ci", ok: true, exitCode: 0, ms: 3 });
    expect(profile.test).toEqual({
      cmd: "npm run test:unit",
      ok: false,
      exitCode: 1,
      ms: 9,
    });
    expect(profile.baselineFailures).toEqual(["test"]);
    expect(runScript).toHaveBeenCalledWith(
      "npm",
      "test:unit",
      expect.objectContaining({ cwd: ws, timeoutMs: 600_000 }),
    );
    expect(calls).toHaveLength(1);

    const timeoutWs = makeWs({
      "package.json": JSON.stringify({ scripts: { test: "vitest" } }),
    });
    const timedOutScript = vi.fn(async () =>
      runResult({ exitCode: 0, timedOut: true, ms: 600_000 }),
    ) as unknown as ScriptRunner;
    const timedOut = await survey(target, timeoutWs, {
      root: tmp!,
      run: vi.fn(async () => runResult()) as unknown as CommandRunner,
      runScript: timedOutScript,
      timeoutMs: 500,
    });
    expect(timedOut.test?.ok).toBe(false);
    expect(timedOut.baselineFailures).toEqual(["test"]);
  });

  it("handles spawn errors, malformed package.json and repositories without a package manifest", async () => {
    const ws = makeWs({ "README.md": "hello\n" });
    const throwingRun = vi.fn(async () => {
      throw new Error("spawn failed");
    }) as unknown as CommandRunner;
    const times = [1_000, 1_250, 1_000];
    const now = vi.fn(() => times.shift() ?? 1_000);
    const profile = await survey(target, ws, {
      root: tmp!,
      run: throwingRun,
      now,
    });
    expect(profile.language).toBe("other");
    expect(profile.packageManager).toBe("npm");
    expect(profile.install).toEqual({
      cmd: "npm ci",
      ok: false,
      exitCode: -1,
      ms: 250,
    });
    expect(profile.build).toBeUndefined();
    expect(profile.lint).toBeUndefined();
    expect(profile.test).toBeUndefined();
    expect(profile.surveyedAt).toBe(new Date(1_000).toISOString());
    expect(now).toHaveBeenCalled();

    const malformedWs = makeWs({ "package.json": "{oops" });
    const malformed = await survey({ ...target, install: false }, malformedWs, {
      root: tmp!,
    });
    expect(malformed.language).toBe("javascript");
    expect(malformed.install.ok).toBe(true);
    expect(malformed.test).toBeUndefined();
    expect(malformed.baselineFailures).toEqual([]);
  });

  it("returns null for a missing profile and throws on invalid profile JSON", () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-surveyor-"));
    expect(loadProfile("missing", { root: tmp })).toBeNull();
    const file = profilePath("broken", { root: tmp });
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "{not json", "utf8");
    expect(() => loadProfile("broken", tmp)).toThrow();
    const profile: RepoProfile = {
      targetId: "saved",
      language: "other",
      packageManager: "npm",
      install: command({ cmd: "npm ci" }),
      baselineFailures: [],
      surveyedAt: "2026-12-21T00:00:00.000Z",
    };
    saveProfile(profile, { root: tmp });
    expect(loadProfile("saved", { root: tmp })).toEqual(profile);
  });

  it("derives fixer test commands only from a passing baseline test command", () => {
    const base: RepoProfile = {
      targetId: "ufo",
      language: "typescript",
      packageManager: "pnpm",
      install: command({ cmd: "pnpm install --frozen-lockfile" }),
      baselineFailures: [],
      surveyedAt: "2026-12-21T00:00:00.000Z",
    };
    expect(testCommandFor(base)).toBeUndefined();
    expect(
      testCommandFor({
        ...base,
        test: command({ cmd: "pnpm run test", ok: false, exitCode: 1 }),
      }),
    ).toBeUndefined();
    expect(
      testCommandFor({
        ...base,
        test: command({ cmd: "pnpm run test:unit", ok: true }),
      }),
    ).toEqual({ pm: "pnpm", script: "test:unit" });
    expect(
      testCommandFor({
        ...base,
        packageManager: "npm",
        test: command({ cmd: "npm test", ok: true }),
      }),
    ).toEqual({ pm: "npm", script: "test" });
    expect(
      testCommandFor({
        ...base,
        packageManager: "npm",
        test: command({ cmd: 'npm run "custom test"', ok: true }),
      }),
    ).toEqual({ pm: "npm", script: "custom test" });
    expect(
      testCommandFor({
        ...base,
        test: command({ cmd: "npm run \"\"", ok: true }),
      }),
    ).toEqual({ pm: "pnpm", script: "test" });
  });

  it("accepts alternate runner option names and env overrides", async () => {
    const ws = makeWs({
      "package.json": JSON.stringify({ scripts: { test: "true" } }),
      "pnpm-lock.yaml": "",
    });
    const runSpy = vi.fn(async () => runResult());
    const scriptSpy = vi.fn(async () => runResult());
    const env: StringEnv = { PATH: "/bin" };
    const profile = await survey(target, ws, {
      root: tmp!,
      env,
      execRun: runSpy as unknown as CommandRunner,
      runPackageScript: scriptSpy as unknown as ScriptRunner,
      logger: undefined,
    });
    expect(profile.test?.ok).toBe(true);
    expect(runSpy).toHaveBeenCalled();
    expect(scriptSpy).toHaveBeenCalled();
  });
});
