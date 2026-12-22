import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultPolicy } from "../../src/agents/guardrails.js";
import { triage } from "../../src/agents/triage.js";
import { Store } from "../../src/state/store.js";
import type { CreateIssueInput, GitHubClient, MarkerResult } from "../../src/tools/github.js";
import type { Finding, Job, Target } from "../../src/types.js";

let tmp: string | undefined;

afterEach(() => {
  if (tmp !== undefined) {
    rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  }
});

function sourceFile(): string {
  const lines = Array.from({ length: 40 }, (_, index) => `const line${index + 1} = ${index + 1};`);
  lines[19] = "const vulnerable = true;";
  return `${lines.join("\n")}\n`;
}

interface Harness {
  ws: string;
  store: Store;
  job: Job;
  log: ReturnType<typeof vi.fn>;
  github: Pick<GitHubClient, "createIssue"> & {
    createIssue: ReturnType<typeof vi.fn>;
  };
}

function makeHarness(findingOverrides: Partial<Finding> = {}, targetId = "ufo"): Harness {
  tmp = mkdtempSync(join(tmpdir(), "tron-triage-"));
  const ws = join(tmp, "ws");
  mkdirSync(join(ws, "src"), { recursive: true });
  writeFileSync(join(ws, "src", "app.ts"), sourceFile(), "utf8");
  const log = vi.fn();
  const store = new Store({ root: join(tmp, "tron"), log });
  const finding: Finding = {
    source: "sonar",
    rule: "typescript:S5332",
    path: "src/app.ts",
    line: 20,
    hash: "h1",
    message: "Use HTTPS instead of HTTP",
    severity: "MEDIUM",
    tags: [],
    ...findingOverrides,
  };
  const job: Job = {
    id: "a1b2c3d4e5f6",
    targetId,
    finding,
    state: "NEW",
    attempts: 0,
    history: [],
  };
  store.upsertJobs([job]);
  const createIssue = vi.fn(async (): Promise<MarkerResult> => ({
    number: 42,
    state: "open",
    url: "https://example.test/issues/42",
  }));
  const github = { createIssue };
  return { ws, store, job, log, github };
}

describe("triage", () => {
  it("applies NEEDS_HUMAN policy without calling the model or github", async () => {
    const h = makeHarness({ path: "src/auth/login.ts", severity: "MEDIUM", tags: [] });
    const model = scriptedModel({ turns: ["unused"] });
    const result = await triage(h.job, {
      policy: defaultPolicy([]),
      ws: h.ws,
      store: h.store,
      github: h.github,
      model,
      log: h.log,
    });
    expect(result.state).toBe("NEEDS_HUMAN");
    expect(result.decision).toMatchObject({ action: "NEEDS_HUMAN", by: "policy" });
    expect(result.decision?.reason).toContain("NO-GO");
    expect(model.calls).toBe(0);
    expect(h.github.createIssue).not.toHaveBeenCalled();
    expect(h.store.load().jobs[0]?.state).toBe("NEEDS_HUMAN");
    const decided = h.log.mock.calls.find((call) => call[2] === "triage.decided");
    expect(decided?.[1]).toBe(h.job.id);
    expect(decided?.[3]).toMatchObject({ action: "NEEDS_HUMAN", by: "policy" });
  });

  it("creates a github issue for policy RAISE_ISSUE findings", async () => {
    const h = makeHarness({ severity: "HIGH" });
    const model = scriptedModel({ turns: ["unused"] });
    const result = await triage(h.job, {
      policy: defaultPolicy([]),
      ws: h.ws,
      store: h.store,
      github: h.github,
      model,
      log: h.log,
      repo: "Harsh-bugs4ever/ufo",
    });
    expect(model.calls).toBe(0);
    expect(result.state).toBe("ISSUE_RAISED");
    expect(result.issueNumber).toBe(42);
    expect(result.decision).toMatchObject({ action: "RAISE_ISSUE", by: "policy" });
    expect(h.github.createIssue).toHaveBeenCalledTimes(1);
    const [repo, input] = h.github.createIssue.mock.calls[0] as [string, CreateIssueInput];
    expect(repo).toBe("Harsh-bugs4ever/ufo");
    expect(input.title).toBe("[Tron] typescript:S5332 in src/app.ts");
    expect(input.labels).toEqual(["tron", "security"]);
    expect(input.body).toContain("typescript:S5332");
    expect(input.body).toContain("src/app.ts:20");
    expect(input.body).toContain("HIGH");
    expect(input.body).toContain("Use HTTPS instead of HTTP");
    expect(input.body).toContain("Why it matters");
    expect(input.body).toContain("Suggested fix");
    expect(input.body).toContain(`tron-job:${h.job.id}`);
    expect(h.log.mock.calls.some((call) => call[2] === "issue.created")).toBe(true);
    expect(h.log.mock.calls.some((call) => call[2] === "job.state")).toBe(true);
  });

  it("lets the model confirm AUTO_FIX and sends +-15 lines of code", async () => {
    const h = makeHarness({ severity: "MEDIUM" });
    const model = scriptedModel({
      turns: [JSON.stringify({ fixable: true, reason: "safe small fix" })],
    });
    const result = await triage(h.job, {
      policy: defaultPolicy([]),
      ws: h.ws,
      store: h.store,
      github: h.github,
      model,
      log: h.log,
    });
    expect(model.calls).toBe(1);
    expect(result.state).toBe("TRIAGED");
    expect(result.decision).toEqual({
      action: "AUTO_FIX",
      reason: "safe small fix",
      by: "model",
    });
    expect(h.github.createIssue).not.toHaveBeenCalled();
    const requestText = JSON.stringify(model.requests[0]);
    expect(requestText).toContain("typescript:S5332");
    expect(requestText).toContain("src/app.ts:20");
    expect(requestText).toContain("const vulnerable = true;");
    expect(requestText).toContain("const line5 = 5;");
    expect(requestText).toContain("const line35 = 35;");
    expect(requestText).not.toContain("const line4 = 4;");
    expect(requestText).not.toContain("const line36 = 36;");
  });

  it("raises an issue when the model says not fixable, using an explicit target repo", async () => {
    const h = makeHarness({ severity: "LOW" });
    const target: Target = {
      id: "ufo",
      repo: "custom/ufo",
      defaultBranch: "main",
      sonarProjectKey: "custom_ufo",
      autoMerge: true,
    };
    const model = scriptedModel({
      turns: [JSON.stringify({ fixable: false, reason: "needs architecture change" })],
    });
    const result = await triage(h.job, {
      policy: defaultPolicy([]),
      ws: h.ws,
      store: h.store,
      github: h.github,
      model,
      log: h.log,
      target,
    });
    expect(result.state).toBe("ISSUE_RAISED");
    expect(result.issueNumber).toBe(42);
    expect(result.decision).toEqual({
      action: "RAISE_ISSUE",
      reason: "needs architecture change",
      by: "model",
    });
    expect(h.github.createIssue.mock.calls[0]?.[0]).toBe("custom/ufo");
  });

  it("retries once on an invalid model reply and accepts a valid second reply", async () => {
    const h = makeHarness({ path: "src/missing.ts", severity: "MEDIUM" });
    const provider = scriptedModel({
      turns: ["not json", JSON.stringify({ fixable: true, reason: "fixed on retry" })],
    });
    const result = await triage(h.job, {
      policy: defaultPolicy([]),
      ws: h.ws,
      store: h.store,
      github: h.github,
      model: { provider },
      log: h.log,
    });
    expect(provider.calls).toBe(2);
    expect(result.state).toBe("TRIAGED");
    expect(result.decision).toMatchObject({ action: "AUTO_FIX", reason: "fixed on retry" });
    expect(JSON.stringify(provider.requests[0])).toContain("(source file unavailable)");
  });

  it("raises with model reply invalid after two invalid replies and uses repo option", async () => {
    const h = makeHarness({ severity: "MEDIUM" });
    const model = scriptedModel({
      turns: [
        JSON.stringify({ fixable: "yes", reason: "wrong type" }),
        "still not json",
      ],
    });
    const result = await triage(h.job, {
      policy: defaultPolicy([]),
      ws: h.ws,
      store: h.store,
      github: h.github,
      model,
      log: h.log,
      repo: "owner/repo",
    });
    expect(model.calls).toBe(2);
    expect(result.state).toBe("ISSUE_RAISED");
    expect(result.decision).toEqual({
      action: "RAISE_ISSUE",
      reason: "model reply invalid",
      by: "model",
    });
    expect(h.github.createIssue.mock.calls[0]?.[0]).toBe("owner/repo");
    const body = (h.github.createIssue.mock.calls[0]?.[1] as CreateIssueInput).body;
    expect(body).toContain("model reply invalid");
  });

  it("parses fenced JSON and handles missing line/message with an explicit repo", async () => {
    const h = makeHarness({
      severity: "MEDIUM",
      line: undefined,
      message: "",
      rule: "typescript:S9999",
    });
    const model = scriptedModel({
      turns: ["```json\n{\"fixable\": false, \"reason\": \"\"}\n```"],
    });
    const result = await triage(h.job, {
      policy: defaultPolicy([]),
      ws: h.ws,
      store: h.store,
      github: h.github,
      model,
      log: h.log,
      repo: "owner/fenced",
    });
    expect(result.state).toBe("ISSUE_RAISED");
    expect(h.github.createIssue.mock.calls[0]?.[0]).toBe("owner/fenced");
    const input = h.github.createIssue.mock.calls[0]?.[1] as CreateIssueInput;
    expect(input.body).toContain("src/app.ts");
    expect(input.body).not.toContain("src/app.ts:undefined");
    expect(input.body).toContain("(no message)");
    expect(input.body).toContain("no reason given");
  });

  it("throws a clear error when no target or repo is given for an issue", async () => {
    const h = makeHarness({ severity: "HIGH" });
    const model = scriptedModel({ turns: ["unused"] });
    await expect(
      triage(h.job, {
        policy: defaultPolicy([]),
        ws: h.ws,
        store: h.store,
        github: h.github,
        model,
        log: h.log,
      }),
    ).rejects.toThrow(/target or options\.repo/);
    expect(h.github.createIssue).not.toHaveBeenCalled();
    expect(h.store.load().jobs[0]?.state).toBe("NEW");
  });

  it("defers the 11th issue and supports an injectable counter reset per cycle", async () => {
    const h = makeHarness({ severity: "HIGH" });
    const jobs: Job[] = Array.from({ length: 11 }, (_, index) => ({
      id: `job-${String(index).padStart(12, "0")}`,
      targetId: "ufo",
      finding: {
        source: "sonar",
        rule: "typescript:S5332",
        path: `src/file${index}.ts`,
        line: 1,
        message: "Use HTTPS",
        severity: "HIGH",
        tags: [],
      },
      state: "NEW",
      attempts: 0,
      history: [],
    }));
    h.store.upsertJobs(jobs);
    let nextIssue = 0;
    h.github.createIssue.mockImplementation(async () => ({
      number: ++nextIssue,
      state: "open",
      url: `https://example.test/issues/${nextIssue}`,
    }));
    const policy = defaultPolicy([]);
    const model = scriptedModel({ turns: ["unused"] });
    const issueCounter: Record<string, number> = {};
    for (let index = 0; index < 10; index += 1) {
      const result = await triage(jobs[index]!, {
        policy,
        ws: h.ws,
        store: h.store,
        github: h.github,
        model,
        log: h.log,
        repo: "owner/repo",
        issueCounter,
      });
      expect(result.state).toBe("ISSUE_RAISED");
      expect(result.issueNumber).toBe(index + 1);
    }
    expect(issueCounter.ufo).toBe(10);
    expect(h.github.createIssue).toHaveBeenCalledTimes(10);

    const eleventh = jobs[10]!;
    const deferred = await triage(eleventh, {
      policy,
      ws: h.ws,
      store: h.store,
      github: h.github,
      model,
      log: h.log,
      repo: "owner/repo",
      issueCounter,
    });
    expect(deferred.state).toBe("NEW");
    expect(h.store.load().jobs.find((job) => job.id === eleventh.id)?.state).toBe("NEW");
    expect(h.store.load().jobs.find((job) => job.id === eleventh.id)?.history).toEqual([]);
    expect(h.github.createIssue).toHaveBeenCalledTimes(10);
    const deferredLog = h.log.mock.calls.find(
      (call) => call[1] === eleventh.id && call[2] === "triage.deferred",
    );
    expect(deferredLog?.[3]).toMatchObject({ targetId: "ufo", issuesCreated: 10, limit: 10 });

    const freshCounter: Record<string, number> = {};
    const nextCycle = await triage(eleventh, {
      policy,
      ws: h.ws,
      store: h.store,
      github: h.github,
      model,
      log: h.log,
      repo: "owner/repo",
      issueCounter: freshCounter,
    });
    expect(nextCycle.state).toBe("ISSUE_RAISED");
    expect(nextCycle.issueNumber).toBe(11);
    expect(freshCounter.ufo).toBe(1);
  });
});
