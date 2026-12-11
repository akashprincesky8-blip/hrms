import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  resolve: { alias: { "@": resolve(__dirname, "src") } },
  test: {
    // Unit tests only — E2E specs live under tests/e2e and run via Playwright.
    include: ["tests/**/*.test.ts"],
    exclude: ["tests/e2e/**", "node_modules/**"],
    environment: "node",
    coverage: {
      provider: "v8",
      reporter: ["text-summary", "text"],
      // Report on the pure/logic layer that unit tests can reach. Route
      // handlers and pages are covered by the Playwright E2E suite instead.
      include: ["src/lib/**/*.ts"],
      exclude: ["src/lib/db.ts", "src/lib/ratelimit-server.ts", "src/lib/billing-server.ts", "src/lib/tally-client.ts"],
      // Floors slightly below the measured baseline (62% stmts / 86% branch /
      // 81% funcs) so regressions fail CI without being brittle day-to-day.
      thresholds: { statements: 55, branches: 80, functions: 70, lines: 55 },
    },
  },
});
