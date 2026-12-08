import { expect, test, type Page } from "@playwright/test";

export const ADMIN = { email: "admin@nupurhrms.dev", password: "Admin@123" };
export const HR = { email: "hr@nupurhrms.dev", password: "Hr@123" };
export const WORKER = { email: "worker1@nupurhrms.dev", password: "Worker@123" };

/** Sign in through the UI and wait for the app shell. */
export async function login(page: Page, creds = ADMIN) {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill(creds.email);
  await page.getByLabel("Password", { exact: true }).fill(creds.password);
  await page.getByRole("button", { name: /sign in/i }).click();
  await page.waitForURL(/dashboard/);
}

export async function logout(page: Page) {
  await page.getByRole("button", { name: /sign out/i }).first().click();
  await page.waitForURL(/login/);
}
