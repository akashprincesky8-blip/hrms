import { expect, test } from "@playwright/test";

// Session comes from the auth setup project (.auth/admin.json).
test.describe("API smoke & authz (admin)", () => {
  test.describe("anonymous callers", () => {
    // Fresh, cookie-less context for authz checks.
    test.use({ storageState: { cookies: [], origins: [] } });

    test("protected APIs reject anonymous callers", async ({ request }) => {
      const endpoints = ["/api/employees", "/api/attendance", "/api/payroll/payslips", "/api/invoices", "/api/clients", "/api/tally/status"];
      for (const ep of endpoints) {
        const res = await request.get(ep);
        expect(res.status(), `${ep} should 401`).toBe(401);
      }
      const post = await request.post("/api/invoices", { data: { clientId: "x", lines: [] } });
      expect(post.status()).toBe(401);
      // POST-only route also rejects anonymous callers
      const ai = await request.post("/api/ai/insights", { data: { month: "2026-11", type: "attendance" } });
      expect(ai.status()).toBe(401);
    });
  });

  test("authenticated APIs return data", async ({ page }) => {
    const checks: { ep: string; match: RegExp }[] = [
      { ep: "/api/employees", match: /employees/ },
      { ep: "/api/departments", match: /departments/ },
      { ep: "/api/dashboard", match: /.+/ },
      { ep: "/api/invoices", match: /invoices/ },
      { ep: "/api/clients", match: /clients/ },
    ];
    for (const c of checks) {
      const res = await page.request.get(c.ep);
      expect(res.ok(), `${c.ep} should be 200`).toBeTruthy();
      const body = JSON.stringify(await res.json());
      expect(body).toMatch(c.match);
    }
  });

  test("login API issues a session cookie; logout clears it", async ({ request }) => {
    const loginRes = await request.post("/api/auth/login", {
      data: { email: "hr@nypunhrms.dev", password: "Hr@123" },
    });
    expect(loginRes.ok()).toBeTruthy();
    const me = await request.get("/api/auth/me");
    expect(me.ok()).toBeTruthy();
    const meBody = await me.json();
    expect(meBody.user.email).toBe("hr@nypunhrms.dev");
    const logoutRes = await request.post("/api/auth/logout");
    expect(logoutRes.ok()).toBeTruthy();
    const meAfter = await request.get("/api/auth/me");
    expect(meAfter.status()).toBe(401);
  });

  test("invalid AI-assistant input is rejected with 400", async ({ page }) => {
    const res = await page.request.post("/api/ai/assistant", { data: { messages: [] } });
    expect([400, 503]).toContain(res.status()); // 400 validation, or 503 without key
  });
});
