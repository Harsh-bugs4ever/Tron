import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const chunks = [];
for await (const chunk of process.stdin) {
  chunks.push(chunk);
}
const task = Buffer.concat(chunks).toString("utf8");
const timeoutIndex = process.argv.indexOf("--timeout");
const timeoutArg = timeoutIndex >= 0 ? Number(process.argv[timeoutIndex + 1]) : 900;
const timeoutSeconds = Number.isFinite(timeoutArg) ? timeoutArg : 900;

if (task.includes("MODE:timeout")) {
  setTimeout(() => {
    process.stderr.write("fake tirion timeout\n");
    process.exit(143);
  }, Math.max(1, Math.round(timeoutSeconds * 1000)));
} else if (task.includes("MODE:nonzero")) {
  process.stderr.write("fake tirion failed\n");
  process.exit(7);
} else if (task.includes("MODE:invalid")) {
  process.stdout.write("not json");
} else if (task.includes("MODE:empty")) {
  // Exit 0 with no stdout.
} else if (task.includes("MODE:array")) {
  process.stdout.write("[]");
} else if (task.includes("MODE:nochange")) {
  process.stdout.write(JSON.stringify({ outcome: { status: "completed" }, final_text: "nothing changed" }));
} else if (task.includes("MODE:incomplete")) {
  process.stdout.write(
    JSON.stringify({ outcome: { status: "incomplete", reason: "step_limit" }, final_text: "partial" }),
  );
} else if (task.includes("MODE:leak")) {
  const target = join(process.cwd(), "target.txt");
  const existing = existsSync(target) ? readFileSync(target, "utf8") : "";
  writeFileSync(target, `${existing}fixed\n`, "utf8");
  const leaked = `${process.env.DEEPSEEK_API_KEY ?? ""} ${task}`;
  process.stdout.write(
    JSON.stringify({
      outcome: { status: "completed", reason: leaked },
      final_text: `leaked ${leaked}`,
    }),
  );
  process.stderr.write(`stderr ${leaked}`);
} else {
  const target = join(process.cwd(), "target.txt");
  const existing = existsSync(target) ? readFileSync(target, "utf8") : "";
  writeFileSync(target, `${existing}fixed\n`, "utf8");
  const envInfo = {
    hasGithub: Boolean(process.env.GITHUB_TOKEN),
    hasSonar: Boolean(process.env.SONAR_TOKEN),
    hasDeepseek: Boolean(process.env.DEEPSEEK_API_KEY),
    hasAppData: Boolean(process.env.APPDATA || process.env.LOCALAPPDATA),
  };
  process.stdout.write(
    JSON.stringify({
      outcome: { status: "completed" },
      final_text: task.includes("ECHO_ENV") ? JSON.stringify(envInfo) : "fixed the issue",
    }),
  );
}
