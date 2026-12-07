import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Unit tests only — E2E specs live under tests/e2e and run via Playwright.
    include: ["tests/**/*.test.ts"],
    exclude: ["tests/e2e/**", "node_modules/**"],
    environment: "node",
  },
});
