import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createReadOnlyTools } from "../src/tools/index.js";

function loadFixture<T>(name: string): T {
  const path = fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Omega read-only tools", () => {
  it("exports four read-only tools with clear schemas and executes them", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.hostname === "sonarcloud.io") {
        if (url.pathname.endsWith("/issues/search")) {
          return jsonResponse(
            url.searchParams.get("p") === "1"
              ? loadFixture("sonar-issues-page1.json")
              : loadFixture("sonar-issues-page2.json"),
          );
        }
        if (url.pathname.endsWith("/qualitygates/project_status")) {
          return jsonResponse(loadFixture("sonar-gate-error.json"));
        }
      }
      if (url.hostname === "api.github.com") {
        if (url.pathname === "/search/issues") {
          return jsonResponse(loadFixture("github-search-issue.json"));
        }
        if (url.pathname.endsWith("/check-runs")) {
          return jsonResponse(loadFixture("github-check-runs-green.json"));
        }
      }
      throw new Error(`unexpected URL ${url.toString()}`);
    });

    const tools = createReadOnlyTools({
      sonar: { token: "sonar-token", fetch: fetchMock as unknown as typeof fetch },
      github: { token: "github-token", fetch: fetchMock as unknown as typeof fetch },
    });
    expect(tools.map((item) => item.name)).toEqual([
      "sonar_list_security_issues",
      "sonar_gate_status",
      "github_find_by_marker",
      "github_check_runs",
    ]);
    for (const item of tools) {
      expect(item.description.length).toBeGreaterThan(20);
      expect(item.inputSchema.type).toBe("object");
      expect(item.annotations?.readOnly).toBe(true);
    }

    const listTool = tools[0]!;
    const findings = (await listTool.execute({ projectKey: "proj" }, {} as never)) as unknown as unknown[];
    expect(findings).toHaveLength(2);
    const listWithPull = (await listTool.execute(
      { projectKey: "proj", pullRequest: "17" },
      {} as never,
    )) as unknown as unknown[];
    expect(listWithPull).toHaveLength(2);
    const listWithBranch = (await listTool.execute(
      { projectKey: "proj", branch: "main" },
      {} as never,
    )) as unknown as unknown[];
    expect(listWithBranch).toHaveLength(2);

    const gateTool = tools[1]!;
    const gate = (await gateTool.execute(
      { projectKey: "proj", pullRequest: "17" },
      {} as never,
    )) as unknown as { status: string; failing: string[] };
    expect(gate).toEqual({ status: "ERROR", failing: ["new_coverage actual 77.1, needs 80"] });
    const gateWithBranch = (await gateTool.execute(
      { projectKey: "proj", branch: "main" },
      {} as never,
    )) as unknown as { status: string };
    expect(gateWithBranch.status).toBe("ERROR");
    const gateBare = (await gateTool.execute({ projectKey: "proj" }, {} as never)) as unknown as {
      status: string;
    };
    expect(gateBare.status).toBe("ERROR");

    const findTool = tools[2]!;
    const found = (await findTool.execute(
      { repo: "Harsh-bugs4ever/ufo", kind: "issue", marker: "tron-job:abc123" },
      {} as never,
    )) as unknown as { number: number };
    expect(found.number).toBe(21);

    const checkTool = tools[3]!;
    expect(await checkTool.execute({ repo: "Harsh-bugs4ever/ufo", sha: "abc123" }, {} as never)).toBe(
      "green",
    );
  });
});
