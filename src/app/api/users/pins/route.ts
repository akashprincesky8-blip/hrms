import bcrypt from "bcryptjs";
import { randomInt } from "node:crypto";
import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { allOf, approverEmployeeWhere } from "@/lib/plant-scope";

/**
 * PINs for the shared attendance terminal.
 *
 * HR/Admin issue a PIN to an employee who has no smartphone (or no email inbox
 * they can reach at the gate). The plaintext PIN is returned exactly once so it
 * can be handed over in person or printed on a slip; only the bcrypt hash is
 * stored. Nobody can read a PIN back — a forgotten one is reset.
 *
 * `GET`  → who has terminal access, and who is still waiting for a PIN.
 * `POST` `{employeeCode, pin?}` → set or reset (a random 6-digit PIN when the
 *        body omits it), and revoke any existing session of that account.
 * `DELETE ?employeeCode=` → revoke terminal access immediately.
 *
 * New PINs have 6 to 8 digits. PINs issued earlier with 4 or 5 digits keep
 * working at the terminal until they are reset. Every list and lookup is
 * limited to the plants the HR user may access.
 */
export const GET = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const q = new URL(req.url).searchParams.get("q")?.trim().toLowerCase() ?? "";
  const employees = await db.employee.findMany({
    where: allOf(
      { companyId: session.companyId, status: { in: ["ACTIVE", "ON_LEAVE"] } },
      q ? { OR: [{ employeeCode: { contains: q, mode: "insensitive" } }, { firstName: { contains: q, mode: "insensitive" } }, { lastName: { contains: q, mode: "insensitive" } }] } : {},
      await approverEmployeeWhere(session),
    ),
    select: {
      id: true,
      employeeCode: true,
      firstName: true,
      lastName: true,
      department: { select: { name: true } },
      user: { select: { id: true, isActive: true, pinSetAt: true, pinHash: true, lastLoginAt: true } },
    },
    orderBy: { employeeCode: "asc" },
    take: 500,
  });
  const rows = employees.map((e) => ({
    employeeId: e.id,
    employeeCode: e.employeeCode,
    name: `${e.firstName} ${e.lastName}`,
    department: e.department?.name ?? null,
    hasLogin: !!e.user,
    hasPin: !!e.user?.pinHash,
    pinSetAt: e.user?.pinSetAt ?? null,
    lastUsedAt: e.user?.lastLoginAt ?? null,
  }));
  return Response.json({
    rows,
    summary: {
      total: rows.length,
      withPin: rows.filter((r) => r.hasPin).length,
      withoutLogin: rows.filter((r) => !r.hasLogin).length,
    },
    policy: { minPinLength: MIN_PIN, maxPinLength: MAX_PIN, shortPinsValidUntilReset: true },
  });
});

const MIN_PIN = 6;
const MAX_PIN = 8;
const bodySchema = z.object({
  employeeCode: z.string().trim().min(1).max(40),
  /** 6–8 digits; omitted means "generate one and show it once". */
  pin: z.string().trim().regex(/^\d{6,8}$/, "Use 6 to 8 digits").optional(),
});

export const POST = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(parsed.error.issues[0]?.message ?? "Enter an employee code and a 6–8 digit PIN");
  const employee = await db.employee.findFirst({
    where: allOf(
      { companyId: session.companyId, employeeCode: parsed.data.employeeCode.trim().toUpperCase(), status: { in: ["ACTIVE", "ON_LEAVE"] } },
      await approverEmployeeWhere(session),
    ),
    select: { id: true, employeeCode: true, firstName: true, lastName: true, user: { select: { id: true } } },
  });
  if (!employee) throw new ApiError(404, "Employee not found or not active");
  if (!employee.user) throw new ApiError(409, "Create a login for this employee first so the terminal can recognise them");

  // Avoid obvious PINs when the system picks one, and never reuse a trivially
  // guessable sequence the employee could not change themselves.
  const pin = parsed.data.pin ?? pickPin();
  const pinHash = await bcrypt.hash(pin, 12);
  await db.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: employee.user!.id },
      data: { pinHash, pinSetAt: new Date() },
    });
    await writeAudit({
      companyId: session.companyId,
      userId: session.sub,
      action: "TERMINAL_PIN_SET",
      entity: "User",
      entityId: employee.user!.id,
      meta: { employeeCode: employee.employeeCode, generated: !parsed.data.pin },
    }, tx);
  });
  return Response.json({
    employee: { code: employee.employeeCode, name: `${employee.firstName} ${employee.lastName}` },
    pin,
    note: "Show this once, hand it over in person or print a slip. It cannot be read again.",
  });
});

export const DELETE = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const code = new URL(req.url).searchParams.get("employeeCode")?.trim().toUpperCase();
  if (!code) return jsonError("Employee code missing");
  const employee = await db.employee.findFirst({
    where: allOf({ companyId: session.companyId, employeeCode: code }, await approverEmployeeWhere(session)),
    select: { id: true, user: { select: { id: true } } },
  });
  if (!employee?.user) throw new ApiError(404, "Employee or login not found");
  await db.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: employee.user!.id },
      // Clearing the PIN also ends any session already open on the terminal.
      data: { pinHash: null, pinSetAt: null },
    });
    await writeAudit({
      companyId: session.companyId,
      userId: session.sub,
      action: "TERMINAL_PIN_REVOKED",
      entity: "User",
      entityId: employee.user!.id,
      meta: { employeeCode: code },
    }, tx);
  });
  return Response.json({ ok: true });
});

/** 6-digit PIN that avoids repeats (111111) and simple runs (123456, 654321). */
function pickPin() {
  for (let attempt = 0; attempt < 50; attempt++) {
    const value = String(randomInt(100000, 1000000));
    const digits = [...value].map(Number);
    const ascending = digits.every((d, i) => i === 0 || d === digits[i - 1] + 1);
    const descending = digits.every((d, i) => i === 0 || d === digits[i - 1] - 1);
    if (new Set(digits).size >= 4 && !ascending && !descending) return value;
  }
  return String(randomInt(100000, 1000000));
}
