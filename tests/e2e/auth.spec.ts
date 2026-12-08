import { expect, test } from "@playwright/test";

// This spec exercises the login flow itself, so it runs WITHOUT a session.
test.use({ storageState: { cookies: [], origins: [] } });

import { ADMIN, login, logout } from "./helpers";

test.describe("Authentication", () => {
  test("protected pages redirect to login when signed out", async ({ page }) => {
    await page.goto("/dashboard");
    await expect(page).toHaveURL(/login/);
    await page.goto("/employees");
    await expect(page).toHaveURL(/login/);
  });

  test("wrong password shows an error and stays on login", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("Email", { exact: true }).fill(ADMIN.email);
    await page.getByLabel("Password", { exact: true }).fill("WrongPass@1");
    await page.getByRole("button", { name: /sign in/i }).click();
    await expect(page.getByText(/invalid email or password|too many sign-in attempts/i)).toBeVisible();
    await expect(page).toHaveURL(/login/);
  });

  test("admin signs in, sees the dashboard, and signs out", async ({ page }) => {
    await login(page);
    await expect(page.getByText("NupurHRMS").first()).toBeVisible();
    // dashboard KPI cards are rendered
    await expect(page.locator("main")).toContainText(/employee|attendance|present/i);
    await logout(page);
    await expect(page).toHaveURL(/login/);
  });

  test("signed-in users hitting /login are bounced to the dashboard", async ({ page }) => {
    await login(page);
    await page.goto("/login");
    await expect(page).toHaveURL(/dashboard/);
    await logout(page);
  });
});
