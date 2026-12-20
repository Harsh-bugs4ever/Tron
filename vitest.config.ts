import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 30000,
    hookTimeout: 30000,
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      include: ["src/**/*.ts"],
      exclude: [
        "src/cli.ts",
        "src/index.ts",
        "src/agents/index.ts",
        "src/state/index.ts",
        "src/tools/index.ts",
        "src/workflow/index.ts",
        "src/types.ts",
      ],
    },
  },
});
