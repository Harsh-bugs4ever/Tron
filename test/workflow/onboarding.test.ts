import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  agentsMdCachePath,
  type CartographerResult,
} from "../../src/agents/cartographer.js";
import { defaultPolicy } from "../../src/agents/guardrails.js";
import { loadProfile } from "../../src/agents/surveyor.js";
import { Store } from "../../src/state/store.js";
import type { Policy, RepoProfile, Target } from "../../src/types.js";
import {
  buildOnboardingWorkflow,
  onboardingCheckpointKey,
  runOnboarding,
  type OnboardingContext,
  type OnboardingGitHub,
} from "../../src/workflow/onboarding.js";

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

function makeProfile(): RepoProfile {
  return {
    targetId: "ufo",
    language: "typescript",
    packageManager: "pnpm",
    install: { cmd: "pnpm install --frozen-lockfile", ok: true, exitCode: 0, ms: 5 },
    build: { cmd: "pnpm run build", ok: true, exitCode: 0, ms: 5 },
    test: { cmd: "pnpm run test", ok: true, exitCode: 0, ms: 5 },
    baselineFailures: [],
    surveyedAt: "2026-12-21T00:00:00.000Z",
  };
}

function makeCartographerResult(): CartographerResult {
  return {
    agentsMd: "# AGENTS.md\n\n## Overview\nRepo.\n",
    truncated: false,
    usedTemplate: false,
    reused: false,
    pr: { number: 4, state: "open", url: "https://github.com/Harsh-bugs4ever/ufo/pull/4" },
    prNumber: 4,
    prUrl: "https://github.com/Harsh-bugs4ever/ufo/pull/4",
  };
}

interface OnboardingHarness {
  root: string;
  ws: string;
  store: Store;
  log: ReturnType<typeof vi.fn>;
  survey: ReturnType<typeof vi.fn>;
  needsOnboarding: ReturnType<typeof vi.fn>;
  writeAgentsMd: ReturnType<typeof vi.fn>;
  github: OnboardingGitHub;
  makeContext: (overrides?: Partial<OnboardingContext>) => OnboardingContext;
}

function setup(): OnboardingHarness {
  tmp = mkdtempSync(join(tmpdir(), "tron-onboarding-"));
  const root = tmp;
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const log = vi.fn();
  const store = new Store({ root: join(root, "tron"), log: vi.fn() });
  const survey = vi.fn(async () => makeProfile());
  const needsOnboarding = vi.fn(async () => true);
  const writeAgentsMd = vi.fn(async () => makeCartographerResult());
  const github = {
    pushBranch: vi.fn(async () => undefined),
    createPr: vi.fn(async () => ({
      number: 4,
      state: "open",
      url: "https://github.com/Harsh-bugs4ever/ufo/pull/4",
    })),
    findByMarker: vi.fn(async () => null),
    getPr: vi.fn(async () => ({ merged: false })),
  } as unknown as OnboardingGitHub;
  const makeContext = (overrides: Partial<OnboardingContext> = {}): OnboardingContext => ({
    target,
    ws,
    store,
    github,
    root,
    log,
    survey,
    needsOnboarding,
    writeAgentsMd,
    model: "deepseek:deepseek-flash",
    surveyOptions: { timeoutMs: 123 },
    ...overrides,
  });
  return {
    root,
    ws,
    store,
    log,
    survey,
    needsOnboarding,
    writeAgentsMd,
    github,
    makeContext,
  };
}

describe("onboarding workflow", () => {
  it("runs Surveyor -> Cartographer -> Guardrails and clears the checkpoint", async () => {
    const h = setup();
    const output = await runOnboarding(target, h.makeContext());

    expect(output.status).toBe("succeeded");
    expect(h.survey).toHaveBeenCalledTimes(1);
    const surveyOptions = h.survey.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(surveyOptions).toMatchObject({ root: h.root, timeoutMs: 123, log: h.log });
    expect(h.needsOnboarding).toHaveBeenCalledTimes(1);
    expect(h.writeAgentsMd).toHaveBeenCalledTimes(1);

    const profile = loadProfile("ufo", { root: h.root });
    expect(profile).toEqual(makeProfile());
    const writeCall = h.writeAgentsMd.mock.calls[0] as [
      Target,
      string,
      RepoProfile,
      Record<string, unknown>,
    ];
    expect(writeCall[0]).toEqual(target);
    expect(writeCall[1]).toBe(h.ws);
    expect(writeCall[2]).toEqual(makeProfile());
    expect(writeCall[3]).toMatchObject({
      model: "deepseek:deepseek-flash",
      root: h.root,
      github: h.github,
    });
    const policy = JSON.parse(readFileSync(join(h.ws, "tron.policy.json"), "utf8")) as Policy;
    expect(policy).toEqual(defaultPolicy([]));
    expect(h.log).toHaveBeenCalledWith(
      "Guardrails",
      null,
      "onboard.policy",
      expect.objectContaining({ targetId: "ufo" }),
    );
    expect(h.store.loadCheckpoint(onboardingCheckpointKey(target))).toBeNull();
  });

  it("resumes from the checkpoint after a failure without rerunning completed steps", async () => {
    const h = setup();
    const failingPolicy = (): Policy => {
      throw new Error("policy step interrupted");
    };
    let firstError: unknown;
    try {
      await runOnboarding(target, h.makeContext({ policyFactory: failingPolicy }));
    } catch (error) {
      firstError = error;
    }
    expect(firstError).toBeInstanceOf(Error);
    expect((firstError as Error).message).toContain("policy step interrupted");
    expect(h.log).toHaveBeenCalledWith(
      "NightShift",
      null,
      "error",
      expect.objectContaining({
        targetId: "ufo",
        step: "guardrails",
        stepId: "guardrails",
        message: expect.stringContaining("policy step interrupted"),
      }),
    );
    expect(h.survey).toHaveBeenCalledTimes(1);
    expect(h.writeAgentsMd).toHaveBeenCalledTimes(1);
    const saved = h.store.loadCheckpoint<{
      workflowRunId: string;
      checkpoint: { completedNodeIds: string[] };
    }>(onboardingCheckpointKey(target));
    expect(saved).not.toBeNull();
    expect(saved?.checkpoint.completedNodeIds).toContain("survey");
    expect(saved?.checkpoint.completedNodeIds).toContain("cartograph");

    const policyFactory = vi.fn((noGo: string[]) => defaultPolicy(noGo));
    const second = await runOnboarding(
      target,
      h.makeContext({ policyFactory, log: undefined, logger: { log: h.log } }),
    );

    expect(second.status).toBe("succeeded");
    expect(h.survey).toHaveBeenCalledTimes(1);
    expect(h.writeAgentsMd).toHaveBeenCalledTimes(1);
    expect(policyFactory).toHaveBeenCalledTimes(1);
    expect(existsSync(join(h.ws, "tron.policy.json"))).toBe(true);
    expect(h.store.loadCheckpoint(onboardingCheckpointKey(target))).toBeNull();
  });

  it("keeps every step idempotent when rerun without a checkpoint", async () => {
    const h = setup();
    await runOnboarding(target, h.makeContext());
    expect(h.survey).toHaveBeenCalledTimes(1);
    expect(h.writeAgentsMd).toHaveBeenCalledTimes(1);

    h.needsOnboarding.mockResolvedValueOnce(false);
    const second = await runOnboarding(
      target,
      h.makeContext({ log: undefined, logger: { log: h.log } }),
    );

    expect(second.status).toBe("succeeded");
    expect(h.survey).toHaveBeenCalledTimes(1);
    expect(h.writeAgentsMd).toHaveBeenCalledTimes(1);
    expect(h.needsOnboarding).toHaveBeenCalledTimes(2);
    expect(h.log).toHaveBeenCalledWith(
      "Surveyor",
      null,
      "onboard.survey.reused",
      expect.objectContaining({ targetId: "ufo" }),
    );
    expect(h.log).toHaveBeenCalledWith(
      "Cartographer",
      null,
      "onboard.skipped",
      expect.objectContaining({ targetId: "ufo", reason: "already onboarded" }),
    );
    expect(existsSync(join(h.ws, "tron.policy.json"))).toBe(true);
  });

  it("skips Cartographer when the repo is already onboarded", async () => {
    const h = setup();
    h.needsOnboarding.mockResolvedValueOnce(false);
    const output = await runOnboarding(target, h.makeContext());
    expect(output.status).toBe("succeeded");
    expect(h.survey).toHaveBeenCalledTimes(1);
    expect(h.writeAgentsMd).not.toHaveBeenCalled();
    expect(h.log).toHaveBeenCalledWith(
      "Cartographer",
      null,
      "onboard.skipped",
      expect.objectContaining({ reason: "already onboarded" }),
    );
  });

  it("merges extra NO-GO paths from cached or workspace AGENTS.md into the policy", async () => {
    const h = setup();
    const cacheFile = agentsMdCachePath("ufo", { root: h.root });
    mkdirSync(join(cacheFile, ".."), { recursive: true });
    writeFileSync(
      cacheFile,
      "# AGENTS.md\n\n## NO-GO zones\n- `src/generated/**`\n",
      "utf8",
    );
    const factory = vi.fn((noGo: string[]) => defaultPolicy(noGo));
    await runOnboarding(target, h.makeContext({ policyFactory: factory }));
    expect(factory).toHaveBeenCalledWith(expect.arrayContaining(["src/generated/**"]));
    const policy = JSON.parse(readFileSync(join(h.ws, "tron.policy.json"), "utf8")) as Policy;
    expect(policy.noGoPaths).toContain("src/generated/**");
    expect(h.log).toHaveBeenCalledWith(
      "Guardrails",
      null,
      "onboard.policy",
      expect.objectContaining({ extraNoGoPaths: 1 }),
    );

    const h2 = setup();
    writeFileSync(
      join(h2.ws, "AGENTS.md"),
      "# AGENTS.md\n\n## NO-GO zones\n- `docs/legacy`\n",
      "utf8",
    );
    const factory2 = vi.fn((noGo: string[]) => defaultPolicy(noGo));
    await runOnboarding(target, h2.makeContext({ policyFactory: factory2 }));
    expect(factory2).toHaveBeenCalledWith(expect.arrayContaining(["docs/legacy"]));
  });

  it("fails the Cartographer tool when the surveyed profile is missing", async () => {
    const h = setup();
    const ctx = h.makeContext();
    const { tools } = buildOnboardingWorkflow(ctx);
    const cartograph = tools.find((candidate) => candidate.name === "cartograph");
    expect(cartograph).toBeDefined();
    await expect(
      cartograph!.execute({ targetId: "ufo" }, {} as never),
    ).rejects.toThrow(/profile missing/);
  });
});
