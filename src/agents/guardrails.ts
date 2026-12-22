import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as nodePath from "node:path";
import { join } from "node:path";
import { z } from "zod";
import type { Action, Finding, Policy } from "../types.js";

export const DEFAULT_NO_GO_PATHS: readonly string[] = [
  "**/auth/**",
  "**/*crypto*",
  "**/payment*/**",
  "**/migrations/**",
  ".github/**",
  "**/*.lock",
  "pnpm-lock.yaml",
  "package-lock.json",
  ".env*",
  "**/secrets/**",
];

export interface PolicyDecision {
  action: Action;
  reason: string;
}

type GlobMatcher = (value: string, pattern: string) => boolean;

const nodeMatchesGlob = (nodePath as unknown as { matchesGlob?: GlobMatcher }).matchesGlob;

/**
 * Small regex-free glob matcher used when node:path.matchesGlob is unavailable.
 * Supports `**` (across separators), `*` (within a segment) and `?` (one non-separator character).
 */
export function fallbackGlobMatch(value: string, pattern: string): boolean {
  const text = value.replaceAll("\\", "/");
  const glob = pattern.replaceAll("\\", "/");
  const memo = new Map<string, boolean>();

  const match = (pi: number, si: number): boolean => {
    const key = `${pi}:${si}`;
    const cached = memo.get(key);
    if (cached !== undefined) {
      return cached;
    }
    let result = false;
    if (pi === glob.length) {
      result = si === text.length;
    } else if (glob[pi] === "*") {
      if (glob[pi + 1] === "*") {
        let after = pi + 2;
        while (glob[after] === "*") {
          after += 1;
        }
        if (glob[after] === "/") {
          const atBoundary = si === 0 || text[si - 1] === "/";
          result =
            (atBoundary && match(after + 1, si)) ||
            (si < text.length && match(pi, si + 1));
        } else {
          result = match(after, si) || (si < text.length && match(pi, si + 1));
        }
      } else {
        result =
          match(pi + 1, si) ||
          (si < text.length && text[si] !== "/" && match(pi, si + 1));
      }
    } else if (glob[pi] === "?") {
      result = si < text.length && text[si] !== "/" && match(pi + 1, si + 1);
    } else {
      result = si < text.length && glob[pi] === text[si] && match(pi + 1, si + 1);
    }
    memo.set(key, result);
    return result;
  };

  return match(0, 0);
}

export function matchesGlob(value: string, pattern: string): boolean {
  if (typeof nodeMatchesGlob === "function") {
    return nodeMatchesGlob(value, pattern);
  }
  return fallbackGlobMatch(value, pattern);
}

export function defaultPolicy(noGoFromAgentsMd: string[] = []): Policy {
  const noGoPaths = Array.from(new Set([...DEFAULT_NO_GO_PATHS, ...noGoFromAgentsMd]));
  return {
    version: 1,
    rules: [
      { match: { rulePrefix: "docker:" }, action: "RAISE_ISSUE" },
      { match: { rulePrefix: "terraform:" }, action: "RAISE_ISSUE" },
      { match: { rulePrefix: "githubactions:" }, action: "RAISE_ISSUE" },
      { match: { rulePrefix: "kubernetes:" }, action: "RAISE_ISSUE" },
      { match: { severity: ["BLOCKER", "HIGH"] }, action: "RAISE_ISSUE" },
      { match: { severity: ["MEDIUM", "LOW"] }, action: "AUTO_FIX" },
    ],
    defaultAction: "RAISE_ISSUE",
    maxFilesPerFix: 3,
    maxLinesPerFix: 60,
    noGoPaths,
    autoFixPerCycle: 3,
    raiseIssuePerCycle: 10,
    testTimeoutMs: 900_000,
  };
}

function matchesRule(match: Policy["rules"][number]["match"], finding: Finding): boolean {
  if (match.softwareQuality !== undefined && match.softwareQuality !== "SECURITY") {
    return false;
  }
  if (match.severity !== undefined && !match.severity.includes(finding.severity)) {
    return false;
  }
  if (match.tag !== undefined && !finding.tags.includes(match.tag)) {
    return false;
  }
  if (match.rulePrefix !== undefined && !finding.rule.startsWith(match.rulePrefix)) {
    return false;
  }
  return true;
}

function describeRuleMatch(
  match: Policy["rules"][number]["match"],
  finding: Finding,
): string {
  const parts: string[] = [];
  if (match.softwareQuality !== undefined) {
    parts.push(`softwareQuality=${match.softwareQuality}`);
  }
  if (match.severity !== undefined) {
    parts.push(`severity=${finding.severity}`);
  }
  if (match.tag !== undefined) {
    parts.push(`tag=${match.tag}`);
  }
  if (match.rulePrefix !== undefined) {
    parts.push(`rulePrefix=${match.rulePrefix}`);
  }
  return parts.length > 0 ? `matched policy rule (${parts.join(", ")})` : "matched policy rule";
}

export function applyPolicy(policy: Policy, finding: Finding): PolicyDecision {
  const noGoMatch = policy.noGoPaths.find((pattern) => matchesGlob(finding.path, pattern));
  if (noGoMatch !== undefined) {
    return {
      action: "NEEDS_HUMAN",
      reason: `path ${finding.path} matches NO-GO glob ${noGoMatch}`,
    };
  }

  for (const rule of policy.rules) {
    if (matchesRule(rule.match, finding)) {
      return {
        action: rule.action,
        reason: `${describeRuleMatch(rule.match, finding)} -> ${rule.action}`,
      };
    }
  }

  return {
    action: policy.defaultAction,
    reason: `no policy rule matched; default action ${policy.defaultAction}`,
  };
}

const actionSchema = z.enum(["AUTO_FIX", "RAISE_ISSUE", "NEEDS_HUMAN"]);

const policySchema = z.object({
  version: z.literal(1),
  rules: z.array(
    z.object({
      match: z.object({
        softwareQuality: z.literal("SECURITY").optional(),
        severity: z.array(z.string()).optional(),
        tag: z.string().optional(),
        rulePrefix: z.string().optional(),
      }),
      action: actionSchema,
    }),
  ),
  defaultAction: actionSchema,
  maxFilesPerFix: z.number(),
  maxLinesPerFix: z.number(),
  noGoPaths: z.array(z.string()),
  autoFixPerCycle: z.number(),
  raiseIssuePerCycle: z.number().default(10),
  testTimeoutMs: z.number().default(900_000),
});

export function writePolicy(ws: string, policyOrNoGo: Policy | string[] = defaultPolicy([])): Policy {
  const policy = Array.isArray(policyOrNoGo) ? defaultPolicy(policyOrNoGo) : policyOrNoGo;
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, "tron.policy.json"), `${JSON.stringify(policy, null, 2)}\n`, "utf8");
  return policy;
}

/** Read NO-GO path entries from the `NO-GO zones` section of an AGENTS.md file. */
export function extractNoGoPathsFromAgentsMd(markdown: string): string[] {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex((line) => /^#{1,6}\s*NO-GO zones\b/i.test(line.trim()));
  if (start < 0) {
    return [];
  }
  const found: string[] = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]!.trim();
    if (/^#{1,6}\s/.test(line)) {
      break;
    }
    if (line.length === 0) {
      continue;
    }
    const ticked = [...line.matchAll(/`([^`]+)`/g)]
      .map((match) => match[1]!.trim())
      .filter((value) => value.length > 0);
    if (ticked.length > 0) {
      found.push(...ticked);
    } else {
      const bullet = /^[-*]\s+(.+)$/.exec(line);
      if (bullet !== null) {
        found.push(bullet[1]!.trim());
      }
    }
  }
  return Array.from(new Set(found));
}

export function loadPolicy(ws: string): Policy {
  try {
    const raw = readFileSync(join(ws, "tron.policy.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    const validated = policySchema.safeParse(parsed);
    if (!validated.success) {
      return defaultPolicy([]);
    }
    return validated.data;
  } catch {
    return defaultPolicy([]);
  }
}
