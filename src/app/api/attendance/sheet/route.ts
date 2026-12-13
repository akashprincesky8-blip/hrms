import bcrypt from "bcryptjs";
import { db } from "@/lib/db";
import { ApiError, handle, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { trustedClientIp } from "@/lib/ratelimit";
import { sharedRateLimit } from "@/lib/ratelimit-server";

/**
 * "I forgot my PIN" without a phone.
 *
 * A worker who has no smartphone has no inbox to receive a reset link, so the
 * shared terminal hands out an **attendance slip**: a short one-time token.
 *
 *   1. `issue`   — the worker prints/shows the slip at the HR desk.
 *   2. `confirm` — HR (Admin/HR session) confirms that slip. Only then may it be
 *                  used, and the confirmation is audited.
 *   3. `reset`   — the worker types a new PIN on the terminal. The slip is
 *                  single-use, expires in 30 minutes, and every other session of
 *                  that account is revoked.
 *
 * No step can be skipped: a printed slip alone cannot change a PIN, and HR
 * confirming a token never sees or chooses the worker's new PIN.
 */
const WINDOW_MS = 30 * 60 * 1000;

export const POST = handle(async (req: Request) => {
  const body = (await req.json().catch(() => ({}))) as { action?: string; token?: string; code?: string; pin?: string };

  if (body.action === "confirm" || body.action === "preview") {
    const session = await requireAuth(["ADMIN", "HR"]);
    const token = normalize(body.token);
    if (token.length < 6) return jsonError("Enter the slip token shown on the terminal");
    const slip = await db.punchVerification.findFirst({
      where: { tokenHash: slipKey(token, session.companyId), companyId: session.companyId, purpose: "PIN_RESET", consumedAt: null, expiresAt: { gt: new Date() } },
    });
    if (!slip) throw new ApiError(409, "This slip is unknown, expired or already used");
    // HR must see whose slip it is (and check their ID) before confirming.
    const employee = await db.employee.findFirstOrThrow({
      where: { id: slip.employeeId, companyId: session.companyId },
      select: { employeeCode: true, firstName: true, lastName: true },
    });
    const who = { code: employee.employeeCode, name: `${employee.firstName} ${employee.lastName}` };
    if (body.action === "preview") return Response.json({ employee: who });
    await db.$transaction(async (tx) => {
      // Confirmation is a state change, not a consumption: the worker still has
      // to set a new PIN on the terminal within the next 15 minutes.
      const claimed = await tx.punchVerification.updateMany({
        where: { id: slip.id, purpose: "PIN_RESET", consumedAt: null },
        data: { purpose: "PIN_RESET_CONFIRMED", consumedAt: new Date() },
      });
      if (!claimed.count) throw new ApiError(409, "This slip was already confirmed");
      await writeAudit({
        companyId: session.companyId,
        userId: session.sub,
        action: "PIN_RESET_CONFIRMED",
        entity: "PunchVerification",
        entityId: slip.id,
        meta: { employeeId: slip.employeeId },
      }, tx);
    });
    return Response.json({ ok: true, employee: who, next: `${who.name} (${who.code}) can now set a new PIN on the terminal (valid 15 minutes).` });
  }

  if (body.action === "reset") {
    const token = normalize(body.token);
    const pin = String(body.pin ?? "");
    // No session is required: the HR-confirmed slip itself binds which employee
    // may reset, so a worker can do this from the code screen after a mistyped PIN.
    if (!/^\d{4,8}$/.test(pin)) return jsonError("Choose a PIN of 4 to 8 digits");
    if (token.length < 6) return jsonError("Enter the slip token");
    const ip = trustedClientIp(req);
    if (ip) {
      const limit = await sharedRateLimit(`pin-reset:${ip}`, 20, WINDOW_MS);
      if (!limit.allowed) return Response.json({ error: "Too many attempts. Ask HR for help." }, { status: 429 });
    }

    // Slip tokens are 8 random characters (~40 bits) and must also have been
    // confirmed by HR within 15 minutes, so guessing one is impractical.
    const slip = await db.punchVerification.findFirst({
      where: { tokenHash: { startsWith: `${token}:` }, purpose: "PIN_RESET_CONFIRMED", consumedAt: { gte: new Date(Date.now() - 15 * 60 * 1000) } },
    });
    if (!slip) throw new ApiError(409, "Ask HR to confirm your attendance slip first");
    const employee = await db.employee.findFirst({
      where: { id: slip.employeeId, companyId: slip.companyId, status: { in: ["ACTIVE", "ON_LEAVE"] } },
      select: { id: true, companyId: true, userId: true },
    });
    if (!employee?.userId) throw new ApiError(409, "No login is linked to this employee. Ask HR.");
    const pinHash = await bcrypt.hash(pin, 12);
    await db.$transaction(async (tx) => {
      // Claim the slip first, atomically: two concurrent resets cannot both use it.
      const claimed = await tx.punchVerification.updateMany({
        where: { id: slip.id, purpose: "PIN_RESET_CONFIRMED" },
        data: { purpose: "PIN_RESET_USED" },
      });
      if (!claimed.count) throw new ApiError(409, "This slip was already used");
      await tx.user.update({
        where: { id: employee.userId! },
        // Bumps the token version: any forgotten-PIN session elsewhere ends now.
        data: { pinHash, pinSetAt: new Date(), tokenVersion: { increment: 1 } },
      });
      await writeAudit({
        companyId: employee.companyId,
        userId: employee.userId!,
        action: "PIN_RESET_COMPLETED",
        entity: "User",
        entityId: employee.userId!,
      }, tx);
    });
    return Response.json({ ok: true });
  }

  // `issue` (default): the worker asks the terminal for a slip. The answer
  // is identical whether or not the code exists or has a PIN (a token is
  // always shown), so nobody can enumerate employees or names from here.
  const ip = trustedClientIp(req);
  if (ip) {
    const limit = await sharedRateLimit(`pin-slip:${ip}`, 40, WINDOW_MS);
    if (!limit.allowed) return Response.json({ error: "Too many slips from this device. Wait a few minutes." }, { status: 429 });
  }
  const code = normalize(body.code);
  if (!code) return jsonError("Enter your employee code first");
  const token = randomSlipToken();
  // Codes are unique per company, not globally: each company with this code
  // gets its own slip, and only that company's HR can confirm it.
  const employees = await db.employee.findMany({
    where: { employeeCode: code, status: { in: ["ACTIVE", "ON_LEAVE"] }, user: { isActive: true, pinHash: { not: null } }, company: { isSuspended: false } },
    select: { id: true, companyId: true },
    take: 5,
  });
  for (const employee of employees) {
    await db.punchVerification.create({
      data: {
        companyId: employee.companyId,
        employeeId: employee.id,
        tokenHash: slipKey(token, employee.companyId),
        purpose: "PIN_RESET",
        moment: "OUT",
        expiresAt: new Date(Date.now() + WINDOW_MS),
      },
    });
    await writeAudit({
      companyId: employee.companyId,
      userId: undefined,
      action: "PIN_RESET_SLIP_ISSUED",
      entity: "Employee",
      entityId: employee.id,
    }).catch(() => undefined);
  }
  return Response.json({
    token,
    expiresInMinutes: 30,
    message: "Show this slip to HR with your ID card. If HR cannot find it, ask them to check your employee code.",
  });
});

/** Slip rows are stored per company so a shared code never crosses tenants. */
const slipKey = (token: string, companyId: string) => `${token}:${companyId}`;

const normalize = (value?: string) => String(value ?? "").trim().toUpperCase();

/** Short, readable token without 0/O/1/I so HR can read it off a screen. */
function randomSlipToken() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}
