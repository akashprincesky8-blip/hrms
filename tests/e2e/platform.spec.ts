import { expect, test } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import { randomBytes } from "node:crypto";

// These tests require the isolated demo/test database, not a live installation.
const db = new PrismaClient();
const suffix = Date.now().toString(36);
const pass = `Test1${randomBytes(16).toString("hex")}`;
const admins = [1, 2, 3].map(slot => ({ slot, name: `Platform Tester ${slot}`, email: `platform-${suffix}-${slot}@example.test` }));
const customerEmail = `customer-${suffix}@example.test`, customerCode = `TEST-${suffix}`.toUpperCase(), planName = `Test ${suffix}`;
const adminIds: string[] = [];
let companyId = "", planId = "";

test.describe.serial("platform administration", () => {
  test.beforeAll(async () => {
    // Never overwrite accounts if this is accidentally run against an occupied DB.
    if (await db.platformAdmin.count()) throw new Error("Platform tests require an isolated database without platform administrators");
    const passwordHash = await bcrypt.hash(pass, 12);
    for (const admin of admins) adminIds.push((await db.platformAdmin.create({ data: { ...admin, passwordHash } })).id);
  });
  test.afterAll(async () => {
    await db.company.deleteMany({ where: { code: customerCode } });
    await db.platformPlan.deleteMany({ where: { name: planName } });
    await db.platformAuditLog.deleteMany({ where: { adminId: { in: adminIds } } });
    await db.platformAdmin.deleteMany({ where: { id: { in: adminIds } } });
    await db.$disconnect();
  });

  test("separates tenant and platform access and tracks the creator", async ({ browser }) => {
    test.setTimeout(120_000);
    const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    const page = await context.newPage();
    try {
      expect((await context.request.get("/api/platform/organizations")).status()).toBe(401);
      await page.goto("/platform/login");
      await page.getByLabel("Email", { exact: true }).fill(admins[0].email);
      await page.getByLabel("Password", { exact: true }).fill(pass);
      await page.getByRole("button", { name: "Sign in" }).click();
      await expect(page).toHaveURL(/\/platform$/);
      await expect(page.getByRole("heading", { name: "Organizations" })).toBeVisible();
      expect((await context.request.get("/api/employees")).status()).toBe(401);
      await page.getByRole("button", { name: "Plans", exact: true }).click();
      await page.getByRole("button", { name: "Create plan" }).click();
      let dialog = page.getByRole("dialog", { name: "Create plan" });
      await dialog.getByLabel("Plan name").fill(planName);
      await dialog.getByLabel("Monthly price (₹)").fill("799");
      await dialog.getByLabel("Annual price (₹)").fill("7990");
      await dialog.getByRole("button", { name: "Save plan" }).click();
      await expect(dialog).toBeHidden();
      planId = (await db.platformPlan.findFirstOrThrow({ where: { name: planName } })).id;
      await page.getByRole("button", { name: "Organizations", exact: true }).click();
      await page.getByRole("button", { name: "Create organization" }).click();
      dialog = page.getByRole("dialog", { name: "Create organization" });
      await dialog.getByLabel("Organization name").fill(`Acme ${suffix}`);
      await dialog.getByLabel("Organization code").fill(customerCode);
      await dialog.getByLabel("Organization admin email").fill(customerEmail);
      await dialog.getByText("Plan", { exact: true }).locator("..").locator("select").selectOption(planId);
      await dialog.getByRole("button", { name: "Create organization" }).click();
      const secret = page.getByRole("dialog", { name: "One-time administrator credentials" });
      await expect(secret).toBeVisible();
      companyId = (await db.company.findUniqueOrThrow({ where: { code: customerCode } })).id;
      const temporaryPassword = await secret.locator("code").innerText();
      expect(temporaryPassword.length).toBeGreaterThanOrEqual(20);
      await secret.getByRole("button", { name: "Close", exact: true }).click();
      const row = page.locator("tr").filter({ hasText: customerCode });
      await expect(row).toContainText(admins[0].name);
      await expect(row).not.toContainText(temporaryPassword);
      const savedAdmin = await db.user.findUniqueOrThrow({ where: { email: customerEmail } });
      expect(savedAdmin.passwordHash).not.toContain(temporaryPassword);
      expect(savedAdmin.mustChangePassword).toBe(true);
      expect((await db.company.findUniqueOrThrow({ where: { id: companyId } })).createdByPlatformAdminId).toBe(adminIds[0]);
      const changedPassword = `Customer1${randomBytes(16).toString("hex")}`;
      const tenant = await browser.newContext({ storageState: { cookies: [], origins: [] } });
      try {
        expect((await tenant.request.post("/api/auth/login", { data: { email: customerEmail, password: temporaryPassword } })).status()).toBe(200);
        expect((await tenant.request.get("/api/settings")).status()).toBe(403);
        expect((await tenant.request.post("/api/auth/password", { data: { currentPassword: temporaryPassword, newPassword: changedPassword } })).status()).toBe(200);
        expect((await tenant.request.get("/api/settings")).status()).toBe(200);
        expect((await tenant.request.get("/api/platform/organizations")).status()).toBe(401);
        expect((await context.request.patch(`/api/platform/organizations/${companyId}`, { data: { action: "set-suspended", suspended: true } })).status()).toBe(200);
        expect((await tenant.request.get("/api/settings")).status()).toBe(401);
        expect((await context.request.patch(`/api/platform/organizations/${companyId}`, { data: { action: "set-suspended", suspended: false } })).status()).toBe(200);
        expect((await tenant.request.get("/api/settings")).status()).toBe(401);
        expect((await tenant.request.post("/api/auth/login", { data: { email: customerEmail, password: changedPassword } })).status()).toBe(200);
        const reset = await context.request.patch(`/api/platform/organizations/${companyId}`, { data: { action: "reset-admin", userId: savedAdmin.id } });
        expect(reset.status()).toBe(200);
        const resetPassword = (await reset.json()).temporaryPassword;
        expect((await tenant.request.get("/api/settings")).status()).toBe(401);
        expect((await tenant.request.post("/api/auth/login", { data: { email: customerEmail, password: changedPassword } })).status()).toBe(401);
        const resetLogin = await tenant.request.post("/api/auth/login", { data: { email: customerEmail, password: resetPassword } });
        expect(resetLogin.status()).toBe(200);
        expect((await resetLogin.json()).user.mustChangePassword).toBe(true);
        expect((await db.platformAuditLog.findFirstOrThrow({ where: { companyId, action: "ADMIN_PASSWORD_RESET" } })).details).not.toHaveProperty("temporaryPassword");
      } finally { await tenant.close(); }
      // Other platform admins can manage the same organization, without changing creator attribution.
      const other = await browser.newContext({ storageState: { cookies: [], origins: [] } });
      try {
        expect((await other.request.post("/api/platform/login", { data: { email: admins[1].email, password: pass } })).status()).toBe(200);
        const list = await (await other.request.get("/api/platform/organizations")).json();
        expect(list.organizations.find((o: { id: string }) => o.id === companyId).createdByPlatformAdmin.name).toBe(admins[0].name);
        expect((await other.request.patch(`/api/platform/organizations/${companyId}`, { data: { action: "set-plan", planId, billingCycle: "ANNUAL" } })).status()).toBe(200);
        expect((await other.request.patch(`/api/platform/organizations/${companyId}`, { data: { action: "extend-trial", days: 7 } })).status()).toBe(200);
        expect((await other.request.patch(`/api/platform/organizations/${companyId}`, { data: { action: "mark-paid", paidUntil: "2040-12-31" } })).status()).toBe(200);
        expect((await db.platformAuditLog.findFirst({ where: { adminId: adminIds[1], companyId, action: "MARK_PAID" } }))).not.toBeNull();
      } finally { await other.close(); }
      const third = await browser.newContext({ storageState: { cookies: [], origins: [] } });
      try {
        expect((await third.request.post("/api/platform/login", { data: { email: admins[2].email, password: pass } })).status()).toBe(200);
        expect((await third.request.get("/api/platform/organizations")).status()).toBe(200);
        expect((await third.request.patch(`/api/platform/organizations/${companyId}`, { data: { action: "mark-paid", paidUntil: "not-a-date" } })).status()).toBe(400);
        expect((await third.request.post("/api/platform/logout")).status()).toBe(200);
        expect((await third.request.get("/api/platform/organizations")).status()).toBe(401);
      } finally { await third.close(); }
    } finally { await context.close(); }
  });
});
