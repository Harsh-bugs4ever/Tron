import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { minimalEnv, run, runPackageScript } from "../src/tools/exec.js";

let dir: string | undefined;
const originalTirionHome = process.env.TIRION_HOME;
const originalGithub = process.env.GITHUB_TOKEN;

afterEach(() => {
  if (dir !== undefined) {
    rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  }
  if (originalTirionHome === undefined) {
    delete process.env.TIRION_HOME;
  } else {
    process.env.TIRION_HOME = originalTirionHome;
  }
  if (originalGithub === undefined) {
    delete process.env.GITHUB_TOKEN;
  } else {
    process.env.GITHUB_TOKEN = originalGithub;
  }
});

describe("minimalEnv", () => {
  it("copies only allowlisted variables plus extras", () => {
    process.env.TIRION_HOME = "/tmp/tirion-home";
    process.env.GITHUB_TOKEN = "should-not-leak";
    const env = minimalEnv({ DEEPSEEK_API_KEY: "ds-key", SKIPPED: undefined });

    expect(env.TIRION_HOME).toBe("/tmp/tirion-home");
    expect(env.DEEPSEEK_API_KEY).toBe("ds-key");
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.SKIPPED).toBeUndefined();
    expect(env.PATH ?? env.Path).toBeDefined();
  });
});

describe("run", () => {
  it("captures stdout, stderr and exit code with stdin", async () => {
    dir = mkdtempSync(join(tmpdir(), "tron-exec-"));
    const script =
      "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{process.stdout.write('out:'+d);process.stderr.write('err');});";
    const result = await run(process.execPath, ["-e", script], {
      cwd: dir,
      env: minimalEnv(),
      timeoutMs: 10000,
      stdin: "hello",
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("out:hello");
    expect(result.stderr).toBe("err");
    expect(result.timedOut).toBe(false);
    expect(result.ms).toBeGreaterThanOrEqual(0);
  });

  it("returns a non-zero exit code", async () => {
    dir = mkdtempSync(join(tmpdir(), "tron-exec-"));
    const result = await run(process.execPath, ["-e", "process.exit(3)"], {
      cwd: dir,
      timeoutMs: 10000,
    });
    expect(result.exitCode).toBe(3);
    expect(result.timedOut).toBe(false);
  });

  it("kills the process tree on timeout", async () => {
    dir = mkdtempSync(join(tmpdir(), "tron-exec-"));
    const result = await run(process.execPath, ["-e", "setTimeout(()=>{}, 30000)"], {
      cwd: dir,
      env: minimalEnv(),
      timeoutMs: 400,
    });
    expect(result.timedOut).toBe(true);
  });

  it("rejects when the command cannot be spawned", async () => {
    dir = mkdtempSync(join(tmpdir(), "tron-exec-"));
    await expect(
      run("definitely-not-a-real-command-xyz", [], {
        cwd: dir,
        env: minimalEnv(),
        timeoutMs: 1000,
      }),
    ).rejects.toThrow();
  });
});

describe("runPackageScript", () => {
  it("rejects unsupported package managers", () => {
    expect(() => runPackageScript("bash", "test", { cwd: "." })).toThrow(/Unsupported package manager/);
    expect(() => runPackageScript("sh", "test", { cwd: "." })).toThrow(/Unsupported package manager/);
  });

  it("rejects unsafe or malformed script names before spawning", () => {
    for (const script of ["", "test; rm -rf /", "test && echo x", "test name", "test$(id)", "test|cat"]) {
      expect(() => runPackageScript("npm", script, { cwd: "." })).toThrow(/Invalid package script/);
    }
  });

  it("runs a valid package script with env and timeout options", async () => {
    dir = mkdtempSync(join(tmpdir(), "tron-exec-"));
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ scripts: { test: "node -e \"process.exit(0)\"" } }),
      "utf8",
    );
    const result = await runPackageScript("npm", "test", {
      cwd: dir,
      env: minimalEnv(),
      timeoutMs: 20_000,
    });
    expect(result.exitCode).toBe(0);
  });
});
