import { defineConfig, devices } from "@playwright/test";

/**
 * The suite runs against its own MySQL database (hrms_e2e by default), so a
 * developer's `npm run demo` data in hrms_demo is never wiped. Override with
 * E2E_DATABASE_URL (CI points it at its MySQL service).
 */
const DEMO_DATABASE_URL = process.env.E2E_DATABASE_URL || "mysql://root:root@127.0.0.1:3306/hrms_e2e";
process.env.DATABASE_URL ||= DEMO_DATABASE_URL;
/**
 * The suite creates organizations, invoices and changes passwords, so it runs
 * on its own port: a developer's `npm run dev` on :3000 (possibly pointed at a
 * real database) is never reused by accident. Set E2E_PORT to change it.
 */
const PORT = Number(process.env.E2E_PORT || 3100);
const BASE_URL = `http://localhost:${PORT}`;

/**
 * Playwright E2E config. The webServer block boots the zero-setup demo
 * (creates the MySQL database if missing + migrations + seed + Next.js), so a
 * plain `npx playwright test` works from a clean checkout with a local MySQL.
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
    baseURL: BASE_URL,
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
    // CI runs the production build it just made; locally the dev server.
    command: process.env.CI ? "npm run demo -- --prod --skip-build" : "npm run demo",
    url: BASE_URL,
    // Only a server we started on the dedicated port is reused, never in CI.
    reuseExistingServer: !process.env.CI,
    timeout: 240_000,
    stdout: "ignore",
    stderr: "pipe",
    env: { ...process.env, PORT: String(PORT), DATABASE_URL: DEMO_DATABASE_URL, SESSION_SECRET: process.env.SESSION_SECRET || "playwright-demo-secret-at-least-32-chars" },
  },
});
