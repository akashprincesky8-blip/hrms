/**
 * Where to go after sign-in: only a same-origin path, never back to /login.
 * Parsing against the current origin (rather than string checks) also
 * rejects `//evil.com`, `/\\evil.com`, `/%5Cevil.com` once decoded by the
 * browser, `javascript:` and absolute URLs to another host. Returns null
 * when the value is not safe.
 */
export function safeNextPath(next: string | null | undefined, origin: string): string | null {
  if (!next || !next.startsWith("/") || next.startsWith("//") || next.includes("\\")) return null;
  let decoded = next;
  try {
    decoded = decodeURIComponent(next);
  } catch {
    return null;
  }
  if (decoded.startsWith("//") || decoded.includes("\\")) return null;
  let url: URL;
  try {
    url = new URL(next, origin);
  } catch {
    return null;
  }
  if (url.origin !== new URL(origin).origin) return null;
  if (url.pathname === "/login" || url.pathname.startsWith("/login/")) return null;
  return `${url.pathname}${url.search}${url.hash}`;
}

/** Pages and APIs that handle their own sign-in, so a 401 there is an answer, not an expired session. */
const SELF_AUTH_PAGES = ["/login", "/platform", "/clock", "/attendance-app", "/change-password"];
const SELF_AUTH_APIS = ["/api/auth/", "/api/platform/", "/api/attendance/terminal", "/api/attendance/sheet"];

const under = (path: string, prefix: string) => prefix.endsWith("/") ? path.startsWith(prefix) : path === prefix || path.startsWith(`${prefix}/`);

/**
 * The /login URL to send a signed-out user to after an API call answered
 * 401, or null when that page/API manages sign-in itself.
 */
export function expiredSessionRedirect(apiUrl: string, location: { pathname: string; search: string; origin: string }): string | null {
  let apiPath: string;
  try {
    apiPath = new URL(apiUrl, location.origin).pathname;
  } catch {
    return null;
  }
  if (SELF_AUTH_APIS.some((prefix) => under(apiPath, prefix))) return null;
  if (SELF_AUTH_PAGES.some((prefix) => under(location.pathname, prefix))) return null;
  const next = safeNextPath(`${location.pathname}${location.search}`, location.origin) ?? "/dashboard";
  return `/login?expired=1&next=${encodeURIComponent(next)}`;
}

let redirecting = false;

/** The shared terminal page marks its calls so the server uses the terminal sign-in (see getPunchSession). */
const terminalHeader = (): Record<string, string> =>
  typeof window !== "undefined" && under(window.location.pathname, "/attendance-app") ? { "x-nypun-terminal": "1" } : {};

export async function api<T = unknown>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { "Content-Type": "application/json", ...terminalHeader(), ...(init?.headers ?? {}) },
  });
  if (!res.ok) {
    let message = "Request failed";
    try {
      const data = await res.json();
      message = data.error || message;
    } catch {
      /* ignore */
    }
    if (res.status === 401 && typeof window !== "undefined") {
      // The session expired or was revoked: go to sign-in once, then come back.
      const target = expiredSessionRedirect(url, window.location);
      if (target && !redirecting) {
        redirecting = true;
        window.location.assign(target);
      }
    }
    throw new Error(message);
  }
  return res.json() as Promise<T>;
}

/** Multipart upload (no JSON content type). Decodes base64 in the browser. */
export async function FILES<T = unknown>(url: string, fields: Record<string, string | { name: string; type: string; data: string }>) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === "string") form.set(key, value);
    else form.set(key, new File([Uint8Array.from(atob(value.data), (c) => c.charCodeAt(0))], value.name, { type: value.type }));
  }
  const res = await fetch(url, { method: "POST", body: form });
  if (!res.ok) {
    const data = await res.json().catch(() => ({ error: "Upload failed" }));
    throw new Error(data.error || "Upload failed");
  }
  return res.json() as Promise<T>;
}

export function post<T = unknown>(url: string, body: unknown): Promise<T> {
  return api<T>(url, { method: "POST", body: JSON.stringify(body) });
}

export function patch<T = unknown>(url: string, body: unknown): Promise<T> {
  return api<T>(url, { method: "PATCH", body: JSON.stringify(body) });
}

export function del<T = unknown>(url: string): Promise<T> {
  return api<T>(url, { method: "DELETE" });
}

/**
 * Escape one CSV cell. Besides quoting, cells that would be interpreted as
 * a spreadsheet formula (=, +, -, @, tab/CR prefix) are neutralised with a
 * leading apostrophe so HR exports can't execute formulas when opened.
 */
export function escapeCsvCell(v: unknown): string {
  const raw = String(v ?? "");
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replaceAll('"', '""')}"`;
}

/**
 * CSV text for rows whose keys may differ: the header is the union of all
 * keys in first-seen order, and every cell (headers included) is escaped.
 * CRLF line endings, as RFC 4180 and Excel expect.
 */
export function toCsv(rows: Record<string, unknown>[]): string {
  const headers: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!seen.has(key)) {
        seen.add(key);
        headers.push(key);
      }
    }
  }
  return [
    headers.map(escapeCsvCell).join(","),
    ...rows.map((r) => headers.map((h) => escapeCsvCell(r[h])).join(",")),
  ].join("\r\n");
}

/** UTF-8 byte-order mark: without it Excel decodes CSV as ANSI and garbles ₹ and Devanagari. */
export const CSV_BOM = "\uFEFF";

export function downloadCsv(filename: string, rows: Record<string, unknown>[]) {
  if (rows.length === 0) return;
  const blob = new Blob([CSV_BOM + toCsv(rows)], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  // Revoking synchronously can cancel the download in some browsers.
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** Collect stable, numbered pages for existing registers and complete CSV exports. */
export async function register<T, K extends string>(url: string, key: K): Promise<T & { [P in K]: unknown[] }> {
  type Page = T & { [P in K]: unknown[] } & { totalPages?: number; pagination?: {totalPages:number} };
  const first = await api<Page>(url);
  for (let page = 2; page <= (first.totalPages ?? first.pagination?.totalPages ?? 1); page++) {
    const next = await api<Page>(`${url}${url.includes('?') ? '&' : '?'}page=${page}`);
    first[key].push(...next[key]);
  }
  return first;
}
