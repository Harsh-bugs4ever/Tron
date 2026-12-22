import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunOutput,
  type AgentWorkflowStreamEvent,
  type JsonValue,
  type ToolDefinition,
} from "@future-agi/omega-core";
import {
  agentsMdCachePath,
  needsOnboarding as defaultNeedsOnboarding,
  writeAgentsMd as defaultWriteAgentsMd,
  type CartographerGitHub,
  type CartographerModel,
  type CartographerOptions,
  type NeedsOnboardingGitHub,
} from "../agents/cartographer.js";
import {
  defaultPolicy,
  extractNoGoPathsFromAgentsMd,
  writePolicy,
} from "../agents/guardrails.js";
import {
  loadProfile,
  saveProfile,
  survey as defaultSurvey,
  type SurveyOptions,
  type SurveyorLog,
} from "../agents/surveyor.js";
import type { LogFn } from "../log/index.js";
import type { Store } from "../state/store.js";
import type { Policy, Target } from "../types.js";

export type OnboardingLog = SurveyorLog;

export type OnboardingGitHub = CartographerGitHub & NeedsOnboardingGitHub;

export interface OnboardingContext {
  target: Target;
  ws: string;
  store: Store;
  github: OnboardingGitHub;
  model?: CartographerModel;
  log?: OnboardingLog;
  logger?: OnboardingLog;
  root?: string;
  surveyOptions?: Partial<SurveyOptions>;
  cartographerOptions?: Partial<CartographerOptions>;
  survey?: typeof defaultSurvey;
  writeAgentsMd?: typeof defaultWriteAgentsMd;
  needsOnboarding?: typeof defaultNeedsOnboarding;
  policyFactory?: (noGoPaths: string[]) => Policy;
}

const TARGET_SCHEMA = {
  type: "object",
  properties: { targetId: { type: "string" } },
  required: ["targetId"],
  additionalProperties: false,
};

function resolveLog(sink: OnboardingLog | undefined): LogFn {
  if (sink === undefined) {
    return () => undefined;
  }
  return typeof sink === "function" ? sink : sink.log;
}

function readTargetId(input: unknown): string | undefined {
  const value = (input as { targetId?: unknown }).targetId;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readTextIfPresent(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function profileLocation(root: string | undefined): { root?: string } {
  return root !== undefined ? { root } : {};
}

export function buildOnboardingWorkflow(ctx: OnboardingContext) {
  const log = resolveLog(ctx.log ?? ctx.logger);
  const targetId = ctx.target.id;

  const surveyTool = tool({
    name: "survey",
    description: "Run the Surveyor and persist the RepoProfile for a target.",
    inputSchema: TARGET_SCHEMA,
    execute: async (input) => {
      const requestedId = readTargetId(input) ?? targetId;
      const existing = loadProfile(requestedId, profileLocation(ctx.root));
      if (existing !== null) {
        log("Surveyor", null, "onboard.survey.reused", { targetId: requestedId });
        return existing as unknown as JsonValue;
      }
      const surveyFn = ctx.survey ?? defaultSurvey;
      const options: SurveyOptions = {
        ...(ctx.surveyOptions ?? {}),
        ...(ctx.root !== undefined ? { root: ctx.root } : {}),
      };
      if (ctx.surveyOptions?.log === undefined && ctx.surveyOptions?.logger === undefined) {
        if (ctx.log !== undefined || ctx.logger !== undefined) {
          options.log = ctx.log ?? ctx.logger;
        }
      }
      const profile = await surveyFn(ctx.target, ctx.ws, options);
      saveProfile(profile, profileLocation(ctx.root));
      return profile as unknown as JsonValue;
    },
  });

  const cartographTool = tool({
    name: "cartograph",
    description: "Write AGENTS.md and open the onboarding PR when the repo needs it.",
    inputSchema: TARGET_SCHEMA,
    execute: async () => {
      const needsFn = ctx.needsOnboarding ?? defaultNeedsOnboarding;
      const needs = await needsFn(ctx.target, ctx.ws, ctx.github);
      if (!needs) {
        log("Cartographer", null, "onboard.skipped", {
          targetId,
          reason: "already onboarded",
        });
        return { skipped: true } as unknown as JsonValue;
      }
      const profile = loadProfile(targetId, profileLocation(ctx.root));
      if (profile === null) {
        throw new Error(`Surveyor profile missing for target ${targetId}`);
      }
      const writeFn = ctx.writeAgentsMd ?? defaultWriteAgentsMd;
      const options: CartographerOptions = {
        ...(ctx.cartographerOptions ?? {}),
        github: ctx.github,
      };
      if (ctx.model !== undefined) {
        options.model = ctx.model;
      }
      if (ctx.root !== undefined) {
        options.root = ctx.root;
      }
      if (ctx.log !== undefined || ctx.logger !== undefined) {
        options.log = ctx.log ?? ctx.logger;
      }
      const result = await writeFn(ctx.target, ctx.ws, profile, options);
      return result as unknown as JsonValue;
    },
  });

  const guardrailsTool = tool({
    name: "guardrails",
    description: "Build the fix policy from the default NO-GO list and AGENTS.md.",
    inputSchema: TARGET_SCHEMA,
    execute: async () => {
      const root = ctx.root ?? process.cwd();
      const markdown =
        readTextIfPresent(agentsMdCachePath(targetId, { root })) ||
        readTextIfPresent(join(ctx.ws, "AGENTS.md"));
      const extraNoGo = extractNoGoPathsFromAgentsMd(markdown);
      const factory = ctx.policyFactory ?? ((noGo: string[]) => defaultPolicy(noGo));
      const policy = factory(extraNoGo);
      writePolicy(ctx.ws, policy);
      log("Guardrails", null, "onboard.policy", {
        targetId,
        noGoPaths: policy.noGoPaths.length,
        extraNoGoPaths: extraNoGo.length,
      });
      return policy as unknown as JsonValue;
    },
  });

  return defineWorkflow({
    id: "tron-onboarding",
    name: "Tron onboarding",
    steps: [
      inputStep("input"),
      toolStep("survey", surveyTool, { arguments: { targetId: "{{input.targetId}}" } }),
      toolStep("cartograph", cartographTool, { arguments: { targetId: "{{input.targetId}}" } }),
      toolStep("guardrails", guardrailsTool, { arguments: { targetId: "{{input.targetId}}" } }),
      outputStep("output"),
    ],
  });
}

function createRunner(
  tools: readonly ToolDefinition[],
  onEvent: (event: AgentWorkflowStreamEvent) => Promise<void>,
): AgentWorkflowRunner {
  const registry = new ToolRegistry({ validateInput: true });
  for (const definition of tools) {
    registry.register(definition);
  }
  const runtime = new OmegaRuntime({ tools: registry });
  return new AgentWorkflowRunner({ runtime, journal: false, onEvent });
}

export function onboardingCheckpointKey(target: Target | string): string {
  const targetId = typeof target === "string" ? target : target.id;
  return `onboard-${targetId}`;
}

export async function runOnboarding(
  target: Target,
  ctx: OnboardingContext,
): Promise<AgentWorkflowRunOutput> {
  const log = resolveLog(ctx.log ?? ctx.logger);
  const merged: OnboardingContext = { ...ctx, target };
  const { workflow, tools } = buildOnboardingWorkflow(merged);
  const key = onboardingCheckpointKey(target);
  const onEvent = async (event: AgentWorkflowStreamEvent): Promise<void> => {
    if (event.kind === "workflow.checkpointed" && event.checkpoint !== undefined) {
      await Promise.resolve(
        ctx.store.saveCheckpoint(key, {
          workflowRunId: event.workflowRunId,
          checkpoint: event.checkpoint,
        }),
      );
    }
  };
  const runner = createRunner(tools, onEvent);
  const saved = ctx.store.loadCheckpoint<{
    workflowRunId?: string;
    checkpoint?: AgentWorkflowCheckpoint;
  }>(key);
  const input = { input: { targetId: target.id } };
  let output: AgentWorkflowRunOutput;
  if (saved !== null) {
    const checkpoint = saved.checkpoint ?? (saved as unknown as AgentWorkflowCheckpoint);
    output = await runner.resume(workflow, input, { checkpoint });
  } else {
    output = await runner.run(workflow, input);
  }
  if (output.status !== "succeeded") {
    const failedStep =
      output.steps.find((step) => step.status === "failed") ??
      output.steps.find((step) => step.error !== undefined);
    const stepId = failedStep?.nodeId ?? "unknown";
    const message =
      failedStep?.error ??
      output.statusReason ??
      `workflow ended with status ${output.status}`;
    log("NightShift", null, "error", {
      targetId: target.id,
      step: stepId,
      stepId,
      failedStep: stepId,
      error: message,
      message,
      status: output.status,
    });
    throw new Error(message);
  }
  ctx.store.clearCheckpoint(key);
  return output;
}
