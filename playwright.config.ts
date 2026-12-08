import { defineConfig, devices } from "@playwright/test";

const DEMO_DATABASE_URL = "postgresql://nupurhrms:nupurhrms@localhost:55432/nupurhrms?schema=public";
process.env.DATABASE_URL ||= DEMO_DATABASE_URL;

/**
 * Playwright E2E config. The webServer block boots the zero-setup demo
 * (embedded PostgreSQL + migrations + seed + Next.js dev server), so a
 * plain `npx playwright test` works from a clean checkout.
 *
 * Sessions: an auth setup project signs in once per role and saves storage
 * state, so specs don't re-login and trip the sign-in rate limiter.
 */
export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false, // one shared demo database; serial keeps state predictable
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 12_000 },
  // In CI, also emit GitHub annotations for failures (visible in the PR
  // without opening raw logs); locally the list reporter is enough.
  reporter: process.env.CI ? [["list"], ["github"]] : [["list"]],
  use: {
    baseURL: "http://localhost:3000",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    { name: "setup", testMatch: /auth\.setup\.ts/ },
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"], storageState: ".auth/admin.json" },
      dependencies: ["setup"],
      testIgnore: /(auth\.setup|rbac\.spec)\.ts/,
    },
    {
      name: "worker-role",
      use: { ...devices["Desktop Chrome"], storageState: ".auth/worker.json" },
      dependencies: ["setup"],
      testMatch: /rbac\.spec\.ts/,
    },
  ],
  webServer: {
    command: "npm run demo",
    url: "http://localhost:3000",
    reuseExistingServer: true,
    timeout: 240_000,
    stdout: "ignore",
    stderr: "pipe",
    env: { ...process.env, DATABASE_URL: DEMO_DATABASE_URL, SESSION_SECRET: process.env.SESSION_SECRET || "playwright-demo-secret-at-least-32-chars" },
  },
});
