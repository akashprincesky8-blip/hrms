import { test as setup, expect } from "@playwright/test";
import { ADMIN, WORKER } from "./helpers";

/**
 * Sign in once per test run and persist the session cookie, so every other
 * spec starts already authenticated (and the login rate limiter is not
 * hammered by repeated logins).
 */
const adminFile = ".auth/admin.json";
const workerFile = ".auth/worker.json";

setup("authenticate as admin", async ({ page }) => {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(ADMIN.email);
  await page.getByLabel("Password", { exact: true }).fill(ADMIN.password);
  await page.getByRole("button", { name: /sign in/i }).click();
  await page.waitForURL(/dashboard/);
  await expect(page.getByText("Nypun HRMS").first()).toBeVisible();
  await page.context().storageState({ path: adminFile });
});

setup("authenticate as worker", async ({ page }) => {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(WORKER.email);
  await page.getByLabel("Password", { exact: true }).fill(WORKER.password);
  await page.getByRole("button", { name: /sign in/i }).click();
  await page.waitForURL(/dashboard/);
  await page.context().storageState({ path: workerFile });
});
