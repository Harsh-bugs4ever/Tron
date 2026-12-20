import { runAgent, type ModelProvider, type RunOutput } from "@future-agi/omega-core";

export interface HelloOptions {
  readonly model?: string;
  readonly providers?: readonly ModelProvider[];
}

export async function runHello(
  input = "Say hello from Tron in one short sentence.",
  options: HelloOptions = {},
): Promise<RunOutput> {
  const model = options.model ?? process.env.TRON_MODEL;
  if (!model) {
    throw new Error("TRON_MODEL is not set");
  }

  return runAgent(
    {
      name: "Tron Hello",
      instructions: "You are Tron's smoke-test agent. Reply with a short greeting.",
      model,
    },
    input,
    options.providers ? { providers: options.providers } : undefined,
  );
}

function isMain(): boolean {
  return process.argv[1] !== undefined && import.meta.filename === process.argv[1];
}

if (isMain()) {
  const result = await runHello();
  const content = typeof result.content === "string"
    ? result.content
    : result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
  console.log(content);
}
