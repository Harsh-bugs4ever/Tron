import { tool, type JsonValue, type ToolDefinition } from "@future-agi/omega-core";
import {
  findByMarker,
  checkRuns,
  type GitHubConfig,
  type MarkerResult,
} from "./github.js";
import {
  gateStatus,
  listSecurityIssues,
  type GateStatus,
  type SonarConfig,
} from "./sonar.js";

export interface ReadOnlyToolConfig {
  sonar: SonarConfig;
  github: GitHubConfig;
}

interface ListSecurityIssuesInput {
  projectKey: string;
  pullRequest?: string;
  branch?: string;
}

interface GateStatusInput {
  projectKey: string;
  pullRequest?: string;
  branch?: string;
}

interface FindByMarkerInput {
  repo: string;
  kind: "pr" | "issue";
  marker: string;
}

interface CheckRunsInput {
  repo: string;
  sha: string;
}

export function createListSecurityIssuesTool(config: SonarConfig): ToolDefinition {
  return tool({
    name: "sonar_list_security_issues",
    description:
      "Read open and confirmed SonarQube security issues for a project, optionally scoped to a pull request or branch.",
    annotations: { readOnly: true },
    inputSchema: {
      type: "object",
      properties: {
        projectKey: { type: "string", description: "SonarQube project key" },
        pullRequest: { type: "string", description: "Optional pull request id" },
        branch: { type: "string", description: "Optional branch name" },
      },
      required: ["projectKey"],
      additionalProperties: false,
    },
    execute: async (input) => {
      const args = input as unknown as ListSecurityIssuesInput;
      const findings = await listSecurityIssues(config, args.projectKey, {
        ...(args.pullRequest !== undefined ? { pullRequest: args.pullRequest } : {}),
        ...(args.branch !== undefined ? { branch: args.branch } : {}),
      });
      return findings as unknown as JsonValue;
    },
  });
}

export function createGateStatusTool(config: SonarConfig): ToolDefinition {
  return tool({
    name: "sonar_gate_status",
    description:
      "Read the SonarQube quality gate status and failing conditions for a project, pull request or branch.",
    annotations: { readOnly: true },
    inputSchema: {
      type: "object",
      properties: {
        projectKey: { type: "string", description: "SonarQube project key" },
        pullRequest: { type: "string", description: "Optional pull request id" },
        branch: { type: "string", description: "Optional branch name" },
      },
      required: ["projectKey"],
      additionalProperties: false,
    },
    execute: async (input) => {
      const args = input as unknown as GateStatusInput;
      const result = await gateStatus(config, args.projectKey, {
        ...(args.pullRequest !== undefined ? { pullRequest: args.pullRequest } : {}),
        ...(args.branch !== undefined ? { branch: args.branch } : {}),
      });
      return result as unknown as JsonValue;
    },
  });
}

export function createFindByMarkerTool(config: GitHubConfig): ToolDefinition {
  return tool({
    name: "github_find_by_marker",
    description:
      "Read GitHub to find an existing pull request or issue whose body contains the given Tron marker.",
    annotations: { readOnly: true },
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "GitHub repository as owner/name" },
        kind: { type: "string", enum: ["pr", "issue"], description: "Item kind to search" },
        marker: { type: "string", description: "Marker text such as tron-job:<id>" },
      },
      required: ["repo", "kind", "marker"],
      additionalProperties: false,
    },
    execute: async (input) => {
      const args = input as unknown as FindByMarkerInput;
      const result = await findByMarker(config, args.repo, args.kind, args.marker);
      return (result === null ? null : (result as unknown as JsonValue)) as JsonValue;
    },
  });
}

export function createCheckRunsTool(config: GitHubConfig): ToolDefinition {
  return tool({
    name: "github_check_runs",
    description:
      "Read the GitHub check-run state for a commit and return green, red, pending, or none.",
    annotations: { readOnly: true },
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "GitHub repository as owner/name" },
        sha: { type: "string", description: "Commit SHA to inspect" },
      },
      required: ["repo", "sha"],
      additionalProperties: false,
    },
    execute: async (input) => {
      const args = input as unknown as CheckRunsInput;
      return checkRuns(config, args.repo, args.sha);
    },
  });
}

export function createReadOnlyTools(config: ReadOnlyToolConfig): ToolDefinition[] {
  return [
    createListSecurityIssuesTool(config.sonar),
    createGateStatusTool(config.sonar),
    createFindByMarkerTool(config.github),
    createCheckRunsTool(config.github),
  ];
}

// Keep these type imports used by consumers of the tool factories.
export type { GateStatus, MarkerResult };
