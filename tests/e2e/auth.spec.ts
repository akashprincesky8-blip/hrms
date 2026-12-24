import { expect, test } from "@playwright/test";

// This spec exercises the login flow itself, so it runs WITHOUT a session.
test.use({ storageState: { cookies: [], origins: [] } });

import { ADMIN, HR, login, logout } from "./helpers";

test.describe("Authentication", () => {
  test("protected pages redirect to login when signed out", async ({ page }) => {
    await page.goto("/dashboard");
    await expect(page).toHaveURL(/login/);
    await page.goto("/employees");
    await expect(page).toHaveURL(/login/);
  });

  test("successful logins do not exhaust the failed-attempt quota", async ({ request }) => {
    for (let i = 0; i < 11; i++) {
      const response = await request.post("/api/auth/login", { data: ADMIN });
      expect(response.status()).toBe(200);
    }
  });

  test("concurrent incorrect logins cannot bypass the attempt limit", async ({ request }) => {
    const email = `limit-${Date.now()}@example.test`;
    const responses = await Promise.all(Array.from({ length: 20 }, () => request.post("/api/auth/login", { data: { email, password: "incorrect" } })));
    const statuses = responses.map((response) => response.status());
    expect(statuses.filter((status) => status === 401).length).toBeLessThanOrEqual(10);
    expect(statuses.some((status) => status === 429 || status === 409)).toBe(true);
  });

  test("wrong password shows an error and stays on login", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("Email", { exact: true }).fill(ADMIN.email);
    await page.getByLabel("Password", { exact: true }).fill("WrongPass@1");
    await page.getByRole("button", { name: /sign in/i }).click();
    await expect(page.getByText(/invalid email or password|too many sign-in attempts/i)).toBeVisible();
    await expect(page).toHaveURL(/login/);
  });

  // Signing out revokes every session of that user (tokenVersion bump), so the
  // sign-out tests use HR: the saved admin/worker sessions other specs reuse
  // must stay valid.
  test("a user signs in, sees the dashboard, and signs out", async ({ page }) => {
    await login(page, HR);
    await expect(page.getByText("Nypun HRMS").first()).toBeVisible();
    // dashboard KPI cards are rendered
    await expect(page.locator("main")).toContainText(/employee|attendance|present/i);
    await logout(page);
    await expect(page).toHaveURL(/login/);
  });

  test("signed-in users hitting /login are bounced to the dashboard", async ({ page }) => {
    await login(page, HR);
    await page.goto("/login");
    await expect(page).toHaveURL(/dashboard/);
    await logout(page);
  });
});
