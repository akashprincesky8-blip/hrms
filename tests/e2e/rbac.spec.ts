import { expect, test } from "@playwright/test";

// Runs in the "worker-role" project with the employee session (.auth/worker.json).
test.describe("RBAC (employee role)", () => {
  test("employee cannot read invoices or clients", async ({ request }) => {
    const invoices = await request.get("/api/invoices");
    expect([401, 403]).toContain(invoices.status());
    const clients = await request.get("/api/clients");
    expect([401, 403]).toContain(clients.status());
    const tally = await request.get("/api/tally/status");
    expect([401, 403]).toContain(tally.status());
  });

  test("employee cannot create invoices", async ({ request }) => {
    const res = await request.post("/api/invoices", {
      data: { clientId: "anything", date: "2026-12-07", lines: [{ description: "x", qty: 1, rate: 1, gstRate: 18 }] },
    });
    expect([401, 403]).toContain(res.status());
  });

  test("employee sees no Invoices nav item and Settings is hidden", async ({ page }) => {
    await page.goto("/dashboard");
    await expect(page.locator("aside").getByRole("link", { name: /Invoices/ })).toHaveCount(0);
    await expect(page.locator("aside").getByRole("link", { name: /^Settings/ })).toHaveCount(0);
  });

  test("employee opening a restricted page by URL lands on the dashboard", async ({ page }) => {
    for (const path of ["/invoices", "/employees", "/reports", "/settings"]) {
      await page.goto(path);
      await expect(page).toHaveURL(/\/dashboard$/);
    }
  });

  test("employee cannot push Tally masters", async ({ request }) => {
    const res = await request.post("/api/tally/masters", { data: {} });
    expect([401, 403]).toContain(res.status());
  });
});
