import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // Vite 5's builtin-module detector predates node:sqlite; force it to stay a real Node import
    // instead of being resolved (and mis-stripped to the bare, nonexistent "sqlite" package).
    conditions: ["node"],
  },
  ssr: {
    external: ["node:sqlite"],
  },
  test: {
    environment: "node",
    server: {
      deps: {
        external: ["node:sqlite"],
      },
    },
    include: ["src/**/*.test.ts"],
    setupFiles: ["src/testing/confineToTmp.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      reportsDirectory: "coverage",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts", "src/cli/**"],
    },
  },
});
