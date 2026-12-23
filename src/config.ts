import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Target } from "./types.js";

export interface TronConfig {
  sonarToken: string;
  githubToken: string;
  deepseekKey: string;
  model: string;
  reportRepo: "Harsh-bugs4ever/Tron";
  targets: Target[];
}

export interface LoadConfigOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  envFile?: string | null;
  configFile?: string;
}

const targetSchema = z.object({
  id: z.string().min(1),
  repo: z.string().min(1),
  defaultBranch: z.string().min(1),
  sonarProjectKey: z.string().min(1),
  autoMerge: z.boolean(),
  install: z.boolean().optional().default(true),
  testScript: z.string().min(1).nullable().optional().default("test"),
  extraNoGoPaths: z.array(z.string().min(1)).optional().default([]),
});

const targetsSchema = z.union([
  z.array(targetSchema),
  z
    .record(z.string(), targetSchema.omit({ id: true }))
    .transform((record) => Object.entries(record).map(([id, target]) => ({ id, ...target }))),
]);

const configFileSchema = z.object({ targets: targetsSchema });

function normalizeConfigDocument(parsed: unknown): unknown {
  if (Array.isArray(parsed)) {
    return { targets: parsed };
  }
  return parsed;
}

/** Parse a simple KEY=VALUE .env file without external dependencies. */
export function parseEnvFile(contents: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of contents.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    if (line.startsWith("export ")) {
      line = line.slice("export ".length).trim();
    }
    const equals = line.indexOf("=");
    if (equals <= 0) {
      continue;
    }
    const key = line.slice(0, equals).trim();
    let value = line.slice(equals + 1).trim();
    if (value.length >= 2) {
      const first = value[0];
      const last = value[value.length - 1];
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
        value = value.slice(1, -1);
      }
    }
    if (key.length > 0) {
      result[key] = value;
    }
  }
  return result;
}

function readEnvFile(path: string): Record<string, string> {
  try {
    return parseEnvFile(readFileSync(path, "utf8"));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return {};
    }
    throw new Error(`Cannot read env file ${path}: ${(error as Error).message}`);
  }
}

/** Load and validate the target definitions from tron.config.json (no secrets). */
export function loadTargets(
  cwd: string = process.cwd(),
  configFile: string = join(cwd, "tron.config.json"),
): Target[] {
  let raw: string;
  try {
    raw = readFileSync(configFile, "utf8");
  } catch (error) {
    throw new Error(`Cannot read tron.config.json at ${configFile}: ${(error as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON in tron.config.json: ${(error as Error).message}`);
  }
  const validated = configFileSchema.safeParse(normalizeConfigDocument(parsed));
  if (!validated.success) {
    throw new Error(`Invalid tron.config.json: ${validated.error.message}`);
  }
  return validated.data.targets;
}

export function loadConfig(options: LoadConfigOptions | string = {}): TronConfig {
  const opts: LoadConfigOptions = typeof options === "string" ? { cwd: options } : options;
  const cwd = opts.cwd ?? process.cwd();
  const envFilePath = opts.envFile === undefined ? join(cwd, ".env") : opts.envFile;
  const fileEnv = envFilePath === null ? {} : readEnvFile(envFilePath);
  const sourceEnv = opts.env ?? process.env;

  const get = (name: string): string | undefined => {
    const live = sourceEnv[name];
    if (live !== undefined && live.length > 0) {
      return live;
    }
    const fromFile = fileEnv[name];
    return fromFile !== undefined && fromFile.length > 0 ? fromFile : undefined;
  };

  const missing: string[] = [];
  const sonarToken = get("SONAR_TOKEN");
  if (sonarToken === undefined) {
    missing.push("SONAR_TOKEN");
  }
  const githubToken = get("GITHUB_TOKEN");
  if (githubToken === undefined) {
    missing.push("GITHUB_TOKEN");
  }
  const deepseekKey = get("DEEPSEEK_API_KEY");
  if (deepseekKey === undefined) {
    missing.push("DEEPSEEK_API_KEY");
  }
  if (missing.length > 0) {
    const label = missing.length === 1 ? "variable" : "variables";
    throw new Error(`Missing required environment ${label}: ${missing.join(", ")}`);
  }

  const targets = loadTargets(cwd, opts.configFile);
  const model = get("TRON_MODEL") ?? "deepseek:deepseek-flash";

  return {
    sonarToken: sonarToken as string,
    githubToken: githubToken as string,
    deepseekKey: deepseekKey as string,
    model,
    reportRepo: "Harsh-bugs4ever/Tron",
    targets,
  };
}
