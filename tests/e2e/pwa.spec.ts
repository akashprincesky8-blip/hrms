import { expect, test, type Page } from "@playwright/test";

/**
 * Progressive-web-app behaviour: manifest, installability assets, offline
 * banner, offline outbox with replay, mobile navigation and sign-out cleanup.
 * Service-worker checks only run against a production server (the worker is
 * not registered under `next dev`, so stale dev bundles are never cached).
 */

async function swActive(page: Page) {
  return page.evaluate(async () => {
    if (!("serviceWorker" in navigator)) return false;
    const reg = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<null>((r) => setTimeout(() => r(null), 8000)),
    ]);
    return !!reg?.active;
  });
}

test.describe("PWA: manifest and icons", () => {
  test("manifest is complete and every icon loads", async ({ request }) => {
    const res = await request.get("/manifest.json");
    expect(res.ok()).toBeTruthy();
    const m = await res.json();
    expect(m.name).toContain("Nypun");
    expect(m.short_name).toBeTruthy();
    expect(m.start_url).toMatch(/^\//);
    expect(m.scope ?? "/").toBe("/");
    expect(m.display).toBe("standalone");
    expect(m.theme_color).toMatch(/^#/);
    expect(m.background_color).toMatch(/^#/);
    const sizes = m.icons.map((i: { sizes: string }) => i.sizes);
    expect(sizes).toContain("192x192");
    expect(sizes).toContain("512x512");
    expect(m.icons.some((i: { purpose?: string }) => i.purpose?.includes("maskable"))).toBeTruthy();
    const all = [...m.icons, ...(m.shortcuts ?? []).flatMap((s: { icons?: unknown[] }) => s.icons ?? [])] as { src: string }[];
    for (const icon of all) {
      const r = await request.get(icon.src);
      expect(r.ok(), icon.src).toBeTruthy();
      expect(r.headers()["content-type"]).toContain("image/png");
    }
  });

  test("pages link the manifest, theme colour and apple touch icon", async ({ page }) => {
    await page.goto("/login");
    await expect(page.locator('link[rel="manifest"]')).toHaveAttribute("href", /manifest\.json/);
    await expect(page.locator('meta[name="theme-color"]').first()).toHaveAttribute("content", /#/);
    await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveCount(1);
  });

  test("offline fallback page is served", async ({ request }) => {
    const r = await request.get("/offline.html");
    expect(r.ok()).toBeTruthy();
    expect(await r.text()).toContain("offline");
  });
});

test.describe("PWA: offline behaviour", () => {
  test("shows an offline banner and recovers when the connection returns", async ({ page, context }) => {
    await page.goto("/dashboard");
    await expect(page.locator("main")).toBeVisible();
    await context.setOffline(true);
    await expect(page.getByText(/You're offline/)).toBeVisible();
    await context.setOffline(false);
    await expect(page.getByText(/Back online/)).toBeVisible();
  });

  test("service worker serves the offline page and never caches API data", async ({ page, context }) => {
    await page.goto("/dashboard");
    test.skip(!(await swActive(page)), "service worker only registers in a production build");
    await page.reload(); // make sure this page is controlled
    await context.setOffline(true);
    const api = await page.evaluate(async () => {
      const r = await fetch("/api/dashboard");
      return { status: r.status, offline: r.headers.get("x-offline") };
    });
    expect(api).toEqual({ status: 503, offline: "1" });
    const cached = await page.evaluate(async () => {
      const keys = await caches.keys();
      const urls: string[] = [];
      for (const k of keys) for (const req of await (await caches.open(k)).keys()) urls.push(new URL(req.url).pathname);
      return urls;
    });
    expect(cached.filter((u) => u.startsWith("/api/") || !/\.[a-z0-9]+$/i.test(u))).toEqual([]); // no API data, no pages
    await page.goto("/attendance").catch(() => {});
    await expect(page.getByRole("heading", { name: /offline/i })).toBeVisible();
    await context.setOffline(false); // the offline page reloads itself when the connection returns
    await page.waitForURL(/attendance/);
    await expect(page.locator("main")).toBeVisible();
  });
});

test.describe("PWA: offline outbox (employee)", () => {
  test.use({ storageState: ".auth/worker.json" });

  test("an expense claim made offline is kept, then sent once when back online", async ({ page, context }) => {
    const purpose = `PWA offline claim ${Date.now()}`;
    await page.goto("/finance");
    await expect(page.getByRole("button", { name: "Send for approval" })).toBeVisible();
    await context.setOffline(true);
    await page.getByLabel("Category").fill("Travel");
    await page.getByLabel("Amount (₹)").fill("123");
    await page.getByLabel("Purpose").fill(purpose);
    await page.getByRole("button", { name: "Send for approval" }).click();
    await expect(page.getByText(/Saved on this device/)).toBeVisible();
    await expect(page.getByText(/1 waiting to sync/).first()).toBeAttached();

    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.getByText(purpose)).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/waiting to sync/)).toHaveCount(0);
    // Exactly one claim on the server, even though the outbox may retry.
    await page.reload();
    await expect(page.getByText(purpose)).toHaveCount(1);
  });

  test("signing out wipes this device's offline data", async ({ browser }) => {
    // A different employee: signing out revokes every session of that user,
    // and the shared worker1 session is reused by other specs.
    const context = await browser.newContext({ storageState: undefined });
    const page = await context.newPage();
    await page.goto("/login");
    await page.getByLabel("Email", { exact: true }).fill("deepak.nair@nypunhrms.dev");
    await page.getByLabel("Password", { exact: true }).fill("Worker@123");
    await page.getByRole("button", { name: /sign in/i }).click();
    await page.waitForURL(/dashboard/);
    await page.goto("/finance");
    await expect(page.getByRole("button", { name: "Send for approval" })).toBeVisible();
    await context.setOffline(true);
    await page.getByLabel("Category").fill("Food");
    await page.getByLabel("Amount (₹)").fill("10");
    await page.getByLabel("Purpose").fill("Discard on sign-out");
    await page.getByRole("button", { name: "Send for approval" }).click();
    await expect(page.getByText(/Saved on this device/)).toBeVisible();
    await context.setOffline(false);
    // Sign out before the outbox flushes is not guaranteed, so only assert the wipe.
    await page.getByRole("button", { name: /sign out/i }).first().click();
    await page.waitForURL(/login/);
    const left = await page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          const open = indexedDB.open("nypun-offline");
          open.onsuccess = () => {
            const db = open.result;
            if (!db.objectStoreNames.contains("queue")) return resolve(0);
            const count = db.transaction("queue").objectStore("queue").count();
            count.onsuccess = () => resolve(count.result);
            count.onerror = () => resolve(-1);
          };
          open.onerror = () => resolve(-1);
        })
    );
    expect(left).toBe(0);
    await context.close();
  });
});

test.describe("PWA: mobile navigation", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("bottom navigation works and More opens the full menu", async ({ page }) => {
    await page.goto("/dashboard");
    const bar = page.getByRole("navigation", { name: "Quick navigation" });
    await expect(bar).toBeVisible();
    await bar.getByRole("link", { name: "Attendance" }).click();
    await page.waitForURL(/attendance/);
    await expect(bar.getByRole("link", { name: "Attendance" })).toHaveAttribute("aria-current", "page");
    await bar.getByRole("button", { name: "More" }).click();
    const menu = page.getByRole("dialog", { name: "Menu" });
    await expect(menu.getByRole("link", { name: "Reports" })).toBeVisible();
    await menu.getByRole("button", { name: "Close menu" }).click();
    await expect(menu).toHaveCount(0);
  });

  test("touch targets in the header and bottom bar are at least 44px", async ({ page }) => {
    await page.goto("/dashboard");
    const targets = page.locator('header button, nav[aria-label="Quick navigation"] a, nav[aria-label="Quick navigation"] button');
    const n = await targets.count();
    expect(n).toBeGreaterThan(3);
    for (let i = 0; i < n; i++) {
      const box = await targets.nth(i).boundingBox();
      if (!box) continue;
      expect(Math.min(box.width, box.height), `target ${i}`).toBeGreaterThanOrEqual(44);
    }
  });
});

test.describe("Desktop shortcuts", () => {
  test("Alt+number opens the matching menu item", async ({ page }) => {
    await page.goto("/dashboard");
    await expect(page.locator("main")).toBeVisible();
    // Menu order: Dashboard, Approvals, Attendance, ...
    await page.keyboard.press("Alt+3");
    await page.waitForURL(/attendance/);
  });
});
