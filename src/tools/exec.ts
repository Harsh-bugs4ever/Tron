import { spawn } from "node:child_process";
import { join } from "node:path";

export type StringEnv = Record<string, string>;

export interface RunOptions {
  cwd: string;
  env?: StringEnv;
  timeoutMs?: number;
  stdin?: string;
}

export interface RunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  ms: number;
}

const ENV_KEYS = [
  "PATH",
  "Path",
  "SystemRoot",
  "TEMP",
  "TMP",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "TIRION_HOME",
] as const;

export function minimalEnv(extra: Record<string, string | undefined> = {}): StringEnv {
  const env: StringEnv = {};
  for (const key of ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

function killProcessTree(child: ReturnType<typeof spawn>): void {
  if (child.pid === undefined) {
    child.kill();
    return;
  }
  if (process.platform === "win32") {
    const taskkill = join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "taskkill.exe",
    );
    const killer = spawn(taskkill, ["/T", "/F", "/PID", String(child.pid)], {
      stdio: "ignore",
      windowsHide: true,
    });
    killer.on("error", () => {
      child.kill();
    });
    killer.on("exit", (code) => {
      if (code !== 0) {
        child.kill();
      }
    });
    setTimeout(() => {
      child.kill();
    }, 1000).unref();
  } else {
    child.kill("SIGKILL");
  }
}

const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn"]);
const SCRIPT_NAME_PATTERN = /^[\w:.-]+$/;

export interface PackageScriptOptions {
  cwd: string;
  env?: StringEnv;
  timeoutMs?: number;
}

export function runPackageScript(
  pm: string,
  script: string,
  options: PackageScriptOptions,
): Promise<RunResult> {
  if (!PACKAGE_MANAGERS.has(pm)) {
    throw new Error(`Unsupported package manager: ${pm}. Expected npm, pnpm or yarn.`);
  }
  if (!SCRIPT_NAME_PATTERN.test(script)) {
    throw new Error(`Invalid package script name: ${script}`);
  }
  const runOptions: RunOptions = {
    cwd: options.cwd,
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  };
  if (process.platform === "win32") {
    const cmdExe = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");
    return run(cmdExe, ["/d", "/s", "/c", pm, "run", script], runOptions);
  }
  return run(pm, ["run", script], runOptions);
}

export function run(cmd: string, args: readonly string[], options: RunOptions): Promise<RunResult> {
  const startedAt = Date.now();
  const env = options.env ?? minimalEnv();
  const timeoutMs = options.timeoutMs ?? 0;

  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const child = spawn(cmd, [...args], {
      cwd: options.cwd,
      env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let timer: NodeJS.Timeout | undefined;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child);
      }, timeoutMs);
    }

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.on("error", (error) => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (!settled) {
        settled = true;
        reject(error);
      }
    });

    child.on("close", (exitCode) => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (!settled) {
        settled = true;
        resolve({
          exitCode,
          stdout,
          stderr,
          timedOut,
          ms: Date.now() - startedAt,
        });
      }
    });

    if (options.stdin !== undefined) {
      child.stdin?.end(options.stdin);
    } else {
      child.stdin?.end();
    }
  });
}
