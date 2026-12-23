import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TronConfig } from "../src/config.js";
import type { Target } from "../src/types.js";

const mocks = vi.hoisted(() => ({
  writeReport: vi.fn(),
  postReport: vi.fn(),
  fetchReadyPrStates: vi.fn(),
  createGitHubClient: vi.fn(),
  loadConfig: vi.fn(),
  createStore: vi.fn(),
  readNightLogLines: vi.fn(),
  log: vi.fn(),
}));

vi.mock("../src/agents/reporter.js", () => ({
  fetchReadyPrStates: mocks.fetchReadyPrStates,
  postReport: mocks.postReport,
  writeReport: mocks.writeReport,
}));

vi.mock("../src/config.js", () => ({
  loadConfig: mocks.loadConfig,
  loadTargets: vi.fn(),
}));

vi.mock("../src/log/index.js", () => ({
  createLogger: () => ({ log: mocks.log }),
}));

vi.mock("../src/state/store.js", () => ({
  createStore: mocks.createStore,
}));

vi.mock("../src/tools/github.js", () => ({
  createGitHubClient: mocks.createGitHubClient,
}));

vi.mock("../src/workflow/night-shift.js", () => ({
  readNightLogLines: mocks.readNightLogLines,
  runNightShift: vi.fn(),
}));

import { main } from "../src/cli.js";

const target: Target = {
  id: "ufo",
  repo: "Harsh-bugs4ever/ufo",
  defaultBranch: "main",
  sonarProjectKey: "Harsh-bugs4ever_ufo",
  autoMerge: true,
};

const config: TronConfig = {
  sonarToken: "sonar-token",
  githubToken: "github-token",
  deepseekKey: "deepseek-key",
  model: "deepseek:deepseek-flash",
  reportRepo: "Harsh-bugs4ever/Tron",
  targets: [target],
};

const state = { run: null, jobs: [] };

let github: { getPr: ReturnType<typeof vi.fn> };
let consoleLog: ReturnType<typeof vi.spyOn>;
const previousDeepseekKey = process.env.DEEPSEEK_API_KEY;

beforeEach(() => {
  mocks.writeReport.mockReset();
  mocks.postReport.mockReset();
  mocks.fetchReadyPrStates.mockReset();
  mocks.createGitHubClient.mockReset();
  mocks.loadConfig.mockReset();
  mocks.createStore.mockReset();
  mocks.readNightLogLines.mockReset();
  mocks.log.mockReset();

  github = { getPr: vi.fn() };
  mocks.loadConfig.mockReturnValue(config);
  mocks.createStore.mockReturnValue({ load: () => state });
  mocks.readNightLogLines.mockReturnValue([]);
  mocks.createGitHubClient.mockReturnValue(github);
  mocks.fetchReadyPrStates.mockResolvedValue({ 5: { state: "closed", merged: false } });
  mocks.writeReport.mockResolvedValue({
    date: "2026-12-21",
    path: "/tmp/reports/morning-2026-12-21.md",
    content: "# report",
    counts: { found: 0, fixed: 0, issuesRaised: 0, needsYou: 0, failed: 0 },
  });
  mocks.postReport.mockResolvedValue({
    number: 1,
    url: "https://example.test/1",
    created: false,
    updated: true,
  });
  consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  consoleLog.mockRestore();
  if (previousDeepseekKey === undefined) {
    delete process.env.DEEPSEEK_API_KEY;
  } else {
    process.env.DEEPSEEK_API_KEY = previousDeepseekKey;
  }
});

describe("cli report command", () => {
  it("fetches READY PR states and passes them to writeReport", async () => {
    const code = await main(["report"]);

    expect(code).toBe(0);
    expect(mocks.fetchReadyPrStates).toHaveBeenCalledWith(state, github, {
      targets: config.targets,
    });
    expect(mocks.writeReport).toHaveBeenCalledWith(
      state,
      [],
      expect.objectContaining({
        dir: process.cwd(),
        targets: config.targets,
        log: mocks.log,
        model: config.model,
        prStates: { 5: { state: "closed", merged: false } },
      }),
    );
    expect(mocks.postReport).toHaveBeenCalledWith(
      { date: "2026-12-21", content: "# report" },
      expect.objectContaining({
        github,
        reportRepo: config.reportRepo,
        log: mocks.log,
      }),
    );
  });

  it("logs an error and continues without prStates when PR lookup throws", async () => {
    mocks.fetchReadyPrStates.mockRejectedValue(new Error("lookup failed"));

    const code = await main(["report"]);

    expect(code).toBe(0);
    expect(mocks.log).toHaveBeenCalledWith(
      "NightShift",
      null,
      "error",
      expect.objectContaining({ phase: "report", message: "lookup failed" }),
    );
    expect(mocks.writeReport).toHaveBeenCalled();
    const writeOptions = mocks.writeReport.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(writeOptions.prStates).toBeUndefined();
    expect(mocks.postReport).toHaveBeenCalled();
  });
});
