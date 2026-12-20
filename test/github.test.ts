import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { minimalEnv, run } from "../src/tools/exec.js";
import {
  addLabels,
  checkRuns,
  commentOnce,
  createIssue,
  createPr,
  findByMarker,
  getPr,
  mergePr,
  pushBranch,
  updateIssueBody,
  type GitHubConfig,
} from "../src/tools/github.js";

let tmp: string | undefined;

afterEach(() => {
  if (tmp !== undefined) {
    rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  }
});

function loadFixture<T>(name: string): T {
  const path = fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function configWithFetch(
  handler: (url: URL, init: RequestInit) => Response | Promise<Response>,
): GitHubConfig & { fetchMock: ReturnType<typeof vi.fn> } {
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
    handler(new URL(String(input)), init ?? {}),
  );
  return {
    token: "gh-test-token",
    fetch: fetchMock as unknown as typeof fetch,
    fetchMock,
  };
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

describe("github find/create idempotency", () => {
  it("finds items by marker with the required query and headers", async () => {
    const fixture = loadFixture("github-search-pr.json");
    const calls: Array<{ url: URL; init: RequestInit }> = [];
    const config = configWithFetch((url, init) => {
      calls.push({ url, init });
      return jsonResponse(fixture);
    });

    const found = await findByMarker(config, "Harsh-bugs4ever/ufo", "pr", "tron-job:abc123");
    expect(found).toEqual({
      number: 17,
      state: "open",
      url: "https://github.com/Harsh-bugs4ever/ufo/pull/17",
    });
    expect(calls[0]?.url.pathname).toBe("/search/issues");
    expect(calls[0]?.url.searchParams.get("q")).toBe(
      'repo:Harsh-bugs4ever/ufo "tron-job:abc123" in:body type:pr',
    );
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer gh-test-token");
    expect(headers.Accept).toBe("application/vnd.github+json");
    expect(headers["X-GitHub-Api-Version"]).toBe("2022-11-28");

    const emptyConfig = configWithFetch(() => jsonResponse(loadFixture("github-search-empty.json")));
    expect(await findByMarker(emptyConfig, "Harsh-bugs4ever/ufo", "issue", "tron-job:x")).toBeNull();
  });

  it("returns an existing issue via the tron list and PR via head lookup", async () => {
    const issueFixture = loadFixture("github-repo-issues-tron.json");
    const issueConfig = configWithFetch((url) => {
      expect(url.pathname).toBe("/repos/Harsh-bugs4ever/ufo/issues");
      expect(url.searchParams.get("labels")).toBe("tron");
      expect(url.searchParams.get("state")).toBe("all");
      expect(url.searchParams.get("per_page")).toBe("100");
      expect(url.searchParams.get("page")).toBe("1");
      return jsonResponse(issueFixture);
    });
    const existingIssue = await createIssue(issueConfig, "Harsh-bugs4ever/ufo", {
      title: "Bug",
      body: "Details\n<!-- tron-job:abc123 -->",
      labels: ["security"],
    });
    expect(existingIssue.number).toBe(21);
    expect(issueConfig.fetchMock).toHaveBeenCalledTimes(1);

    const prFixture = loadFixture("github-pulls-by-head.json");
    const prConfig = configWithFetch((url) => {
      expect(url.pathname).toBe("/repos/Harsh-bugs4ever/ufo/pulls");
      expect(url.searchParams.get("head")).toBe("Harsh-bugs4ever:tron/fix-1");
      expect(url.searchParams.get("base")).toBe("main");
      expect(url.searchParams.get("state")).toBe("all");
      return jsonResponse(prFixture);
    });
    const existingPr = await createPr(prConfig, "Harsh-bugs4ever/ufo", {
      head: "tron/fix-1",
      base: "main",
      title: "Fix",
      body: "Body\n<!-- tron-report:2026-12-21 -->",
    });
    expect(existingPr.number).toBe(23);
    expect(prConfig.fetchMock).toHaveBeenCalledTimes(1);
  });

  it("falls back to search for an existing issue after the tron list", async () => {
    const searchFixture = loadFixture("github-search-issue.json");
    const config = configWithFetch((url) => {
      if (url.pathname === "/repos/Harsh-bugs4ever/ufo/issues") {
        return jsonResponse(loadFixture("github-repo-issues-empty.json"));
      }
      expect(url.pathname).toBe("/search/issues");
      return jsonResponse(searchFixture);
    });
    const existing = await createIssue(config, "Harsh-bugs4ever/ufo", {
      title: "Bug",
      body: "Details\n<!-- tron-job:abc123 -->",
      labels: ["security"],
    });
    expect(existing.number).toBe(21);
    expect(config.fetchMock).toHaveBeenCalledTimes(2);
  });

  it("creates issue and PR when no match exists and always labels issues tron", async () => {
    const createdIssue = loadFixture("github-issue-created.json");
    const issueConfig = configWithFetch((url, init) => {
      if (init.method === "GET") {
        if (url.pathname === "/repos/Harsh-bugs4ever/ufo/issues") {
          return jsonResponse(loadFixture("github-repo-issues-empty.json"));
        }
        expect(url.pathname).toBe("/search/issues");
        return jsonResponse(loadFixture("github-search-empty.json"));
      }
      expect(init.method).toBe("POST");
      expect(url.pathname).toBe("/repos/Harsh-bugs4ever/ufo/issues");
      expect(JSON.parse(String(init.body))).toEqual({
        title: "Bug",
        body: "Details\n<!-- tron-job:newjob -->",
        labels: ["tron", "security"],
      });
      return jsonResponse(createdIssue);
    });
    const issue = await createIssue(issueConfig, "Harsh-bugs4ever/ufo", {
      title: "Bug",
      body: "Details\n<!-- tron-job:newjob -->",
      labels: ["security"],
    });
    expect(issue.number).toBe(22);
    expect(issueConfig.fetchMock).toHaveBeenCalledTimes(3);

    const createdPr = loadFixture("github-pr-created.json");
    const prConfig = configWithFetch((url, init) => {
      if (init.method === "GET") {
        if (url.pathname === "/repos/Harsh-bugs4ever/ufo/pulls") {
          return jsonResponse([]);
        }
        return jsonResponse(loadFixture("github-search-empty.json"));
      }
      expect(url.pathname).toBe("/repos/Harsh-bugs4ever/ufo/pulls");
      expect(JSON.parse(String(init.body))).toEqual({
        head: "tron/fix-1",
        base: "main",
        title: "Fix",
        body: "Body\n<!-- onboard-ufo -->",
      });
      return jsonResponse(createdPr);
    });
    const pr = await createPr(prConfig, "Harsh-bugs4ever/ufo", {
      head: "tron/fix-1",
      base: "main",
      title: "Fix",
      body: "Body\n<!-- onboard-ufo -->",
    });
    expect(pr.number).toBe(23);
    expect(prConfig.fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not depend on the search index for duplicate creates", async () => {
    let issueCreated = false;
    const issueConfig = configWithFetch((url, init) => {
      if (init.method === "POST") {
        expect(url.pathname).toBe("/repos/Harsh-bugs4ever/ufo/issues");
        issueCreated = true;
        return jsonResponse(loadFixture("github-issue-created.json"));
      }
      if (url.pathname === "/repos/Harsh-bugs4ever/ufo/issues") {
        return jsonResponse(
          issueCreated
            ? [
                {
                  number: 22,
                  state: "open",
                  html_url: "https://github.com/Harsh-bugs4ever/ufo/issues/22",
                  body: "Details\n<!-- tron-job:dup -->",
                },
              ]
            : loadFixture("github-repo-issues-empty.json"),
        );
      }
      expect(url.pathname).toBe("/search/issues");
      return jsonResponse(loadFixture("github-search-empty.json"));
    });
    const issueInput = {
      title: "Bug",
      body: "Details\n<!-- tron-job:dup -->",
      labels: ["security"],
    };
    const issueFirst = await createIssue(issueConfig, "Harsh-bugs4ever/ufo", issueInput);
    const issueSecond = await createIssue(issueConfig, "Harsh-bugs4ever/ufo", issueInput);
    expect(issueSecond.number).toBe(issueFirst.number);
    const issuePosts = issueConfig.fetchMock.mock.calls.filter(
      (call) => (call[1] as RequestInit | undefined)?.method === "POST",
    );
    expect(issuePosts).toHaveLength(1);

    let prCreated = false;
    const prConfig = configWithFetch((url, init) => {
      if (url.pathname === "/repos/Harsh-bugs4ever/ufo/pulls" && init.method === "GET") {
        return jsonResponse(
          prCreated ? loadFixture("github-pulls-by-head.json") : [],
        );
      }
      if (url.pathname === "/repos/Harsh-bugs4ever/ufo/pulls" && init.method === "POST") {
        prCreated = true;
        return jsonResponse(loadFixture("github-pr-created.json"));
      }
      expect(url.pathname).toBe("/search/issues");
      return jsonResponse(loadFixture("github-search-empty.json"));
    });
    const prInput = {
      head: "tron/fix-1",
      base: "main",
      title: "Fix",
      body: "Body\n<!-- tron-job:dup -->",
    };
    const prFirst = await createPr(prConfig, "Harsh-bugs4ever/ufo", prInput);
    const prSecond = await createPr(prConfig, "Harsh-bugs4ever/ufo", prInput);
    expect(prSecond.number).toBe(prFirst.number);
    const prPosts = prConfig.fetchMock.mock.calls.filter(
      (call) => (call[1] as RequestInit | undefined)?.method === "POST",
    );
    expect(prPosts).toHaveLength(1);
  });

  it("recovers from a 422 already-exists PR create by looking up the head", async () => {
    let headLookups = 0;
    let posts = 0;
    const config = configWithFetch((url, init) => {
      if (url.pathname === "/repos/Harsh-bugs4ever/ufo/pulls" && init.method === "GET") {
        headLookups += 1;
        return jsonResponse(
          headLookups === 1 ? [] : loadFixture("github-pulls-by-head.json"),
        );
      }
      if (url.pathname === "/repos/Harsh-bugs4ever/ufo/pulls" && init.method === "POST") {
        posts += 1;
        return new Response("already exists", { status: 422, statusText: "Unprocessable Entity" });
      }
      return jsonResponse(loadFixture("github-search-empty.json"));
    });
    const pr = await createPr(config, "Harsh-bugs4ever/ufo", {
      head: "tron/fix-1",
      base: "main",
      title: "Fix",
      body: "Body\n<!-- tron-job:exists -->",
    });
    expect(pr.number).toBe(23);
    expect(posts).toBe(1);
    expect(headLookups).toBe(2);
  });

  it("follows issue listing pagination and skips pull requests", async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      number: index + 1,
      state: "open",
      html_url: `https://github.com/Harsh-bugs4ever/ufo/issues/${index + 1}`,
      body: index === 0 ? "<!-- tron-job:other -->" : "no marker",
      ...(index === 1 ? { pull_request: { url: "https://api.github.com/repos/x/y/pulls/2" } } : {}),
    }));
    const secondPage = [
      {
        number: 200,
        state: "open",
        html_url: "https://github.com/Harsh-bugs4ever/ufo/issues/200",
        body: "Found\n<!-- tron-job:page2 -->",
      },
    ];
    const pages: string[] = [];
    const config = configWithFetch((url) => {
      const page = url.searchParams.get("page") ?? "1";
      pages.push(page);
      return jsonResponse(page === "1" ? firstPage : secondPage);
    });
    const result = await createIssue(config, "Harsh-bugs4ever/ufo", {
      title: "Found",
      body: "Found\n<!-- tron-job:page2 -->",
      labels: [],
    });
    expect(result.number).toBe(200);
    expect(pages).toEqual(["1", "2"]);
  });
});

describe("github comments, labels and checks", () => {
  it("comments once and skips when the marker already exists", async () => {
    const markerConfig = configWithFetch(() => jsonResponse(loadFixture("github-comments-marker.json")));
    const skipped = await commentOnce(markerConfig, "Harsh-bugs4ever/ufo", 17, "New", "tron-job:abc123");
    expect(skipped).toEqual({ posted: false });
    expect(markerConfig.fetchMock).toHaveBeenCalledTimes(1);

    const config = configWithFetch((url, init) => {
      if (init.method === "GET") {
        expect(url.pathname).toBe("/repos/Harsh-bugs4ever/ufo/issues/17/comments");
        return jsonResponse(loadFixture("github-comments-empty.json"));
      }
      expect(url.pathname).toBe("/repos/Harsh-bugs4ever/ufo/issues/17/comments");
      expect(JSON.parse(String(init.body))).toEqual({ body: "New comment" });
      return jsonResponse(loadFixture("github-comment-created.json"));
    });
    const posted = await commentOnce(config, "Harsh-bugs4ever/ufo", 17, "New comment", "tron-job:abc123");
    expect(posted).toEqual({
      posted: true,
      id: 5,
      url: "https://github.com/Harsh-bugs4ever/ufo/issues/17#issuecomment-5",
    });
  });

  it("adds labels and updates issue bodies", async () => {
    const calls: Array<{ url: URL; init: RequestInit }> = [];
    const config = configWithFetch((url, init) => {
      calls.push({ url, init });
      return jsonResponse({});
    });
    await addLabels(config, "Harsh-bugs4ever/ufo", 17, ["tron-ready"]);
    expect(calls[0]?.url.pathname).toBe("/repos/Harsh-bugs4ever/ufo/issues/17/labels");
    expect(calls[0]?.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ labels: ["tron-ready"] });

    await updateIssueBody(config, "Harsh-bugs4ever/ufo", 17, "updated body");
    expect(calls[1]?.url.pathname).toBe("/repos/Harsh-bugs4ever/ufo/issues/17");
    expect(calls[1]?.init.method).toBe("PATCH");
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({ body: "updated body" });
  });

  it("maps check-runs to green, red, pending and none", async () => {
    const cases: Array<[string, string]> = [
      ["github-check-runs-empty.json", "none"],
      ["github-check-runs-green.json", "green"],
      ["github-check-runs-red.json", "red"],
      ["github-check-runs-pending.json", "pending"],
    ];
    for (const [fixtureName, expected] of cases) {
      const fixture = loadFixture(fixtureName);
      const config = configWithFetch((url) => {
        expect(url.pathname).toBe("/repos/Harsh-bugs4ever/ufo/commits/abc123/check-runs");
        return jsonResponse(fixture);
      });
      expect(await checkRuns(config, "Harsh-bugs4ever/ufo", "abc123")).toBe(expected);
    }
  });
});

describe("github PR merge and push", () => {
  it("gets PR info", async () => {
    const fixture = loadFixture("github-pr-open.json");
    const config = configWithFetch((url) => {
      expect(url.pathname).toBe("/repos/Harsh-bugs4ever/ufo/pulls/23");
      return jsonResponse(fixture);
    });
    expect(await getPr(config, "Harsh-bugs4ever/ufo", 23)).toEqual({
      state: "open",
      merged: false,
      headSha: "abc123",
      mergeable: true,
    });
  });

  it("refuses to merge unless the quality gate is OK", async () => {
    for (const status of ["ERROR", "WARN", "NONE", "TIMEOUT"] as const) {
      const config = configWithFetch(() => {
        throw new Error("fetch should not be called for a non-OK gate");
      });
      await expect(
        mergePr(config, "Harsh-bugs4ever/ufo", 23, "abc123", { status }),
      ).rejects.toThrow(/Refusing to merge PR #23/);
      expect(config.fetchMock).not.toHaveBeenCalled();
    }
  });

  it("squash merges with sha guard and handles already-merged PRs", async () => {
    const calls: Array<{ url: URL; init: RequestInit }> = [];
    const config = configWithFetch((url, init) => {
      calls.push({ url, init });
      if (init.method === "GET") {
        return jsonResponse(loadFixture("github-pr-open.json"));
      }
      expect(url.pathname).toBe("/repos/Harsh-bugs4ever/ufo/pulls/23/merge");
      expect(init.method).toBe("PUT");
      expect(JSON.parse(String(init.body))).toEqual({ merge_method: "squash", sha: "abc123" });
      return jsonResponse(loadFixture("github-merge-success.json"));
    });
    const merged = await mergePr(config, "Harsh-bugs4ever/ufo", 23, "abc123", {
      status: "OK",
      failing: [],
    });
    expect(merged).toEqual({ merged: true });
    expect(calls).toHaveLength(2);

    const alreadyConfig = configWithFetch((url, init) => {
      expect(init.method).toBe("GET");
      expect(url.pathname).toBe("/repos/Harsh-bugs4ever/ufo/pulls/23");
      return jsonResponse(loadFixture("github-pr-merged.json"));
    });
    const already = await mergePr(alreadyConfig, "Harsh-bugs4ever/ufo", 23, "abc123", {
      status: "OK",
      failing: [],
    });
    expect(already).toEqual({ merged: true });
    expect(alreadyConfig.fetchMock).toHaveBeenCalledTimes(1);
  });

  it("pushes a branch with a temporary extraheader and never stores or leaks the token", async () => {
    tmp = mkdtempSync(join(tmpdir(), "tron-gh-"));
    const remotes = join(tmp, "remotes");
    const bare = join(remotes, "owner", "repo.git");
    mkdirSync(dirname(bare), { recursive: true });
    await git(tmp, ["init", "--bare", bare]);
    await git(bare, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    const ws = join(tmp, "ws");
    await git(tmp, ["init", ws]);
    writeFileSync(join(ws, "file.txt"), "hello\n");
    await git(ws, ["add", "."]);
    await git(ws, [
      "-c",
      "user.name=Tron",
      "-c",
      "user.email=tron@users.noreply.github.com",
      "commit",
      "-m",
      "init",
    ]);
    await git(ws, ["checkout", "-b", "tron/fix-1"]);

    const token = "ghp_super_secret_token_123";
    const config: GitHubConfig = { token, gitBaseUrl: pathToFileURL(remotes).href };
    await pushBranch(config, ws, "tron/fix-1", "owner/repo");

    const pushedSha = await git(tmp, ["--git-dir", bare, "rev-parse", "refs/heads/tron/fix-1"]);
    const localSha = await git(ws, ["rev-parse", "HEAD"]);
    expect(pushedSha).toBe(localSha);
    expect(await git(ws, ["remote", "-v"])).toBe("");
    const gitConfig = readFileSync(join(ws, ".git", "config"), "utf8");
    const basic = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
    expect(gitConfig).not.toContain(token);
    expect(gitConfig).not.toContain(basic);
    expect(gitConfig).not.toContain("extraheader");
    expect(gitConfig).not.toContain("AUTHORIZATION");

    const failingConfig: GitHubConfig = {
      token,
      gitBaseUrl: pathToFileURL(join(tmp, "missing")).href,
    };
    try {
      await pushBranch(failingConfig, ws, "tron/fix-1", "owner/repo");
      throw new Error("expected push to fail");
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain("git push failed");
      expect(message).not.toContain(token);
      expect(message).not.toContain(basic);
      expect(message).not.toContain("x-access-token");
    }
  });
});
