import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyPolicy,
  defaultPolicy,
  extractNoGoPathsFromAgentsMd,
  fallbackGlobMatch,
  loadPolicy,
  matchesGlob,
  writePolicy,
} from "../../src/agents/guardrails.js";
import type { Finding, Policy } from "../../src/types.js";

let tmp: string | undefined;

afterEach(() => {
  if (tmp !== undefined) {
    rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  }
});

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    source: "sonar",
    rule: "typescript:S5332",
    path: "src/app.ts",
    line: 12,
    message: "Use HTTPS",
    severity: "MEDIUM",
    tags: [],
    ...overrides,
  };
}

describe("defaultPolicy", () => {
  it("uses the architecture defaults and appends AGENTS.md NO-GO paths", () => {
    const policy = defaultPolicy(["**/custom/**", "**/auth/**"]);
    expect(policy.version).toBe(1);
    expect(policy.defaultAction).toBe("RAISE_ISSUE");
    expect(policy.maxFilesPerFix).toBe(3);
    expect(policy.maxLinesPerFix).toBe(60);
    expect(policy.autoFixPerCycle).toBe(3);
    expect(policy.raiseIssuePerCycle).toBe(10);
    expect(policy.testTimeoutMs).toBe(900_000);
    expect(policy.rules).toEqual([
      { match: { rulePrefix: "docker:" }, action: "RAISE_ISSUE" },
      { match: { rulePrefix: "terraform:" }, action: "RAISE_ISSUE" },
      { match: { rulePrefix: "githubactions:" }, action: "RAISE_ISSUE" },
      { match: { rulePrefix: "kubernetes:" }, action: "RAISE_ISSUE" },
      { match: { severity: ["BLOCKER", "HIGH"] }, action: "RAISE_ISSUE" },
      { match: { severity: ["MEDIUM", "LOW"] }, action: "AUTO_FIX" },
    ]);
    expect(policy.noGoPaths).toContain("**/auth/**");
    expect(policy.noGoPaths).toContain("**/custom/**");
    expect(policy.noGoPaths.filter((path) => path === "**/auth/**")).toHaveLength(1);
  });
});

describe("applyPolicy", () => {
  it("checks NO-GO paths before all rules including former hotspots", () => {
    const policy = defaultPolicy([]);
    const result = applyPolicy(
      policy,
      finding({ path: "src/auth/login.ts", severity: "HIGH", tags: ["former-hotspot"] }),
    );
    expect(result.action).toBe("NEEDS_HUMAN");
    expect(result.reason).toContain("NO-GO");
  });

  it("routes former hotspots by severity and infrastructure rules to issues", () => {
    const policy = defaultPolicy([]);
    expect(
      applyPolicy(
        policy,
        finding({ rule: "typescript:S5332", severity: "LOW", tags: ["former-hotspot"] }),
      ).action,
    ).toBe("AUTO_FIX");
    expect(
      applyPolicy(
        policy,
        finding({ rule: "typescript:S5332", severity: "HIGH", tags: ["former-hotspot"] }),
      ).action,
    ).toBe("RAISE_ISSUE");
    expect(
      applyPolicy(
        policy,
        finding({ rule: "githubactions:S6505", path: "scripts/release.ts", severity: "LOW" }),
      ).action,
    ).toBe("RAISE_ISSUE");
    expect(
      applyPolicy(policy, finding({ rule: "docker:S8543", path: "Dockerfile", severity: "LOW" }))
        .action,
    ).toBe("RAISE_ISSUE");
    expect(
      applyPolicy(
        policy,
        finding({ rule: "terraform:S1234", path: "infra/main.tf", severity: "LOW" }),
      ).action,
    ).toBe("RAISE_ISSUE");
    expect(
      applyPolicy(
        policy,
        finding({ rule: "kubernetes:S1234", path: "deploy/app.yaml", severity: "LOW" }),
      ).action,
    ).toBe("RAISE_ISSUE");
  });

  it("sends NO-GO paths to NEEDS_HUMAN", () => {
    const policy = defaultPolicy(["src/generated/**"]);
    for (const path of [
      "src/auth/login.ts",
      "auth/login.ts",
      ".github/workflows/ci.yml",
      "package-lock.json",
      ".env.local",
      "src/secrets/key.ts",
      "src/crypto-helper.ts",
      "src/payment/api.ts",
      "migrations/001.sql",
      "src/generated/types.ts",
    ]) {
      const result = applyPolicy(policy, finding({ path, severity: "MEDIUM" }));
      expect(result.action, path).toBe("NEEDS_HUMAN");
      expect(result.reason, path).toContain("NO-GO");
    }
  });

  it("maps severities with the default rule order and fallback", () => {
    const policy = defaultPolicy([]);
    expect(applyPolicy(policy, finding({ severity: "BLOCKER" }))).toEqual({
      action: "RAISE_ISSUE",
      reason: "matched policy rule (severity=BLOCKER) -> RAISE_ISSUE",
    });
    const high = applyPolicy(policy, finding({ severity: "HIGH" }));
    expect(high.action).toBe("RAISE_ISSUE");
    const medium = applyPolicy(policy, finding({ severity: "MEDIUM" }));
    expect(medium.action).toBe("AUTO_FIX");
    expect(medium.reason).toContain("severity=MEDIUM");
    const low = applyPolicy(policy, finding({ severity: "LOW" }));
    expect(low.action).toBe("AUTO_FIX");
    const info = applyPolicy(policy, finding({ severity: "INFO" }));
    expect(info.action).toBe("RAISE_ISSUE");
    expect(info.reason).toContain("default action");
  });

  it("supports custom rule match fields", () => {
    const custom: Policy = {
      ...defaultPolicy([]),
      rules: [
        { match: {}, action: "NEEDS_HUMAN" },
        { match: { softwareQuality: "SECURITY", rulePrefix: "typescript:", tag: "cwe" }, action: "AUTO_FIX" },
      ],
    };
    const tagRule: Policy = {
      ...defaultPolicy([]),
      rules: [{ match: { softwareQuality: "SECURITY", rulePrefix: "typescript:", tag: "cwe" }, action: "AUTO_FIX" }],
      defaultAction: "NEEDS_HUMAN",
    };
    expect(
      applyPolicy(
        tagRule,
        finding({ rule: "typescript:S1", tags: ["cwe"] }),
      ),
    ).toEqual({
      action: "AUTO_FIX",
      reason: "matched policy rule (softwareQuality=SECURITY, tag=cwe, rulePrefix=typescript:) -> AUTO_FIX",
    });
    expect(applyPolicy(tagRule, finding({ rule: "java:S1", tags: ["cwe"] })).action).toBe("NEEDS_HUMAN");
    expect(applyPolicy(tagRule, finding({ rule: "typescript:S1", tags: [] })).action).toBe("NEEDS_HUMAN");
    expect(applyPolicy(custom, finding({ severity: "INFO" })).action).toBe("NEEDS_HUMAN");
  });
});

describe("glob matching", () => {
  it("matches **, * and ? with the fallback matcher", () => {
    expect(fallbackGlobMatch("src/auth/login.ts", "**/auth/**")).toBe(true);
    expect(fallbackGlobMatch("auth/login.ts", "**/auth/**")).toBe(true);
    expect(fallbackGlobMatch("src/oauth/login.ts", "**/auth/**")).toBe(false);
    expect(fallbackGlobMatch("foo.lock", "**/*.lock")).toBe(true);
    expect(fallbackGlobMatch("dir/foo.lock", "**/*.lock")).toBe(true);
    expect(fallbackGlobMatch("a/b", "a?b")).toBe(false);
    expect(fallbackGlobMatch("axb", "a?b")).toBe(true);
    expect(fallbackGlobMatch("a/b/c", "a/*/c")).toBe(true);
    expect(fallbackGlobMatch("a/b/d", "a/*/c")).toBe(false);
    expect(fallbackGlobMatch("a/b/c", "a/**/c")).toBe(true);
    expect(fallbackGlobMatch("a/c", "a/**/c")).toBe(true);
    expect(fallbackGlobMatch("a\\b\\c.ts", "a/**/*.ts")).toBe(true);
    expect(fallbackGlobMatch("anything", "***")).toBe(true);
    expect(fallbackGlobMatch("short", "toolong")).toBe(false);
  });

  it("uses node:path matchesGlob when available", () => {
    expect(matchesGlob("src/auth/login.ts", "**/auth/**")).toBe(true);
    expect(matchesGlob("src/app.ts", "**/auth/**")).toBe(false);
  });
});

describe("extractNoGoPathsFromAgentsMd", () => {
  it("reads backticked and bulleted entries until the next heading", () => {
    const markdown = [
      "## Overview",
      "- `not-a-nogo`",
      "## NO-GO zones",
      "- `**/auth/**`",
      "- Keep `src/generated/**` and `**/vendor/**`",
      "- docs/legacy",
      "",
      "## How Tron works here",
      "- `ignored`",
    ].join("\n");
    expect(extractNoGoPathsFromAgentsMd(markdown)).toEqual([
      "**/auth/**",
      "src/generated/**",
      "**/vendor/**",
      "docs/legacy",
    ]);
    expect(extractNoGoPathsFromAgentsMd("# nothing")).toEqual([]);
  });
});

describe("policy files", () => {
  it("writes and loads tron.policy.json, falling back to the default", () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-guardrails-"));
    expect(loadPolicy(tmp)).toEqual(defaultPolicy([]));

    const custom = defaultPolicy(["**/vendor/**"]);
    expect(writePolicy(tmp, custom)).toEqual(custom);
    const raw = JSON.parse(readFileSync(join(tmp, "tron.policy.json"), "utf8")) as Policy;
    expect(raw).toEqual(custom);
    expect(loadPolicy(tmp)).toEqual(custom);

    writePolicy(tmp);
    expect(loadPolicy(tmp)).toEqual(defaultPolicy([]));

    writePolicy(tmp, ["**/extra/**"]);
    expect(loadPolicy(tmp).noGoPaths).toContain("**/extra/**");

    writeFileSync(join(tmp, "tron.policy.json"), "{broken", "utf8");
    expect(loadPolicy(tmp)).toEqual(defaultPolicy([]));

    const oldPolicy: Record<string, unknown> = { ...defaultPolicy([]) };
    delete oldPolicy.raiseIssuePerCycle;
    delete oldPolicy.testTimeoutMs;
    writeFileSync(join(tmp, "tron.policy.json"), JSON.stringify(oldPolicy), "utf8");
    expect(loadPolicy(tmp).raiseIssuePerCycle).toBe(10);
    expect(loadPolicy(tmp).testTimeoutMs).toBe(900_000);

    writeFileSync(join(tmp, "tron.policy.json"), JSON.stringify({ version: 2 }), "utf8");
    expect(loadPolicy(tmp)).toEqual(defaultPolicy([]));
  });
});
