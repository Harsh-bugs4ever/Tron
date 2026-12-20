import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export type LogDetail = Record<string, unknown>;
export type LogFn = (agent: string, jobId: string | null, event: string, detail?: LogDetail) => void;

export interface LoggerOptions {
  dir?: string;
  secrets?: readonly string[];
}

export interface Logger {
  log: LogFn;
}

function redactString(value: string, secrets: readonly string[]): string {
  let result = value;
  for (const secret of secrets) {
    result = result.split(secret).join("***");
  }
  return result;
}

function redactValue(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") {
    return redactString(value, secrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, secrets));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[redactString(key, secrets)] = redactValue(item, secrets);
    }
    return out;
  }
  return value;
}

function formatValue(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value === undefined) {
    return "undefined";
  }
  return JSON.stringify(value);
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const dir = options.dir ?? "runs";
  const secrets = (options.secrets ?? []).filter((secret) => secret.length > 0);

  return {
    log(agent, jobId, event, detail = {}) {
      const ts = new Date().toISOString();
      const safeAgent = redactString(agent, secrets);
      const safeJobId = jobId === null ? null : redactString(jobId, secrets);
      const safeEvent = redactString(event, secrets);
      const safeDetail = redactValue(detail, secrets) as LogDetail;

      mkdirSync(dir, { recursive: true });

      const record = {
        ts,
        agent: safeAgent,
        jobId: safeJobId,
        event: safeEvent,
        detail: safeDetail,
      };
      appendFileSync(join(dir, "tron-night.log"), `${JSON.stringify(record)}\n`, "utf8");

      const pairs = Object.entries(safeDetail).map(([key, value]) => `${key}=${formatValue(value)}`);
      const suffix = pairs.length > 0 ? ` ${pairs.join(" ")}` : "";
      const readable = `${ts} [${safeAgent}] ${safeJobId ?? "null"} ${safeEvent}${suffix}\n`;
      appendFileSync(join(dir, "tron-night.txt"), readable, "utf8");
    },
  };
}
