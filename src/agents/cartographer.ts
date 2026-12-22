import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runAgent, type ModelProvider } from "@future-agi/omega-core";
import { z } from "zod";
import type { LogFn, Logger } from "../log/index.js";
import { minimalEnv, run as execRun } from "../tools/exec.js";
import type { CreatePrInput, MarkerResult } from "../tools/github.js";
import { checkoutJobBranch, commitFiles } from "../tools/workspace.js";
import type { ConfirmedCommand, Policy, RepoProfile, Target } from "../types.js";
import { defaultPolicy, extractNoGoPathsFromAgentsMd, writePolicy } from "./guardrails.js";

export type CartographerModel = string | ModelProvider | { provider: ModelProvider };
export type CartographerLog = LogFn | Logger;

export interface CartographerGitHub {
  pushBranch(ws: string, branch: string, repo: string): Promise<void>;
  createPr(repo: string, input: CreatePrInput): Promise<MarkerResult>;
  findByMarker?(
    repo: string,
    kind: "pr" | "issue",
    marker: string,
  ): Promise<MarkerResult | null>;
}

export interface CartographerWorkspaceHelpers {
  checkoutJobBranch: typeof checkoutJobBranch;
  commitFiles: typeof commitFiles;
}

export interface CartographerOptions {
  root?: string;
  cwd?: string;
  github: CartographerGitHub;
  model?: CartographerModel;
  log?: CartographerLog;
  logger?: CartographerLog;
  noGoPaths?: string[];
  policy?: Policy;
  maxLines?: number;
  workspace?: Partial<CartographerWorkspaceHelpers>;
  checkoutJobBranch?: typeof checkoutJobBranch;
  commitFiles?: typeof commitFiles;
}

export interface CartographerResult {
  agentsMd: string;
  truncated: boolean;
  usedTemplate: boolean;
  reused: boolean;
  pr: MarkerResult;
  prNumber: number;
  prUrl: string;
}

export const AGENTS_MD_MAX_LINES = 150;
export const ONBOARD_BRANCH = "tron/onboard";
export const ONBOARD_PR_TITLE = "Make this repo agent-ready";

export const REQUIRED_AGENTS_SECTIONS = [
  "Overview",
  "Architecture",
  "Conventions",
  "Commands",
  "NO-GO zones",
  "How Tron works here",
] as const;

const agentsMdSchema = z.object({ agentsMd: z.string().min(1) });

const CARTOGRAPHER_INSTRUCTIONS =
  "You write an AGENTS.md onboarding guide for an autonomous coding agent working in a repository. " +
  "Include exactly these markdown sections: Overview, Architecture, Conventions, Commands, NO-GO zones, How Tron works here. " +
  "Under Commands list only the confirmed commands that succeeded. " +
  "Under NO-GO zones list every path pattern that must not be edited automatically. " +
  "Keep the whole file at most 150 lines. " +
  'Reply with only a JSON object of the form {"agentsMd": string}.';

function resolveLog(sink: CartographerLog | undefined): LogFn {
  if (sink === undefined) {
    return () => undefined;
  }
  return typeof sink === "function" ? sink : sink.log;
}

function resolveModel(model: CartographerModel): { name: string; provider?: ModelProvider } {
  if (typeof model === "string") {
    return { name: model };
  }
  if ("provider" in model) {
    return { name: model.provider.id, provider: model.provider };
  }
  return { name: model.id, provider: model };
}

function resolveRoot(opts: { root?: string; cwd?: string }): string {
  return opts.root ?? opts.cwd ?? process.cwd();
}

function resolveWorkspace(opts: CartographerOptions): CartographerWorkspaceHelpers {
  const helpers = opts.workspace ?? opts;
  return {
    checkoutJobBranch: helpers.checkoutJobBranch ?? checkoutJobBranch,
    commitFiles: helpers.commitFiles ?? commitFiles,
  };
}

function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("```")) {
    return trimmed;
  }
  const firstNewline = trimmed.indexOf("\n");
  if (firstNewline < 0) {
    return trimmed;
  }
  const body = trimmed.slice(firstNewline + 1);
  const closing = body.lastIndexOf("```");
  return (closing >= 0 ? body.slice(0, closing) : body).trim();
}

function hasRequiredSections(markdown: string): boolean {
  for (const name of REQUIRED_AGENTS_SECTIONS) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!new RegExp(`^#{1,6}\\s*${escaped}\\b`, "im").test(markdown)) {
      return false;
    }
  }
  return true;
}

export function parseAgentsMdReply(reply: string): string | null {
  const stripped = stripCodeFence(reply);
  if (stripped.length === 0) {
    return null;
  }
  let candidate: string;
  try {
    const parsed: unknown = JSON.parse(stripped);
    const validated = agentsMdSchema.safeParse(parsed);
    if (!validated.success) {
      return null;
    }
    candidate = validated.data.agentsMd;
  } catch {
    candidate = stripped;
  }
  const trimmed = candidate.trim();
  if (trimmed.length === 0 || !hasRequiredSections(trimmed)) {
    return null;
  }
  return trimmed;
}

export function capAgentsMdLines(
  text: string,
  maxLines: number = AGENTS_MD_MAX_LINES,
): { text: string; truncated: boolean } {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\s+$/, "");
  if (normalized.length === 0) {
    return { text: "", truncated: false };
  }
  const lines = normalized.split("\n");
  if (lines.length <= maxLines) {
    return { text: `${normalized}\n`, truncated: false };
  }
  const kept = lines.slice(0, maxLines);
  let fenceOpen = false;
  for (const line of kept) {
    if (/^\s*```/.test(line)) {
      fenceOpen = !fenceOpen;
    }
  }
  if (fenceOpen) {
    kept[kept.length - 1] = "```";
  }
  return { text: `${kept.join("\n")}\n`, truncated: true };
}

function confirmedCommands(profile: RepoProfile): string[] {
  const items: string[] = [];
  const add = (label: string, command: ConfirmedCommand | undefined): void => {
    if (command !== undefined && command.ok) {
      items.push(`- ${label}: \`${command.cmd}\``);
    }
  };
  add("Install", profile.install);
  add("Build", profile.build);
  add("Lint", profile.lint);
  add("Test", profile.test);
  return items;
}

export function buildAgentsMdTemplate(
  target: Target,
  profile: RepoProfile,
  policy: Policy,
): string {
  const commands = confirmedCommands(profile);
  const baseline =
    profile.baselineFailures.length > 0 ? profile.baselineFailures.join(", ") : "none";
  const lines = [
    "# AGENTS.md",
    "",
    "## Overview",
    `This repository is \`${target.repo}\` (target \`${target.id}\`). Tron detected \`${profile.language}\` with \`${profile.packageManager}\`.`,
    "",
    "## Architecture",
    "Follow the existing project layout. Keep each change focused on the files needed for the task.",
    "",
    "## Conventions",
    "- Make the smallest change that fixes the issue without changing behaviour.",
    "- Add or update tests when fixing bugs or security findings.",
    "- Do not edit generated files or secrets.",
    "",
    "## Commands",
    ...(commands.length > 0 ? commands : ["- No confirmed commands were recorded."]),
    `- Baseline failures: ${baseline}`,
    "",
    "## NO-GO zones",
    ...policy.noGoPaths.map((pattern) => `- \`${pattern}\``),
    "",
    "## How Tron works here",
    "Tron opens pull requests from `tron/onboard` and `tron/fix-<jobId>` branches. Pull requests merge only when CI and the SonarQube quality gate pass. Never commit directly to the default branch.",
  ];
  return `${lines.join("\n")}\n`;
}

const SKIP_TREE_ENTRIES = new Set(["node_modules", ".git", "dist"]);

export function fileTreeSummary(ws: string): string {
  const lines: string[] = [];
  const visit = (dir: string, depth: number): void => {
    if (depth > 2 || lines.length >= 200) {
      return;
    }
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const visible = entries
      .filter((entry) => !SKIP_TREE_ENTRIES.has(entry.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of visible) {
      if (lines.length >= 200) {
        return;
      }
      const indent = "  ".repeat(depth - 1);
      const isDirectory = entry.isDirectory();
      lines.push(`${indent}${entry.name}${isDirectory ? "/" : ""}`);
      if (isDirectory && depth < 2) {
        visit(join(dir, entry.name), depth + 1);
      }
    }
  };
  visit(ws, 1);
  return lines.join("\n");
}

export function readmeExcerpt(ws: string, maxLines: number = 150): string {
  let entries: string[];
  try {
    entries = readdirSync(ws);
  } catch {
    return "";
  }
  const readme = entries.find((name) => /^readme(\.md|\.markdown|\.txt)?$/i.test(name));
  if (readme === undefined) {
    return "";
  }
  try {
    return readFileSync(join(ws, readme), "utf8")
      .split(/\r?\n/)
      .slice(0, maxLines)
      .join("\n");
  } catch {
    return "";
  }
}

function packageJsonExcerpt(ws: string): string {
  try {
    return readFileSync(join(ws, "package.json"), "utf8");
  } catch {
    return "(no package.json)";
  }
}

function buildPrompt(
  target: Target,
  profile: RepoProfile,
  policy: Policy,
  ws: string,
): string {
  const commands = confirmedCommands(profile);
  return [
    `Repository: ${target.repo} (target ${target.id})`,
    `RepoProfile: ${JSON.stringify(profile)}`,
    "",
    "Confirmed commands:",
    ...(commands.length > 0 ? commands : ["- none"]),
    "",
    "NO-GO zones:",
    ...policy.noGoPaths.map((pattern) => `- ${pattern}`),
    "",
    "File tree (top 2 levels):",
    fileTreeSummary(ws),
    "",
    "README excerpt (first 150 lines):",
    readmeExcerpt(ws),
    "",
    "package.json:",
    packageJsonExcerpt(ws),
    "",
    'Write AGENTS.md now. Reply with only JSON {"agentsMd": "..."} keeping it at most 150 lines.',
  ].join("\n");
}

async function askAgentsMd(model: CartographerModel, prompt: string): Promise<string | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const resolved = resolveModel(model);
      const options =
        resolved.provider !== undefined ? { providers: [resolved.provider] } : undefined;
      const result = await runAgent(
        {
          name: "Cartographer",
          instructions: CARTOGRAPHER_INSTRUCTIONS,
          model: resolved.name,
        },
        prompt,
        options,
      );
      const reply =
        typeof result.content === "string" ? result.content : JSON.stringify(result.content);
      const parsed = parseAgentsMdReply(reply);
      if (parsed !== null) {
        return parsed;
      }
    } catch {
      // Retry once, then fall back to the deterministic template.
    }
  }
  return null;
}

export function agentsMdCachePath(
  targetId: string,
  opts: { root?: string; cwd?: string } = {},
): string {
  return join(resolveRoot(opts), ".tron", "agents-md", `${targetId}.md`);
}

function readCache(targetId: string, root: string): string | null {
  const file = agentsMdCachePath(targetId, { root });
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function writeCache(targetId: string, root: string, text: string): void {
  const file = agentsMdCachePath(targetId, { root });
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, text, "utf8");
  renameSync(tmp, file);
}

async function gitOutput(
  ws: string,
  args: readonly string[],
): Promise<{ exitCode: number | null; stdout: string }> {
  try {
    const result = await execRun("git", args, {
      cwd: ws,
      env: minimalEnv(),
      timeoutMs: 30_000,
    });
    return { exitCode: result.exitCode, stdout: result.stdout };
  } catch {
    return { exitCode: null, stdout: "" };
  }
}

async function hasOnboardCommit(
  ws: string,
  branch: string,
  targetId: string,
): Promise<boolean> {
  const ref = `refs/remotes/origin/${branch}`;
  const check = await gitOutput(ws, ["rev-parse", "--verify", "--quiet", ref]);
  if (check.exitCode !== 0) {
    return false;
  }
  const message = await gitOutput(ws, ["log", "-1", "--format=%B", ref]);
  return message.exitCode === 0 && message.stdout.includes(`[tron-job:onboard-${targetId}]`);
}

async function hasAgentsMdOnDefault(ws: string, branch: string): Promise<boolean> {
  if (branch.length === 0) {
    return false;
  }
  const result = await gitOutput(ws, [
    "ls-tree",
    "-r",
    "--name-only",
    `origin/${branch}`,
    "--",
    "AGENTS.md",
  ]);
  if (result.exitCode !== 0) {
    return false;
  }
  return result.stdout
    .split(/\r?\n/)
    .some((line) => line.trim() === "AGENTS.md");
}

function buildPrBody(target: Target): string {
  return [
    "## Make this repo agent-ready",
    "",
    "This PR adds `AGENTS.md` with repository guidance and `tron.policy.json` with the policy Tron uses for automatic fixes.",
    "",
    `Onboarding target: \`${target.id}\``,
    "",
    `<!-- tron-job:onboard-${target.id} -->`,
  ].join("\n");
}

export async function writeAgentsMd(
  target: Target,
  ws: string,
  profile: RepoProfile,
  opts: CartographerOptions,
): Promise<CartographerResult> {
  const log = resolveLog(opts.log ?? opts.logger);
  const root = resolveRoot(opts);
  const helpers = resolveWorkspace(opts);
  const maxLines = opts.maxLines ?? AGENTS_MD_MAX_LINES;
  const branch = ONBOARD_BRANCH;
  const marker = `tron-job:onboard-${target.id}`;
  const basePolicy = opts.policy ?? defaultPolicy(opts.noGoPaths ?? []);

  await helpers.checkoutJobBranch(ws, branch, target.defaultBranch);

  const existingPr =
    opts.github.findByMarker !== undefined
      ? await opts.github.findByMarker(target.repo, "pr", marker)
      : null;
  const remoteCommitted = await hasOnboardCommit(ws, branch, target.id);

  const cached = readCache(target.id, root);
  let text: string;
  let truncated = false;
  let usedTemplate = false;

  if (remoteCommitted) {
    if (cached !== null) {
      text = cached;
    } else {
      const agentsFile = join(ws, "AGENTS.md");
      if (existsSync(agentsFile)) {
        text = readFileSync(agentsFile, "utf8");
      } else {
        text = buildAgentsMdTemplate(target, profile, basePolicy);
        usedTemplate = true;
      }
      writeCache(target.id, root, text);
    }
  } else {
    if (cached !== null) {
      text = cached;
    } else if (opts.model === undefined) {
      text = buildAgentsMdTemplate(target, profile, basePolicy);
      usedTemplate = true;
      log("Cartographer", null, "onboard.template", {
        targetId: target.id,
        reason: "no model configured",
      });
    } else {
      const modelText = await askAgentsMd(opts.model, buildPrompt(target, profile, basePolicy, ws));
      if (modelText === null) {
        text = buildAgentsMdTemplate(target, profile, basePolicy);
        usedTemplate = true;
        log("Cartographer", null, "onboard.template", {
          targetId: target.id,
          reason: "model reply invalid",
        });
      } else {
        text = modelText;
      }
    }
    const rawLineCount = text.replace(/\r\n/g, "\n").replace(/\s+$/, "").split("\n").length;
    const capped = capAgentsMdLines(text, maxLines);
    text = capped.text;
    truncated = capped.truncated;
    if (truncated) {
      log("Cartographer", null, "onboard.warning", {
        targetId: target.id,
        reason: "agents-md-truncated",
        maxLines,
        linesBeforeCap: rawLineCount,
      });
    }
    const extraNoGo = extractNoGoPathsFromAgentsMd(text);
    const finalPolicy = opts.policy ?? defaultPolicy([...(opts.noGoPaths ?? []), ...extraNoGo]);
    writeFileSync(join(ws, "AGENTS.md"), text, "utf8");
    writePolicy(ws, finalPolicy);
    await helpers.commitFiles(
      ws,
      ["AGENTS.md", "tron.policy.json"],
      `docs: make this repo agent-ready [${marker}]`,
    );
    await opts.github.pushBranch(ws, branch, target.repo);
    writeCache(target.id, root, text);
  }

  let pr: MarkerResult;
  let reused: boolean;
  if (existingPr !== null) {
    pr = existingPr;
    reused = true;
  } else {
    pr = await opts.github.createPr(target.repo, {
      head: branch,
      base: target.defaultBranch,
      title: ONBOARD_PR_TITLE,
      body: buildPrBody(target),
    });
    reused = remoteCommitted;
  }

  log("Cartographer", null, "onboard.pr", {
    targetId: target.id,
    prNumber: pr.number,
    prUrl: pr.url,
    reused,
    truncated,
    usedTemplate,
  });

  return {
    agentsMd: text,
    truncated,
    usedTemplate,
    reused,
    pr,
    prNumber: pr.number,
    prUrl: pr.url,
  };
}

export interface NeedsOnboardingGitHub {
  findByMarker(
    repo: string,
    kind: "pr" | "issue",
    marker: string,
  ): Promise<MarkerResult | null>;
  getPr?(repo: string, number: number): Promise<{ merged: boolean }>;
}

export async function needsOnboarding(
  target: Target,
  ws: string,
  github: NeedsOnboardingGitHub,
): Promise<boolean> {
  if (await hasAgentsMdOnDefault(ws, target.defaultBranch)) {
    return false;
  }
  const marker = `tron-job:onboard-${target.id}`;
  const existing = await github.findByMarker(target.repo, "pr", marker);
  if (existing === null) {
    return true;
  }
  if (existing.state.toLowerCase() === "open") {
    return false;
  }
  if (github.getPr !== undefined) {
    try {
      const info = await github.getPr(target.repo, existing.number);
      if (info.merged) {
        return false;
      }
    } catch {
      return true;
    }
  }
  return true;
}
