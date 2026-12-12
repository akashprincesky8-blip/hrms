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
    { path: "/settlements", heading: /exit & settlement/i },
    { path: "/finance", heading: /expenses & advances/i },
    { path: "/contractors", heading: /contractors/i },
    { path: "/tasks", heading: /hr & admin tasks/i },
    { path: "/field", heading: /client sites & gate passes/i },
    { path: "/documents", heading: /private documents/i },
    { path: "/compensation", heading: /pay policies & benefits/i },
    { path: "/change-password", heading: /change password/i },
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

  test("non-contractors are redirected away from the labour portal", async ({ page }) => {
    // /supplier is contractor-only by design: the middleware sends any other
    // signed-in user back to the dashboard (session from the auth setup).
    await page.goto("/dashboard");
    await expect(page).toHaveURL(/\/dashboard/);
    await page.goto("/supplier");
    await expect(page).toHaveURL(/\/dashboard/);
    await expect(page.locator("main")).not.toContainText(/supplier portal/i);
  });

  test("sidebar navigation contains all modules", async ({ page }) => {
    await page.goto("/dashboard");
    for (const label of ["Dashboard", "Attendance", "Overtime", "Shifts", "Leave", "Payroll", "Invoices", "Employees", "Reports", "Settings"]) {
      await expect(page.locator("aside").getByText(label, { exact: false }).first()).toBeVisible();
    }
  });

  test("typing in a modal form keeps focus on the input", async ({ page }) => {
    // Regression: Modal re-ran its focus effect whenever the inline onClose
    // changed, so every keystroke moved focus to the dialog panel.
    await page.goto("/employees");
    await page.getByRole("button", { name: /Add employee/ }).click();
    const firstName = page.getByRole("dialog").locator('label:has(span:text-is("First name")) input');
    await firstName.click();
    await page.keyboard.type("Priyanka", { delay: 20 });
    await expect(firstName).toHaveValue("Priyanka");
    await expect(firstName).toBeFocused();
  });

  test("settings manages locations and leave types end to end", async ({ page }) => {
    const suffix = Date.now().toString().slice(-5);
    const field = (label: string) => page.getByRole("dialog").locator(`label:has(span:text-is("${label}")) input`);
    page.on("dialog", (d) => d.accept());
    await page.goto("/settings");

    const locationName = `E2E Plant ${suffix}`;
    await page.getByRole("button", { name: "Add location" }).click();
    await field("Location name").fill(locationName);
    await field("Latitude").fill("18.5");
    await page.getByRole("dialog").getByRole("button", { name: "Add" }).click();
    await expect(page.getByRole("dialog").getByText(/latitude and longitude/i)).toBeVisible();
    await field("Longitude").fill("73.8");
    await field("Geo-fence radius (metres)").fill("350");
    await page.getByRole("dialog").getByRole("button", { name: "Add" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByText(locationName)).toBeVisible();
    await expect(page.getByText(/350 m radius/).first()).toBeVisible();
    await page.getByRole("button", { name: `Delete ${locationName}` }).click();
    await expect(page.getByText(locationName)).toHaveCount(0);

    const code = `T${suffix}`;
    await page.getByRole("button", { name: "Add leave type" }).click();
    await field("Name").fill("Training Leave");
    await field("Code").fill(code.toLowerCase());
    await field("Annual quota (days)").fill("4");
    await page.getByRole("dialog").getByRole("button", { name: "Add" }).click();
    const row = page.getByRole("row", { name: new RegExp(code) });
    await expect(row).toContainText("4");
    await row.getByRole("button", { name: "Edit Training Leave" }).click();
    await expect(field("Annual quota (days)")).toHaveValue("4");
    await field("Annual quota (days)").fill("6");
    await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
    await expect(row).toContainText("6");
    await row.getByRole("button", { name: "Delete Training Leave" }).click();
    await expect(page.getByRole("row", { name: new RegExp(code) })).toHaveCount(0);
  });

  test("PWA assets are served", async ({ request }) => {
    const manifest = await request.get("/manifest.json");
    expect(manifest.ok()).toBeTruthy();
    expect((await manifest.json()).name).toContain("Nypun HRMS");
    const sw = await request.get("/sw.js");
    expect(sw.ok()).toBeTruthy();
  });

  test("dashboard KPIs show seeded numbers", async ({ page }) => {
    await page.goto("/dashboard");
    await expect(page.locator("main").getByText(/\d+/).first()).toBeVisible();
  });
});
