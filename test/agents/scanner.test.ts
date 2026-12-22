import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultPolicy } from "../../src/agents/guardrails.js";
import { jobIdForFinding, scan } from "../../src/agents/scanner.js";
import { createLogger } from "../../src/log/index.js";
import { Store } from "../../src/state/store.js";
import { minimalEnv, run } from "../../src/tools/exec.js";
import type { Finding, Target } from "../../src/types.js";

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

async function git(cwd: string, args: readonly string[]): Promise<void> {
  const result = await run("git", args, { cwd, env: minimalEnv(), timeoutMs: 30_000 });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}${result.stdout}`);
  }
}

async function initRepo(ws: string, files: Record<string, string>): Promise<void> {
  mkdirSync(ws, { recursive: true });
  await git(ws, ["init"]);
  for (const [path, content] of Object.entries(files)) {
    const full = join(ws, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  await git(ws, ["add", "."]);
  await git(ws, [
    "-c",
    "user.name=Tron Test",
    "-c",
    "user.email=tron@example.com",
    "commit",
    "-m",
    "fixture",
  ]);
}

function todoFixture(): Record<string, string> {
  return {
    "src/app.ts": [
      "// TODO: fix auth bypass",
      "// FIXME: sql injection risk",
      "// TODO: tidy comments",
      "// todo: xss escaping",
      "const ok = true;",
    ].join("\n"),
    "src/auth/login.ts": "// TODO: auth issue in no-go path\n",
    "node_modules/pkg/index.js": "// FIXME security issue in dependency\n",
  };
}

function expectedId(targetId: string, rule: string, path: string, hashOrLine: string | number | undefined): string {
  return createHash("sha1")
    .update(`${targetId}|${rule}|${path}|${String(hashOrLine)}`)
    .digest("hex")
    .slice(0, 12);
}

describe("scanner", () => {
  it("scans sonar and TODO findings, skips NO-GO/node_modules and logs counts", async () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-scan-"));
    const ws = join(tmp, "ws");
    await initRepo(ws, todoFixture());
    const store = new Store({ root: join(tmp, "tron"), log: vi.fn() });
    const log = vi.fn();
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          total: 1,
          paging: { pageIndex: 1, pageSize: 500, total: 1 },
          issues: [
            {
              key: "AY1",
              rule: "typescript:S5332",
              component: "Harsh-bugs4ever_ufo:src/app.ts",
              line: 5,
              hash: "abc123",
              message: "Use HTTPS",
              impacts: [{ softwareQuality: "SECURITY", severity: "HIGH" }],
              tags: ["security"],
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const sonar = {
      token: "sonar-test",
      sleep: vi.fn(async () => undefined),
      fetch: fetchMock as unknown as typeof fetch,
    };

    const jobs = await scan(target, ws, { sonar, store, log });
    expect(jobs).toHaveLength(4);
    expect(jobs.map((job) => job.finding.source)).toEqual(["sonar", "todo", "todo", "todo"]);
    expect(jobs.every((job) => job.state === "NEW" && job.attempts === 0)).toBe(true);
    expect(jobs[0]?.id).toBe(expectedId("ufo", "typescript:S5332", "src/app.ts", "abc123"));

    const todoJobs = jobs.filter((job) => job.finding.source === "todo");
    expect(todoJobs.map((job) => job.finding.line)).toEqual([1, 2, 4]);
    expect(todoJobs[0]?.finding).toMatchObject({
      rule: "todo:security",
      path: "src/app.ts",
      line: 1,
      message: "// TODO: fix auth bypass",
      severity: "MEDIUM",
      tags: [],
    });
    expect(todoJobs[0]?.id).toBe(expectedId("ufo", "todo:security", "src/app.ts", 1));
    expect(jobIdForFinding("ufo", jobs[0]!.finding)).toBe(jobs[0]?.id);
    expect(store.load().jobs).toHaveLength(4);

    const firstUrl = new URL(String((fetchMock.mock.calls[0] as unknown as [string])[0]));
    expect(firstUrl.searchParams.get("componentKeys")).toBe("Harsh-bugs4ever_ufo");
    const done = log.mock.calls.find((call) => call[2] === "scan.done");
    expect(done?.[0]).toBe("Scanner");
    expect(done?.[1]).toBeNull();
    expect(done?.[3]).toEqual({
      sonar: 1,
      todo: 3,
      new: 4,
      existing: 0,
    });
    expect(log.mock.calls.some((call) => call[2] === "scan.started")).toBe(true);
  });

  it("rerun creates no duplicates and leaves existing jobs untouched", async () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-scan-"));
    const ws = join(tmp, "ws");
    await initRepo(ws, { "src/app.ts": "// TODO: fix auth flow\n" });
    const store = new Store({ root: join(tmp, "tron"), log: vi.fn() });
    const log = vi.fn();
    const finding: Finding = {
      source: "sonar",
      rule: "typescript:S1",
      path: "src/app.ts",
      line: 10,
      hash: "hash-1",
      message: "Sonar issue",
      severity: "LOW",
      tags: [],
    };
    const sonarClient = { listSecurityIssues: vi.fn(async () => [finding]) };
    const policy = defaultPolicy([]);

    const first = await scan(target, ws, { sonar: sonarClient, store, log, policy });
    expect(first).toHaveLength(2);
    store.transition(first[0]!.id, "TRIAGED");
    const second = await scan(target, ws, { sonar: sonarClient, store, log, policy });
    expect(second).toHaveLength(2);
    expect(store.load().jobs).toHaveLength(2);
    expect(store.load().jobs.find((job) => job.id === first[0]!.id)?.state).toBe("TRIAGED");
    const done = log.mock.calls.filter((call) => call[2] === "scan.done");
    expect(done[0]?.[3]).toMatchObject({ sonar: 1, todo: 1, new: 2, existing: 0 });
    expect(done[1]?.[3]).toMatchObject({ sonar: 1, todo: 1, new: 0, existing: 2 });
    expect(sonarClient.listSecurityIssues).toHaveBeenCalledTimes(2);
    expect(sonarClient.listSecurityIssues).toHaveBeenCalledWith("Harsh-bugs4ever_ufo");
  });

  it("handles no TODO matches with a logger object", async () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-scan-"));
    const ws = join(tmp, "ws");
    await initRepo(ws, { "README.md": "# nothing to fix here\n" });
    const store = new Store({ root: join(tmp, "tron"), log: vi.fn() });
    const logger = createLogger({ dir: join(tmp, "runs") });
    const sonarClient = { listSecurityIssues: vi.fn(async () => []) };
    const jobs = await scan(target, ws, { sonar: sonarClient, store, log: logger });
    expect(jobs).toEqual([]);
    expect(store.load().jobs).toEqual([]);
    const logText = readFileSync(join(tmp, "runs", "tron-night.log"), "utf8");
    expect(logText).toContain("scan.done");
    expect(logText).toContain('"sonar":0');
  });

  it("throws when git grep fails outside a repository", async () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-scan-"));
    const ws = join(tmp, "not-a-repo");
    mkdirSync(ws, { recursive: true });
    const store = new Store({ root: join(tmp, "tron"), log: vi.fn() });
    const sonarClient = { listSecurityIssues: vi.fn(async () => []) };
    await expect(scan(target, ws, { sonar: sonarClient, store })).rejects.toThrow(/git grep failed/);
  });
});
