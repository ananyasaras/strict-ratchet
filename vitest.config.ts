import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Each file runs the TypeScript compiler over fixture repos; many workers at once can exhaust memory.
    maxWorkers: 3,
    testTimeout: 180_000,
    hookTimeout: 180_000,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text", "lcov"],
      thresholds: { lines: 85, statements: 85, functions: 85, branches: 80 },
    },
  },
});
