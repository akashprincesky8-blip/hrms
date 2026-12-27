import { expect, test } from "@playwright/test";

// Session comes from the auth setup project (.auth/admin.json).
test.describe.serial("Invoices & Tally", () => {
  test("seeded invoices and clients are listed", async ({ page }) => {
    await page.goto("/invoices");
    await expect(page.locator("main").getByText("Invoices & Tally")).toBeVisible();
    // seed created three invoices numbered like the app does (INV-2026-27-0001)
    await expect(page.getByText(/INV-\d{4}-\d{2}-\d{4}/).first()).toBeVisible();
    // and the seeded client shows in the Clients tab
    await page.getByRole("tab", { name: "Clients" }).click();
    await expect(page.getByText("ACME-IND")).toBeVisible();
    await expect(page.getByText(/Sundry/)).toBeVisible();
  });

  test("create a client and a draft invoice end-to-end", async ({ page }) => {
    const code = `E2E-${Date.now().toString(36).toUpperCase().slice(-6)}`;

    await page.goto("/invoices");
    await page.getByRole("tab", { name: "Clients" }).click();
    await page.getByRole("button", { name: /add client/i }).click();
    await page.getByPlaceholder("ACME-IND").fill(code);
    await page.getByPlaceholder("Acme Industries Pvt Ltd").fill("E2E Test Industries");
    await page.getByPlaceholder("27ABCDE1234F1Z5").fill("27ABCDE1234F1Z5");
    await page.getByPlaceholder("Maharashtra").fill("Maharashtra");
    await page.getByRole("button", { name: /save client/i }).click();
    await expect(page.getByText(`${code} saved`, { exact: false })).toBeVisible();
    await expect(page.getByText(code).first()).toBeVisible();

    // New invoice for the fresh client
    await page.getByRole("button", { name: /new invoice/i }).click();
    const modal = page.locator(".fixed.inset-0").last();
    await modal.locator("select").first().selectOption({ label: `E2E Test Industries (${code})` });
    await modal.getByPlaceholder("e.g. Manpower supply — Dec").fill("E2E manpower supply");
    await modal.getByLabel("Line 1 quantity").fill("2");
    await modal.getByLabel("Line 1 rate").fill("1000");
    await modal.getByRole("button", { name: /create draft invoice/i }).click();
    await expect(page.getByText(/created \(draft\)/i)).toBeVisible();
    // the new invoice appears in the table with total 2360 (2000 + 18% GST)
    await expect(page.getByText(/2,?360/).first()).toBeVisible();
  });

  test("GST split depends on client state (intra vs inter)", async ({ page }) => {
    await page.goto("/invoices");
    // Seeded inter-state invoice for Sunrise Engineering shows IGST in its API data
    const data = await page.evaluate(async () => {
      const res = await fetch("/api/invoices");
      return res.json() as Promise<{ invoices: { number: string; client: { code: string }; cgst: number; igst: number }[] }>;
    });
    const inter = data.invoices.find((i) => i.client.code === "SUNRISE-ENGG");
    expect(inter).toBeTruthy();
    expect(Number(inter!.igst)).toBeGreaterThan(0);
    expect(Number(inter!.cgst)).toBe(0);
  });

  test("invoice PDF downloads with application/pdf", async ({ page }) => {
    await page.goto("/invoices");
    const href = await page.locator('a[href*="/pdf"]').first().getAttribute("href");
    expect(href).toBeTruthy();
    const res = await page.request.get(href!);
    expect(res.ok()).toBeTruthy();
    expect(res.headers()["content-type"]).toContain("application/pdf");
    const body = await res.body();
    expect(body.length).toBeGreaterThan(500);
    expect(body.slice(0, 5).toString()).toBe("%PDF-");
  });

  test("Tally tab shows connection status and pending sync", async ({ page }) => {
    await page.goto("/invoices");
    await page.getByRole("tab", { name: "Tally sync" }).click();
    // Opening the tab never contacts Tally: the card says so until asked.
    await expect(page.getByText(/not checked (yet|now)/i).first()).toBeVisible();
    await page.getByRole("button", { name: /^(re-)?check connection$/i }).click();
    // localhost:9000 is not running in the sandbox → the status card shows the
    // reachability verdict (refused / no listener / resolved-but-closed…).
    await expect(page.getByText(/no listener|listening on|connection( to \S+)? failed|could not reach|resolve|not enabled/i).first()).toBeVisible();
    await expect(page.getByText(/pending voucher/i)).toBeVisible();
    // Masters/Vouchers XML export buttons exist
    await expect(page.getByRole("button", { name: /masters xml/i })).toBeVisible();
    await expect(page.getByRole("button", { name: /vouchers xml/i })).toBeVisible();
  });

  test("Tally XML export produces a valid Import Data envelope", async ({ page }) => {
    const res = await page.request.get("/api/tally/export?type=masters&version=prime2.1");
    expect(res.ok()).toBeTruthy();
    const xml = await res.text();
    expect(xml).toContain("<TALLYREQUEST>Import Data</TALLYREQUEST>");
    expect(xml).toContain("<TALLYMESSAGE");
    expect(xml).toContain("ACME-IND"); // seeded client ledger
    expect(xml).toContain("Sundry Debtors");
  });

  test("sync to a blocked host is rejected safely", async ({ page }) => {
    const res = await page.request.post("/api/tally/sync", {
      data: { from: "2026-01-01", to: "2026-01-31", endpoint: "http://8.8.8.8:9000" },
    });
    expect(res.status()).toBe(400); // SSRF guard rejects public IPs before any request is made
    const body = await res.json();
    expect(body.error).toBeTruthy();
  });

  test("billing settings card exists in Settings", async ({ page }) => {
    await page.goto("/settings");
    await expect(page.getByText("Billing & Tally")).toBeVisible();
    await expect(page.getByText("Tally endpoint")).toBeVisible();
  });
});
