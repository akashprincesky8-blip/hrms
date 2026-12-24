import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  resolve: { alias: { "@": resolve(__dirname, "src") } },
  test: {
    // Unit tests only — E2E specs live under tests/e2e and run via Playwright.
    include: ["tests/**/*.test.ts"],
    exclude: ["tests/e2e/**", "node_modules/**"],
    environment: "node",
    // Database-backed suites each create their own `hrms_t_*` MySQL database
    // (tests/helpers/test-db.ts); this sweeps ones left by crashed runs.
    globalSetup: ["tests/helpers/global-setup.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text-summary", "text"],
      // Report on the pure/logic layer that unit tests can reach. Route
      // handlers and pages are covered by the Playwright E2E suite instead.
      include: ["src/lib/**/*.ts"],
      exclude: ["src/lib/db.ts", "src/lib/ratelimit-server.ts", "src/lib/billing-server.ts", "src/lib/tally-client.ts"],
      // Floors slightly below the measured baseline so regressions fail CI
      // without being brittle. Vitest 4's AST-aware v8 remapping counts
      // branches differently from Vitest 2 (same code measured 86% branch
      // before, 69% now; statements went 62% -> 71%), hence the new numbers.
      // Ratcheted up once the security-route/scoping suites landed
      // (measured 74/70/70/77 at the time); never lower these.
      thresholds: { statements: 70, branches: 68, functions: 68, lines: 73 },
    },
  },
});
