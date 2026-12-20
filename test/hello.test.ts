import { describe, expect, it } from "vitest";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { runHello } from "../src/hello.js";

describe("runHello", () => {
  it("runs the Omega agent with a scripted model and no API key", async () => {
    const model = scriptedModel({
      id: "tron-scripted",
      turns: ["Hello from Tron!"],
    });

    const result = await runHello("Say hello.", {
      model: model.id,
      providers: [model],
    });

    expect(result.content).toBe("Hello from Tron!");
    expect(model.calls).toBe(1);
  });

  it("throws when TRON_MODEL is not set", async () => {
    const saved = process.env.TRON_MODEL;
    delete process.env.TRON_MODEL;
    try {
      await expect(runHello("Say hello.")).rejects.toThrow("TRON_MODEL is not set");
    } finally {
      if (saved === undefined) {
        delete process.env.TRON_MODEL;
      } else {
        process.env.TRON_MODEL = saved;
      }
    }
  });
});
