import { expect, test } from "@playwright/test";

// Responsive regression checks at phone size. Session comes from the auth
// setup project (.auth/admin.json); the viewport override applies on top.
test.describe("Responsive layout (mobile viewport)", () => {
  test.use({ viewport: { width: 375, height: 667 } });

  const pages = [
    "/dashboard",
    "/attendance",
    "/overtime",
    "/shifts",
    "/leave",
    "/payroll",
    "/invoices",
    "/employees",
    "/reports",
    "/settings",
  ];

  for (const path of pages) {
    test(`no horizontal page overflow on ${path}`, async ({ page }) => {
      await page.goto(path);
      await expect(page.locator("main")).toBeVisible();
      const overflow = await page.evaluate(() => {
        const el = document.scrollingElement;
        return el ? el.scrollWidth - window.innerWidth : 0;
      });
      expect(overflow).toBeLessThanOrEqual(1);
    });
  }

  test("mobile drawer opens from the header button", async ({ page }) => {
    await page.goto("/dashboard");
    await page.getByRole("button", { name: /open menu/i }).click();
    await expect(page.locator("aside").getByText(/attendance/i).first()).toBeVisible();
    await page.getByRole("button", { name: /close menu/i }).click();
  });

  test("offline fallback page is served", async ({ request }) => {
    const res = await request.get("/offline.html");
    expect(res.ok()).toBeTruthy();
    expect(await res.text()).toContain("offline");
  });
});
