import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, loadTargets, parseEnvFile } from "../src/config.js";

let tmp: string | undefined;

afterEach(() => {
  if (tmp !== undefined) {
    rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  }
});

function writeConfig(dir: string, value: unknown): void {
  writeFileSync(join(dir, "tron.config.json"), JSON.stringify(value), "utf8");
}

const targets = [
  {
    id: "ufo",
    repo: "Harsh-bugs4ever/ufo",
    defaultBranch: "main",
    sonarProjectKey: "Harsh-bugs4ever_ufo",
    autoMerge: true,
    install: true,
    testScript: "test",
    extraNoGoPaths: [],
  },
  {
    id: "juice-shop",
    repo: "Harsh-bugs4ever/juice-shop",
    defaultBranch: "master",
    sonarProjectKey: "Harsh-bugs4ever_juice-shop",
    autoMerge: false,
    install: false,
    testScript: null,
    extraNoGoPaths: [],
  },
];

describe("parseEnvFile", () => {
  it("parses KEY=VALUE with comments, export and quotes", () => {
    const parsed = parseEnvFile(
      [
        "# comment",
        "",
        "PLAIN=value",
        "export EXPORTED=exported-value",
        "QUOTED=\"quoted value\"",
        "SINGLE='single value'",
        "WITH_EQUALS=a=b=c",
        "MALFORMED",
        "=missing-key",
      ].join("\r\n"),
    );
    expect(parsed).toEqual({
      PLAIN: "value",
      EXPORTED: "exported-value",
      QUOTED: "quoted value",
      SINGLE: "single value",
      WITH_EQUALS: "a=b=c",
    });
  });
});

describe("loadConfig", () => {
  it("loads .env fixture values, overrides with env and validates targets", () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-config-"));
    writeConfig(tmp, { targets });
    const envFile = join(tmp, "fixture.env");
    writeFileSync(
      envFile,
      [
        "SONAR_TOKEN=file-sonar",
        "GITHUB_TOKEN=file-github",
        "DEEPSEEK_API_KEY=file-deepseek",
        "TRON_MODEL=deepseek:deepseek-chat",
      ].join("\n"),
      "utf8",
    );

    const config = loadConfig({ cwd: tmp, envFile, env: { SONAR_TOKEN: "env-sonar" } });
    expect(config).toEqual({
      sonarToken: "env-sonar",
      githubToken: "file-github",
      deepseekKey: "file-deepseek",
      model: "deepseek:deepseek-chat",
      reportRepo: "Harsh-bugs4ever/Tron",
      targets,
    });
  });

  it("accepts object-map targets and defaults the model", () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-config-"));
    writeConfig(tmp, {
      targets: {
        ufo: {
          repo: targets[0]!.repo,
          defaultBranch: "main",
          sonarProjectKey: "Harsh-bugs4ever_ufo",
          autoMerge: true,
        },
      },
    });
    const config = loadConfig({
      cwd: tmp,
      envFile: null,
      env: {
        SONAR_TOKEN: "s",
        GITHUB_TOKEN: "g",
        DEEPSEEK_API_KEY: "d",
      },
    });
    expect(config.model).toBe("deepseek:deepseek-flash");
    expect(config.targets).toEqual([targets[0]]);
  });

  it("names a single missing token and never includes present secret values", () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-config-"));
    writeConfig(tmp, { targets });
    expect(() =>
      loadConfig({
        cwd: tmp,
        envFile: null,
        env: {
          SONAR_TOKEN: "super-secret-sonar",
          GITHUB_TOKEN: "super-secret-github",
        },
      }),
    ).toThrow(/DEEPSEEK_API_KEY/);
    try {
      loadConfig({
        cwd: tmp,
        envFile: null,
        env: { GITHUB_TOKEN: "super-secret-github" },
      });
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain("SONAR_TOKEN");
      expect(message).toContain("DEEPSEEK_API_KEY");
      expect(message).not.toContain("super-secret-github");
    }
  });

  it("reads the default .env path when envFile is omitted", () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-config-"));
    writeConfig(tmp, { targets });
    writeFileSync(
      join(tmp, ".env"),
      ["SONAR_TOKEN=a", "GITHUB_TOKEN=b", "DEEPSEEK_API_KEY=c"].join("\n"),
      "utf8",
    );
    const config = loadConfig({ cwd: tmp, env: {} });
    expect(config.sonarToken).toBe("a");
    expect(config.targets).toHaveLength(2);
  });

  it("accepts a top-level target array and a configFile override", () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-config-"));
    const custom = join(tmp, "custom-targets.json");
    writeFileSync(custom, JSON.stringify(targets), "utf8");
    const config = loadConfig({
      cwd: tmp,
      envFile: null,
      configFile: custom,
      env: { SONAR_TOKEN: "s", GITHUB_TOKEN: "g", DEEPSEEK_API_KEY: "d" },
    });
    expect(config.targets).toEqual(targets);
  });

  it("validates install and testScript fields", () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-config-"));
    writeConfig(tmp, {
      targets: [{ ...targets[1], install: false, testScript: null }],
    });
    const loaded = loadTargets(tmp);
    expect(loaded[0]).toMatchObject({ install: false, testScript: null });

    writeConfig(tmp, { targets: [{ ...targets[0], install: "yes" }] });
    expect(() => loadTargets(tmp)).toThrow(/Invalid tron\.config\.json/);

    writeConfig(tmp, { targets: [{ ...targets[0], testScript: 42 }] });
    expect(() => loadTargets(tmp)).toThrow(/Invalid tron\.config\.json/);

    writeConfig(tmp, { targets: [{ ...targets[0], testScript: "" }] });
    expect(() => loadTargets(tmp)).toThrow(/Invalid tron\.config\.json/);
  });

  it("defaults extraNoGoPaths to [] when omitted and accepts configured patterns", () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-config-"));
    const withoutField = targets.map((target) => ({
      id: target.id,
      repo: target.repo,
      defaultBranch: target.defaultBranch,
      sonarProjectKey: target.sonarProjectKey,
      autoMerge: target.autoMerge,
      install: target.install,
      testScript: target.testScript,
    }));
    writeConfig(tmp, { targets: withoutField });
    const defaulted = loadTargets(tmp);
    expect(defaulted.map((target) => target.extraNoGoPaths)).toEqual([[], []]);

    writeConfig(tmp, {
      targets: [
        { ...withoutField[0]!, extraNoGoPaths: ["data/static/codefixes/**"] },
        withoutField[1]!,
      ],
    });
    const configured = loadTargets(tmp);
    expect(configured[0]?.extraNoGoPaths).toEqual(["data/static/codefixes/**"]);
    expect(configured[1]?.extraNoGoPaths).toEqual([]);

    writeConfig(tmp, { targets: [{ ...withoutField[0]!, extraNoGoPaths: [""] }] });
    expect(() => loadTargets(tmp)).toThrow(/Invalid tron\.config\.json/);
  });

  it("supports a cwd string and reports config errors", () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-config-"));
    expect(() => loadTargets(tmp)).toThrow(/tron\.config\.json/);
    writeFileSync(join(tmp, "tron.config.json"), "{not json", "utf8");
    expect(() => loadTargets(tmp)).toThrow(/Invalid JSON/);
    writeFileSync(join(tmp, "tron.config.json"), JSON.stringify({ targets: [{ id: "x" }] }), "utf8");
    expect(() => loadTargets(tmp)).toThrow(/Invalid tron\.config\.json/);
  });
});
