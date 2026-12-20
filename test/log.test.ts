import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/log/index.js";

let dir: string | undefined;

afterEach(() => {
  if (dir !== undefined) {
    rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

describe("createLogger", () => {
  it("appends JSON and readable lines with redacted secrets", () => {
    dir = mkdtempSync(join(tmpdir(), "tron-log-"));
    const logger = createLogger({
      dir,
      secrets: ["sonar-secret", "gh-secret", "", "deep-secret"],
    });

    logger.log("Fixer", "job1", "tirion.finished", {
      exit: 0,
      files: 2,
      nested: { token: "x sonar-secret y" },
      list: ["gh-secret", 3],
      missing: undefined,
      deep: "deep-secret",
    });
    logger.log("NightShift", null, "run.started", {});
    logger.log("Fixer", "job2", "event-gh-secret", { booleans: true });

    const logText = readFileSync(join(dir, "tron-night.log"), "utf8");
    expect(logText).not.toContain("sonar-secret");
    expect(logText).not.toContain("gh-secret");
    expect(logText).not.toContain("deep-secret");

    const records = logText
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records).toHaveLength(3);

    const first = records[0] as {
      ts: string;
      agent: string;
      jobId: string | null;
      event: string;
      detail: { nested: { token: string }; list: unknown[]; deep: string };
    };
    expect(first.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(first.agent).toBe("Fixer");
    expect(first.jobId).toBe("job1");
    expect(first.event).toBe("tirion.finished");
    expect(first.detail.nested.token).toBe("x *** y");
    expect(first.detail.list[0]).toBe("***");
    expect(first.detail.deep).toBe("***");

    expect(records[1]?.jobId).toBeNull();
    expect(records[2]?.event).toBe("event-***");

    const txt = readFileSync(join(dir, "tron-night.txt"), "utf8");
    expect(txt).not.toContain("sonar-secret");
    expect(txt).not.toContain("gh-secret");
    const lines = txt.trim().split(/\r?\n/);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("[Fixer] job1 tirion.finished exit=0 files=2");
    expect(lines[0]).toContain("missing=undefined");
    expect(lines[1]).toContain("[NightShift] null run.started");
    expect(lines[2]).toContain("[Fixer] job2 event-*** booleans=true");
  });
});
