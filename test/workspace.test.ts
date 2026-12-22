import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Target } from "../src/types.js";
import { minimalEnv, run } from "../src/tools/exec.js";
import {
  checkoutJobBranch,
  commitAll,
  commitFiles,
  defaultWorkspaceRoot,
  diffStats,
  ensureWorkspace,
  resetToDefault,
} from "../src/tools/workspace.js";

let tmp: string | undefined;
let bare: string;
let seed: string;

const target: Target = {
  id: "ufo",
  repo: "Harsh-bugs4ever/ufo",
  defaultBranch: "main",
  sonarProjectKey: "Harsh-bugs4ever_ufo",
  autoMerge: false,
};

function readText(path: string): string {
  return readFileSync(path, "utf8").replace(/\r\n/g, "\n");
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const result = await run("git", args, {
    cwd,
    env: minimalEnv(),
    timeoutMs: 30000,
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}${result.stdout}`);
  }
  return result.stdout.trim();
}

async function setup(): Promise<void> {
  tmp = mkdtempSync(join(tmpdir(), "tron-ws-"));
  bare = join(tmp, "origin.git");
  seed = join(tmp, "seed");
  await git(tmp, ["init", "--bare", bare]);
  await git(bare, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  await git(tmp, ["clone", bare, seed]);
  writeFileSync(join(seed, "app.txt"), "line1\nline2\n");
  await git(seed, ["add", "."]);
  await git(seed, [
    "-c",
    "user.name=Seed",
    "-c",
    "user.email=seed@example.com",
    "commit",
    "-m",
    "init",
  ]);
  await git(seed, ["push", "origin", "main"]);
}

async function cloneWs(): Promise<string> {
  const ws = join(tmp!, "work");
  await git(tmp!, ["clone", bare, ws]);
  return ws;
}

afterEach(() => {
  if (tmp !== undefined) {
    rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  }
});

describe("ensureWorkspace", () => {
  it("clones into workspaces/<id> and fetches on later calls", async () => {
    await setup();
    const root = join(tmp!, "workspaces");
    const ws = await ensureWorkspace(target, { root, remoteUrl: bare });
    expect(ws).toBe(join(root, "ufo"));
    expect(readText(join(ws, "app.txt"))).toBe("line1\nline2\n");

    writeFileSync(join(seed, "app.txt"), "line1\nline2\nline3\n");
    await git(seed, ["add", "."]);
    await git(seed, [
      "-c",
      "user.name=Seed",
      "-c",
      "user.email=seed@example.com",
      "commit",
      "-m",
      "second",
    ]);
    await git(seed, ["push", "origin", "main"]);

    await ensureWorkspace(target, { root, remoteUrl: bare });
    expect(await git(ws, ["rev-parse", "origin/main"])).toBe(await git(bare, ["rev-parse", "main"]));
  });

  it("clones with core.autocrlf false and core.eol lf in local config", async () => {
    await setup();
    const root = join(tmp!, "workspaces");
    const ws = await ensureWorkspace(target, { root, remoteUrl: bare });
    expect(await git(ws, ["config", "--local", "--get", "core.autocrlf"])).toBe("false");
    expect(await git(ws, ["config", "--local", "--get", "core.eol"])).toBe("lf");
  });

  it("deletes and re-clones an existing workspace whose local core.autocrlf is not false", async () => {
    await setup();
    const root = join(tmp!, "workspaces");
    const ws = await ensureWorkspace(target, { root, remoteUrl: bare });
    writeFileSync(join(ws, "marker.txt"), "keep me\n");
    await git(ws, ["config", "core.autocrlf", "true"]);
    const log = vi.fn();

    await ensureWorkspace(target, { root, remoteUrl: bare, log });

    expect(existsSync(join(ws, "marker.txt"))).toBe(false);
    expect(await git(ws, ["config", "--local", "--get", "core.autocrlf"])).toBe("false");
    expect(await git(ws, ["config", "--local", "--get", "core.eol"])).toBe("lf");
    expect(log).toHaveBeenCalledWith(
      "NightShift",
      null,
      "workspace.recloned",
      expect.objectContaining({ targetId: "ufo", previousAutocrlf: "true" }),
    );

    writeFileSync(join(ws, "marker2.txt"), "keep me too\n");
    await git(ws, ["config", "--local", "--unset", "core.autocrlf"]);
    const unsetLog = vi.fn();
    await ensureWorkspace(target, { root, remoteUrl: bare, log: unsetLog });
    expect(existsSync(join(ws, "marker2.txt"))).toBe(false);
    expect(unsetLog).toHaveBeenCalledWith(
      "NightShift",
      null,
      "workspace.recloned",
      expect.objectContaining({ targetId: "ufo", previousAutocrlf: null }),
    );
  });

  it("uses ../tron-workspaces as default root and honors TRON_WORKSPACES", async () => {
    await setup();
    const previousEnv = process.env.TRON_WORKSPACES;
    const previousCwd = process.cwd();
    try {
      delete process.env.TRON_WORKSPACES;
      const child = join(tmp!, "Tron");
      mkdirSync(child, { recursive: true });
      process.chdir(child);
      const ws = await ensureWorkspace(target, { remoteUrl: bare });
      expect(ws).toBe(join(tmp!, "tron-workspaces", "ufo"));
      expect(await git(ws, ["config", "--local", "--get", "core.autocrlf"])).toBe("false");

      const envRoot = join(tmp!, "env-workspaces");
      process.env.TRON_WORKSPACES = envRoot;
      const ws2 = await ensureWorkspace({ ...target, id: "ufo-env" }, { remoteUrl: bare });
      expect(ws2).toBe(join(envRoot, "ufo-env"));
    } finally {
      process.chdir(previousCwd);
      if (previousEnv === undefined) {
        delete process.env.TRON_WORKSPACES;
      } else {
        process.env.TRON_WORKSPACES = previousEnv;
      }
    }
  });

  it("resolves defaultWorkspaceRoot from env or the sibling tron-workspaces folder", () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-ws-root-"));
    const root = join(tmp, "repo");
    expect(defaultWorkspaceRoot({}, root)).toBe(resolve(root, "..", "tron-workspaces"));
    expect(defaultWorkspaceRoot({ TRON_WORKSPACES: "  " }, root)).toBe(
      resolve(root, "..", "tron-workspaces"),
    );
    expect(defaultWorkspaceRoot({ TRON_WORKSPACES: "custom-ws" }, root)).toBe(
      resolve(root, "custom-ws"),
    );
    const abs = join(root, "absolute-ws");
    expect(defaultWorkspaceRoot({ TRON_WORKSPACES: abs }, root)).toBe(resolve(abs));
  });

  it("resolves a relative root into an absolute workspace path without nesting", async () => {
    await setup();
    const previousCwd = process.cwd();
    process.chdir(tmp!);
    try {
      const ws = await ensureWorkspace(target, { root: "workspaces", remoteUrl: bare });
      expect(ws).toBe(join(tmp!, "workspaces", "ufo"));
      expect(existsSync(join(tmp!, "workspaces", "ufo", ".git"))).toBe(true);
      expect(existsSync(join(tmp!, "workspaces", "workspaces"))).toBe(false);
    } finally {
      process.chdir(previousCwd);
    }
  });
});

describe("resetToDefault", () => {
  it("resets the workspace to origin/default and preserves node_modules", async () => {
    await setup();
    const ws = await cloneWs();
    await checkoutJobBranch(ws, "tron/fix-1", "main");
    writeFileSync(join(ws, "app.txt"), "changed\n");
    await commitAll(ws, "job change");
    writeFileSync(join(ws, "untracked.txt"), "junk\n");
    mkdirSync(join(ws, "node_modules"), { recursive: true });
    writeFileSync(join(ws, "node_modules", "keep.txt"), "keep\n");

    await resetToDefault(ws, "main");
    expect(await git(ws, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
    expect(readText(join(ws, "app.txt"))).toBe("line1\nline2\n");
    expect(existsSync(join(ws, "untracked.txt"))).toBe(false);
    expect(readFileSync(join(ws, "node_modules", "keep.txt"), "utf8")).toBe("keep\n");
  });

  it("requires a default branch", async () => {
    await setup();
    const ws = await cloneWs();
    await expect(resetToDefault(ws, "")).rejects.toThrow("defaultBranch is required");
  });
});

describe("checkoutJobBranch", () => {
  it("creates a new branch from origin/default and reuses an existing remote branch", async () => {
    await setup();
    const ws = await cloneWs();
    await checkoutJobBranch(ws, "tron/fix-1", "main");
    expect(await git(ws, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("tron/fix-1");
    expect(await git(ws, ["rev-parse", "HEAD"])).toBe(await git(ws, ["rev-parse", "origin/main"]));

    writeFileSync(join(ws, "app.txt"), "changed\n");
    await commitAll(ws, "job commit");
    const jobCommit = await git(ws, ["rev-parse", "HEAD"]);
    await git(ws, ["push", "origin", "tron/fix-1"]);
    await resetToDefault(ws, "main");

    await checkoutJobBranch(ws, "tron/fix-1", "main");
    expect(await git(ws, ["rev-parse", "HEAD"])).toBe(jobCommit);
    expect(readText(join(ws, "app.txt"))).toBe("changed\n");
  });

  it("refuses to use the default branch as a job branch", async () => {
    await setup();
    const ws = await cloneWs();
    await expect(checkoutJobBranch(ws, "main", "main")).rejects.toThrow(/job branch is expected/);
  });
});

describe("diffStats and commitAll", () => {
  it("counts tracked and untracked changes and commits as Tron", async () => {
    await setup();
    const ws = await cloneWs();
    writeFileSync(join(ws, "app.txt"), "x\n");
    await expect(commitAll(ws, "bad")).rejects.toThrow(/default branch/);

    await checkoutJobBranch(ws, "tron/fix-1", "main");
    writeFileSync(join(ws, "app.txt"), "line1\nline2\nline3\n");
    writeFileSync(join(ws, "new.txt"), "a\nb\n");

    const stats = await diffStats(ws);
    expect([...stats.changedFiles].sort()).toEqual(["app.txt", "new.txt"]);
    expect(stats.linesChanged).toBe(3);

    await commitAll(ws, "test commit");
    expect(await git(ws, ["log", "-1", "--format=%an <%ae>"])).toBe(
      "Tron <tron@users.noreply.github.com>",
    );
    expect(await git(ws, ["log", "-1", "--format=%s"])).toBe("test commit");
    expect(await diffStats(ws)).toEqual({ changedFiles: [], linesChanged: 0 });
  });

  it("refuses to commit on a detached HEAD", async () => {
    await setup();
    const ws = await cloneWs();
    await git(ws, ["checkout", "--detach"]);
    await expect(commitAll(ws, "detached")).rejects.toThrow("detached HEAD");
  });

  it("commitFiles commits only the named files and leaves a dirty README.md uncommitted", async () => {
    await setup();
    const ws = await cloneWs();
    await checkoutJobBranch(ws, "tron/fix-1", "main");
    writeFileSync(join(ws, "README.md"), "base\n");
    await commitAll(ws, "add readme");
    writeFileSync(join(ws, "README.md"), "dirty readme from build\n");
    writeFileSync(join(ws, "AGENTS.md"), "# AGENTS\n");
    writeFileSync(join(ws, "tron.policy.json"), "{}\n");
    writeFileSync(join(ws, "notes.txt"), "untracked\n");

    await commitFiles(ws, ["AGENTS.md", "tron.policy.json"], "docs: onboard");

    expect(await git(ws, ["log", "-1", "--format=%an <%ae>"])).toBe(
      "Tron <tron@users.noreply.github.com>",
    );
    expect(await git(ws, ["log", "-1", "--format=%s"])).toBe("docs: onboard");
    const committed = await git(ws, ["show", "--name-only", "--format=", "HEAD"]);
    expect(committed.split(/\r?\n/).filter((line) => line.length > 0).sort()).toEqual([
      "AGENTS.md",
      "tron.policy.json",
    ]);
    expect(readText(join(ws, "README.md"))).toBe("dirty readme from build\n");
    const status = await git(ws, ["status", "--porcelain"]);
    expect(status).toContain("M README.md");
    expect(status).toContain("?? notes.txt");
  });

  it("commitFiles force-adds a file listed in .git/info/exclude", async () => {
    await setup();
    const ws = await cloneWs();
    await checkoutJobBranch(ws, "tron/fix-1", "main");
    mkdirSync(join(ws, ".git", "info"), { recursive: true });
    writeFileSync(join(ws, ".git", "info", "exclude"), "AGENTS.md\n", "utf8");
    writeFileSync(join(ws, "AGENTS.md"), "# AGENTS\n", "utf8");

    await commitFiles(ws, ["AGENTS.md"], "force add agents");

    const committed = await git(ws, ["show", "--name-only", "--format=", "HEAD"]);
    expect(committed.split(/\r?\n/).filter((line) => line.length > 0)).toEqual(["AGENTS.md"]);
    const status = await git(ws, ["status", "--porcelain"]);
    expect(status).not.toContain("AGENTS.md");
  });

  it("commitFiles enforces the default branch and detached HEAD guards", async () => {
    await setup();
    const ws = await cloneWs();
    writeFileSync(join(ws, "AGENTS.md"), "# AGENTS\n");
    await expect(commitFiles(ws, ["AGENTS.md"], "bad")).rejects.toThrow(/default branch/);
    await checkoutJobBranch(ws, "tron/fix-1", "main");
    await git(ws, ["checkout", "--detach"]);
    await expect(commitFiles(ws, ["AGENTS.md"], "detached")).rejects.toThrow("detached HEAD");
  });
});
