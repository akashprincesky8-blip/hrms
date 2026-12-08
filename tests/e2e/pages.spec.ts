import { expect, test } from "@playwright/test";

// Session comes from the auth setup project (.auth/admin.json).
test.describe("App pages (admin)", () => {
  const pages: { path: string; heading: RegExp }[] = [
    { path: "/dashboard", heading: /workforce snapshot/i },
    { path: "/attendance", heading: /attendance/i },
    { path: "/overtime", heading: /overtime/i },
    { path: "/shifts", heading: /shift/i },
    { path: "/leave", heading: /leave/i },
    { path: "/payroll", heading: /payroll/i },
    { path: "/invoices", heading: /invoices/i },
    { path: "/employees", heading: /employee/i },
    { path: "/reports", heading: /report/i },
    { path: "/settings", heading: /settings/i },
  ];

  for (const p of pages) {
    test(`renders ${p.path}`, async ({ page }) => {
      const resp = await page.goto(p.path);
      expect(resp?.status()).toBeLessThan(400);
      await expect(page.locator("main")).toContainText(p.heading);
      // no crash boundary text
      await expect(page.getByText(/application error/i)).toHaveCount(0);
    });
  }

  test("sidebar navigation contains all modules", async ({ page }) => {
    await page.goto("/dashboard");
    for (const label of ["Dashboard", "Attendance", "Overtime", "Shifts", "Leave", "Payroll", "Invoices", "Employees", "Reports", "Settings"]) {
      await expect(page.locator("aside").getByText(label, { exact: false }).first()).toBeVisible();
    }
  });

  test("PWA assets are served", async ({ request }) => {
    const manifest = await request.get("/manifest.json");
    expect(manifest.ok()).toBeTruthy();
    expect((await manifest.json()).name).toContain("NupurHRMS");
    const sw = await request.get("/sw.js");
    expect(sw.ok()).toBeTruthy();
  });

  test("dashboard KPIs show seeded numbers", async ({ page }) => {
    await page.goto("/dashboard");
    await expect(page.locator("main").getByText(/\d+/).first()).toBeVisible();
  });
});
