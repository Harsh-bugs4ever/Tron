import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENTS_MD_MAX_LINES,
  ONBOARD_BRANCH,
  agentsMdCachePath,
  buildAgentsMdTemplate,
  capAgentsMdLines,
  fileTreeSummary,
  needsOnboarding,
  parseAgentsMdReply,
  readmeExcerpt,
  writeAgentsMd,
  type CartographerGitHub,
} from "../../src/agents/cartographer.js";
import { defaultPolicy } from "../../src/agents/guardrails.js";
import { minimalEnv, run } from "../../src/tools/exec.js";
import { checkoutJobBranch } from "../../src/tools/workspace.js";
import type { CreatePrInput } from "../../src/tools/github.js";
import type { ModelProvider } from "@future-agi/omega-core";
import type { Policy, RepoProfile, Target } from "../../src/types.js";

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

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const result = await run("git", args, {
    cwd,
    env: minimalEnv(),
    timeoutMs: 30_000,
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}${result.stdout}`);
  }
  return result.stdout.trim();
}

interface PrRecord {
  number: number;
  state: string;
  merged: boolean;
  url: string;
  body: string;
  head: string;
  base: string;
}

interface RepoHarness {
  ws: string;
  bare: string;
  prs: PrRecord[];
  github: CartographerGitHub & {
    findByMarker: ReturnType<typeof vi.fn>;
    getPr: ReturnType<typeof vi.fn>;
  };
  createPr: ReturnType<typeof vi.fn>;
  pushBranch: ReturnType<typeof vi.fn>;
  findByMarker: ReturnType<typeof vi.fn>;
  getPr: ReturnType<typeof vi.fn>;
}

async function setupRepo(options: { agentsOnDefault?: boolean } = {}): Promise<RepoHarness> {
  tmp = mkdtempSync(join(tmpdir(), "tron-cartographer-"));
  const ws = join(tmp, "ws");
  const bare = join(tmp, "origin.git");
  mkdirSync(ws, { recursive: true });
  await git(tmp, ["init", "--bare", bare]);
  await git(bare, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  await git(ws, ["init"]);
  await git(ws, ["checkout", "-B", "main"]);
  await git(ws, ["remote", "add", "origin", bare]);
  mkdirSync(join(ws, "src"), { recursive: true });
  mkdirSync(join(ws, "node_modules", "pkg"), { recursive: true });
  mkdirSync(join(ws, "dist"), { recursive: true });
  writeFileSync(
    join(ws, "package.json"),
    JSON.stringify({ name: "repo", scripts: { build: "tsc", test: "vitest" } }),
    "utf8",
  );
  writeFileSync(
    join(ws, "README.md"),
    Array.from({ length: 180 }, (_, index) => `readme line ${String(index + 1)}`).join("\n"),
    "utf8",
  );
  writeFileSync(join(ws, "src", "app.ts"), "export const x = 1;\n", "utf8");
  writeFileSync(join(ws, "node_modules", "pkg", "index.js"), "skip\n", "utf8");
  writeFileSync(join(ws, "dist", "bundle.js"), "skip\n", "utf8");
  if (options.agentsOnDefault === true) {
    writeFileSync(join(ws, "AGENTS.md"), "# existing\n", "utf8");
  }
  await git(ws, ["add", "."]);
  await git(ws, [
    "-c",
    "user.name=Seed",
    "-c",
    "user.email=seed@example.com",
    "commit",
    "-m",
    "init",
  ]);
  await git(ws, ["push", "-u", "origin", "main"]);

  const prs: PrRecord[] = [];
  const pushBranch = vi.fn(async (workWs: string, branch: string) => {
    await git(workWs, ["push", "origin", `${branch}:refs/heads/${branch}`]);
  });
  const findByMarker = vi.fn(async (_repo: string, _kind: string, marker: string) => {
    const pr = prs.find((candidate) => candidate.body.includes(marker));
    return pr === undefined
      ? null
      : { number: pr.number, state: pr.state, url: pr.url };
  });
  const createPr = vi.fn(async (_repo: string, input: CreatePrInput) => {
    const existing = prs.find(
      (candidate) => candidate.head === input.head && candidate.base === input.base,
    );
    if (existing !== undefined) {
      return { number: existing.number, state: existing.state, url: existing.url };
    }
    const number = prs.length + 1;
    const pr: PrRecord = {
      number,
      state: "open",
      merged: false,
      url: `https://github.com/Harsh-bugs4ever/ufo/pull/${String(number)}`,
      body: input.body,
      head: input.head,
      base: input.base,
    };
    prs.push(pr);
    return { number, state: "open", url: pr.url };
  });
  const getPr = vi.fn(async (_repo: string, number: number) => ({
    state: prs.find((candidate) => candidate.number === number)?.state ?? "closed",
    merged: prs.find((candidate) => candidate.number === number)?.merged ?? false,
    headSha: "sha",
    mergeable: true,
  }));
  const github = { pushBranch, createPr, findByMarker, getPr };
  return { ws, bare, prs, github, createPr, pushBranch, findByMarker, getPr };
}

function makeProfile(overrides: Partial<RepoProfile> = {}): RepoProfile {
  return {
    targetId: "ufo",
    language: "typescript",
    packageManager: "pnpm",
    install: { cmd: "pnpm install --frozen-lockfile", ok: true, exitCode: 0, ms: 5 },
    build: { cmd: "pnpm run build", ok: true, exitCode: 0, ms: 5 },
    lint: { cmd: "pnpm run lint", ok: false, exitCode: 1, ms: 5 },
    test: { cmd: "pnpm run test", ok: true, exitCode: 0, ms: 5 },
    baselineFailures: [],
    surveyedAt: "2026-12-21T00:00:00.000Z",
    ...overrides,
  };
}

function validAgentsMd(extraNoGo?: string): string {
  return [
    "# AGENTS.md",
    "",
    "## Overview",
    "Repo overview.",
    "",
    "## Architecture",
    "Architecture notes.",
    "",
    "## Conventions",
    "Conventions notes.",
    "",
    "## Commands",
    "- Test: `pnpm run test`",
    "",
    "## NO-GO zones",
    "- `**/auth/**`",
    ...(extraNoGo === undefined ? [] : [extraNoGo]),
    "",
    "## How Tron works here",
    "Tron opens PRs.",
  ].join("\n");
}

describe("cartographer", () => {
  it("generates AGENTS.md with the model, writes the policy and opens the onboarding PR", async () => {
    const h = await setupRepo();
    const model = scriptedModel({
      turns: [JSON.stringify({ agentsMd: validAgentsMd("- `src/generated/**`") })],
    });
    const log = vi.fn();

    const result = await writeAgentsMd(target, h.ws, makeProfile(), {
      root: tmp!,
      github: h.github,
      model,
      log,
    });

    expect(model.calls).toBe(1);
    expect(result.usedTemplate).toBe(false);
    expect(result.truncated).toBe(false);
    expect(result.reused).toBe(false);
    expect(result.prNumber).toBe(1);
    expect(result.prUrl).toContain("/pull/1");

    const prompt = JSON.stringify(model.requests[0]);
    expect(prompt).toContain("app.ts");
    expect(prompt).toContain("readme line 150");
    expect(prompt).not.toContain("readme line 151");
    expect(prompt).not.toContain("node_modules");
    expect(prompt).toContain("pnpm run test");

    const agentsFile = readFileSync(join(h.ws, "AGENTS.md"), "utf8");
    expect(agentsFile).toContain("## Overview");
    expect(readFileSync(agentsMdCachePath("ufo", { root: tmp! }), "utf8")).toBe(agentsFile);
    const policy = JSON.parse(readFileSync(join(h.ws, "tron.policy.json"), "utf8")) as Policy;
    expect(policy.noGoPaths).toContain("src/generated/**");
    expect(policy.noGoPaths).toContain("**/auth/**");

    const commitMessage = await git(h.ws, ["log", "-1", "--format=%B"]);
    expect(commitMessage).toContain("docs: make this repo agent-ready [tron-job:onboard-ufo]");
    expect(h.pushBranch).toHaveBeenCalledWith(h.ws, ONBOARD_BRANCH, target.repo);
    expect(h.createPr).toHaveBeenCalledTimes(1);
    const [repo, prInput] = h.createPr.mock.calls[0] as [string, CreatePrInput];
    expect(repo).toBe(target.repo);
    expect(prInput.title).toBe("Make this repo agent-ready");
    expect(prInput.head).toBe("tron/onboard");
    expect(prInput.base).toBe("main");
    expect(prInput.body).toContain("<!-- tron-job:onboard-ufo -->");
    expect(log).toHaveBeenCalledWith(
      "Cartographer",
      null,
      "onboard.pr",
      expect.objectContaining({ targetId: "ufo", prNumber: 1 }),
    );
    const branchFiles = await git(h.ws, ["show", "--name-only", "--format=", "HEAD"]);
    expect(branchFiles).toContain("AGENTS.md");
    expect(branchFiles).toContain("tron.policy.json");
  });

  it("commits only AGENTS.md and tron.policy.json, leaving a dirty README.md uncommitted", async () => {
    const h = await setupRepo();
    const dirtyReadme = "README modified by a build step\n";
    const model = scriptedModel({
      turns: [JSON.stringify({ agentsMd: validAgentsMd() })],
    });
    const dirtyingCheckout = async (workWs: string, branch: string, base: string) => {
      await checkoutJobBranch(workWs, branch, base);
      writeFileSync(join(workWs, "README.md"), dirtyReadme, "utf8");
    };

    const result = await writeAgentsMd(target, h.ws, makeProfile(), {
      root: tmp!,
      github: h.github,
      model,
      checkoutJobBranch: dirtyingCheckout,
    });

    expect(result.prNumber).toBe(1);
    const committed = await git(h.ws, ["show", "--name-only", "--format=", "HEAD"]);
    expect(committed.split(/\r?\n/).filter((line) => line.length > 0).sort()).toEqual([
      "AGENTS.md",
      "tron.policy.json",
    ]);
    expect(readFileSync(join(h.ws, "README.md"), "utf8")).toBe(dirtyReadme);
    const status = await git(h.ws, ["status", "--porcelain"]);
    expect(status).toContain("M README.md");
  });

  it("retries once on an invalid model reply and accepts the second reply", async () => {
    const h = await setupRepo();
    const model = scriptedModel({
      turns: ["not a valid reply", JSON.stringify({ agentsMd: validAgentsMd() })],
    });
    const result = await writeAgentsMd(target, h.ws, makeProfile(), {
      root: tmp!,
      github: h.github,
      model,
    });
    expect(model.calls).toBe(2);
    expect(result.usedTemplate).toBe(false);
    expect(result.agentsMd).toContain("## Overview");
  });

  it("falls back to the deterministic template when the model reply is invalid twice", async () => {
    const h = await setupRepo();
    const model = scriptedModel({ turns: ["bad", "still bad"] });
    const log = vi.fn();
    const result = await writeAgentsMd(target, h.ws, makeProfile(), {
      root: tmp!,
      github: h.github,
      model,
      log,
    });
    expect(model.calls).toBe(2);
    expect(result.usedTemplate).toBe(true);
    expect(result.agentsMd).toContain("## Overview");
    expect(result.agentsMd).toContain("## NO-GO zones");
    expect(result.agentsMd).toContain("pnpm install --frozen-lockfile");
    expect(result.agentsMd).toContain("pnpm run test");
    expect(result.agentsMd).not.toContain("pnpm run lint");
    expect(log).toHaveBeenCalledWith(
      "Cartographer",
      null,
      "onboard.template",
      expect.objectContaining({ reason: "model reply invalid" }),
    );
  });

  it("falls back to the template when the model throws or is not configured", async () => {
    const h = await setupRepo();
    const brokenModel = { provider: null as unknown as ModelProvider };
    const first = await writeAgentsMd(target, h.ws, makeProfile(), {
      root: tmp!,
      github: h.github,
      model: brokenModel,
    });
    expect(first.usedTemplate).toBe(true);

    const h2 = await setupRepo();
    const log = vi.fn();
    const second = await writeAgentsMd(target, h2.ws, makeProfile(), {
      root: tmp!,
      github: h2.github,
      log,
    });
    expect(second.usedTemplate).toBe(true);
    expect(log).toHaveBeenCalledWith(
      "Cartographer",
      null,
      "onboard.template",
      expect.objectContaining({ reason: "no model configured" }),
    );
  });

  it("caps AGENTS.md at 150 lines, logs a warning and closes an open code fence", async () => {
    const h = await setupRepo();
    const longText = [
      validAgentsMd(),
      ...Array.from({ length: 200 }, (_, index) => `extra line ${String(index + 1)}`),
    ].join("\n");
    const model = scriptedModel({ turns: [JSON.stringify({ agentsMd: longText })] });
    const log = vi.fn();

    const result = await writeAgentsMd(target, h.ws, makeProfile(), {
      root: tmp!,
      github: h.github,
      model,
      log,
    });

    expect(result.truncated).toBe(true);
    const file = readFileSync(join(h.ws, "AGENTS.md"), "utf8");
    expect(file.trimEnd().split("\n")).toHaveLength(AGENTS_MD_MAX_LINES);
    expect(log).toHaveBeenCalledWith(
      "Cartographer",
      null,
      "onboard.warning",
      expect.objectContaining({ reason: "agents-md-truncated", maxLines: 150 }),
    );

    const short = capAgentsMdLines("line1\nline2");
    expect(short).toEqual({ text: "line1\nline2\n", truncated: false });
    expect(capAgentsMdLines("")).toEqual({ text: "", truncated: false });
    const fenced = `${Array.from({ length: 149 }, (_, index) => `line ${String(index + 1)}`).join("\n")}\n\`\`\`ts\nconst x = 1;\n`;
    const capped = capAgentsMdLines(fenced, 150);
    expect(capped.truncated).toBe(true);
    expect(capped.text.trimEnd().split("\n")).toHaveLength(150);
    expect(capped.text.trimEnd().endsWith("```")).toBe(true);
  });

  it("reuses an existing onboarding PR and branch commit on a second run", async () => {
    const h = await setupRepo();
    const model = scriptedModel({
      turns: [JSON.stringify({ agentsMd: validAgentsMd() })],
    });
    const first = await writeAgentsMd(target, h.ws, makeProfile(), {
      root: tmp!,
      github: h.github,
      model,
    });
    expect(first.prNumber).toBe(1);
    expect(h.pushBranch).toHaveBeenCalledTimes(1);
    expect(h.createPr).toHaveBeenCalledTimes(1);

    const secondModel = scriptedModel({ turns: ["unused"] });
    const second = await writeAgentsMd(target, h.ws, makeProfile(), {
      root: tmp!,
      github: h.github,
      model: secondModel,
    });
    expect(secondModel.calls).toBe(0);
    expect(second.reused).toBe(true);
    expect(second.prNumber).toBe(1);
    expect(h.pushBranch).toHaveBeenCalledTimes(1);
    expect(h.createPr).toHaveBeenCalledTimes(1);
    expect(await git(h.bare, ["rev-list", "--count", "main..tron/onboard"])).toBe("1");
  });

  it("reuses a remote onboarding commit even without an existing PR and reads AGENTS.md from the branch", async () => {
    const h = await setupRepo();
    await git(h.ws, ["checkout", "-B", ONBOARD_BRANCH]);
    writeFileSync(join(h.ws, "AGENTS.md"), validAgentsMd(), "utf8");
    await git(h.ws, ["add", "."]);
    await git(h.ws, [
      "-c",
      "user.name=Tron",
      "-c",
      "user.email=tron@users.noreply.github.com",
      "commit",
      "-m",
      "docs: make this repo agent-ready [tron-job:onboard-ufo]",
    ]);
    await git(h.ws, ["push", "origin", `${ONBOARD_BRANCH}:refs/heads/${ONBOARD_BRANCH}`]);
    await git(h.ws, ["checkout", "-f", "main"]);
    const model = scriptedModel({ turns: ["unused"] });

    const result = await writeAgentsMd(target, h.ws, makeProfile(), {
      root: tmp!,
      github: h.github,
      model,
    });

    expect(model.calls).toBe(0);
    expect(result.reused).toBe(true);
    expect(result.prNumber).toBe(1);
    expect(result.agentsMd).toContain("## Overview");
    expect(readFileSync(agentsMdCachePath("ufo", { root: tmp! }), "utf8")).toBe(result.agentsMd);
    expect(h.pushBranch).not.toHaveBeenCalled();
    expect(await git(h.bare, ["rev-list", "--count", `main..${ONBOARD_BRANCH}`])).toBe("1");
  });

  it("checks whether onboarding is needed from the default branch and PR state", async () => {
    const h = await setupRepo();
    const noDefaultAgents = { findByMarker: vi.fn(async () => null) };
    expect(await needsOnboarding(target, h.ws, noDefaultAgents)).toBe(true);
    expect(noDefaultAgents.findByMarker).toHaveBeenCalledWith(
      target.repo,
      "pr",
      "tron-job:onboard-ufo",
    );

    const openPr = { findByMarker: vi.fn(async () => ({ number: 3, state: "open", url: "u" })) };
    expect(await needsOnboarding(target, h.ws, openPr)).toBe(false);

    const mergedPr = {
      findByMarker: vi.fn(async () => ({ number: 3, state: "closed", url: "u" })),
      getPr: vi.fn(async () => ({ merged: true })),
    };
    expect(await needsOnboarding(target, h.ws, mergedPr)).toBe(false);

    const closedUnmerged = {
      findByMarker: vi.fn(async () => ({ number: 3, state: "closed", url: "u" })),
      getPr: vi.fn(async () => ({ merged: false })),
    };
    expect(await needsOnboarding(target, h.ws, closedUnmerged)).toBe(true);

    const failingGetPr = {
      findByMarker: vi.fn(async () => ({ number: 3, state: "closed", url: "u" })),
      getPr: vi.fn(async () => {
        throw new Error("boom");
      }),
    };
    expect(await needsOnboarding(target, h.ws, failingGetPr)).toBe(true);

    const closedNoGetPr = {
      findByMarker: vi.fn(async () => ({ number: 3, state: "closed", url: "u" })),
    };
    expect(await needsOnboarding(target, h.ws, closedNoGetPr)).toBe(true);

    const h2 = await setupRepo({ agentsOnDefault: true });
    const finder = vi.fn(async () => null);
    expect(await needsOnboarding(target, h2.ws, { findByMarker: finder })).toBe(false);
    expect(finder).not.toHaveBeenCalled();
  });

  it("exposes helpers for parsing, file tree and README excerpts", () => {
    expect(
      parseAgentsMdReply(`\`\`\`json\n${JSON.stringify({ agentsMd: validAgentsMd() })}\n\`\`\``),
    ).toBe(validAgentsMd());
    expect(parseAgentsMdReply(validAgentsMd())).toBe(validAgentsMd());
    expect(parseAgentsMdReply("")).toBeNull();
    expect(parseAgentsMdReply("{}")).toBeNull();
    expect(parseAgentsMdReply("# only a title")).toBeNull();

    tmp = mkdtempSync(join(tmpdir(), "tron-cartographer-"));
    const ws = join(tmp, "ws");
    mkdirSync(join(ws, "src", "deep"), { recursive: true });
    mkdirSync(join(ws, "node_modules"), { recursive: true });
    mkdirSync(join(ws, "dist"), { recursive: true });
    writeFileSync(join(ws, "README.md"), "line1\nline2\n", "utf8");
    writeFileSync(join(ws, "src", "app.ts"), "x\n", "utf8");
    writeFileSync(join(ws, "src", "deep", "nested.ts"), "nested\n", "utf8");
    const tree = fileTreeSummary(ws);
    expect(tree).toContain("src/");
    expect(tree).toContain("app.ts");
    expect(tree).toContain("deep/");
    expect(tree).not.toContain("nested.ts");
    expect(tree).not.toContain("node_modules");
    expect(tree).not.toContain("dist");
    expect(readmeExcerpt(ws)).toBe("line1\nline2\n");
    expect(readmeExcerpt(ws, 1)).toBe("line1");
    expect(readmeExcerpt(join(ws, "missing"))).toBe("");
    const template = buildAgentsMdTemplate(
      target,
      makeProfile({ baselineFailures: ["test"] }),
      defaultPolicy([]),
    );
    expect(template).toContain("Baseline failures: test");
    expect(template).toContain("## Commands");
  });
});
