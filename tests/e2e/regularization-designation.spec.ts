import { expect, test } from "@playwright/test";
import { PrismaClient } from "@prisma/client";

const db = new PrismaClient();

test.describe("regularization review and designation creation", () => {
  test.afterAll(async () => { await db.$disconnect(); });

  test("creates a designation from Settings", async ({ page }) => {
    const title = `Training ${Date.now()}`;
    try {
      await page.goto("/settings");
      await page.getByRole("button", { name: "Add designation" }).click();
      const dialog = page.getByRole("dialog", { name: "Add designation" });
      await dialog.getByText("Designation title", { exact: true }).locator("..").locator("input").fill(title);
      await dialog.getByText("Level", { exact: true }).locator("..").locator("input").fill("3");
      await dialog.getByRole("button", { name: "Create", exact: true }).click();
      await expect(dialog).toBeHidden();
      await expect(page.getByText(title, { exact: true })).toBeVisible();
    } finally {
      await db.designation.deleteMany({ where: { title } });
    }
  });

  test("approves and rejects submitted requests from Attendance", async ({ page, request }) => {
    const suffix = Date.now().toString();
    // Past days (regularization refuses future punches) before the seeded
    // attendance window (1st of last month) but after every seeded joining
    // date (>= 120 days ago), so no demo record is touched.
    const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
    const dates = [daysAgo(85), daysAgo(86)];
    const ids: string[] = [];
    let employeeId = "";
    try {
      const me = await request.get("/api/auth/me");
      expect(me.ok()).toBeTruthy();
      const reviewer = await db.employee.findUniqueOrThrow({ where: { id: (await me.json()).user.employee.id } });
      employeeId = (await db.employee.findFirstOrThrow({ where: { companyId: reviewer.companyId, id: {not: reviewer.id}, status: "ACTIVE" } })).id;
      // Never overwrite pre-existing demo records via the regularization upsert.
      for (const date of dates) {
        const where = { employeeId_date: { employeeId, date: new Date(date) } };
        expect(await db.regularizationRequest.findUnique({ where })).toBeNull();
        expect(await db.attendanceRecord.findUnique({ where })).toBeNull();
        expect(await db.overtimeLog.findUnique({ where })).toBeNull();
      }
      for (const [index, date] of dates.entries()) {
        const row = await db.regularizationRequest.create({data: {
          employeeId, date: new Date(date), checkInAt: new Date(`${date}T03:30:00Z`),
          checkOutAt: new Date(`${date}T12:30:00Z`), reason: `E2E ${suffix} ${index}`,
        }});
        ids.push(row.id);
      }
      await page.goto("/attendance");
      const approve = page.locator("div.flex.flex-wrap.items-center.gap-3.py-3").filter({ hasText: `E2E ${suffix} 0` });
      const reject = page.locator("div.flex.flex-wrap.items-center.gap-3.py-3").filter({ hasText: `E2E ${suffix} 1` });
      await expect(approve).toBeVisible();
      await approve.getByRole("button", { name: "Approve" }).click();
      await expect(approve).toHaveCount(0);
      await reject.getByRole("button", { name: "Reject" }).click();
      await expect(reject).toHaveCount(0);
      expect((await db.regularizationRequest.findUniqueOrThrow({ where: { id: ids[0] } })).status).toBe("APPROVED");
      expect((await db.regularizationRequest.findUniqueOrThrow({ where: { id: ids[1] } })).status).toBe("REJECTED");
      expect((await db.attendanceRecord.findUniqueOrThrow({ where: { employeeId_date: { employeeId, date: new Date(dates[0]) } } })).isRegularized).toBe(true);
    } finally {
      if (employeeId) {
        if (ids.length) await db.overtimeLog.deleteMany({ where: { employeeId, date: { in: dates.slice(0, ids.length).map((d) => new Date(d)) } } });
        await db.attendanceRecord.deleteMany({ where: { employeeId, date: { in: dates.map((d) => new Date(d)) }, notes: { startsWith: `Regularized: E2E ${suffix}` } } });
      }
      await db.regularizationRequest.deleteMany({ where: { id: { in: ids } } });
    }
  });
});
