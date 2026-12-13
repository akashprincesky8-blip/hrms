import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { db } from "@/lib/db";
import { ApiError, handle, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";

type Ctx = { params: Promise<{ id: string }> };

/**
 * Create an EMPLOYEE login for someone added without one. The one-time
 * password is returned once and must be changed at first sign-in, exactly as
 * when the login is created together with the employee.
 */
export const POST = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const { id } = await ctx.params;
  const temporaryPassword = `Np!${randomBytes(9).toString("base64url")}`;
  const passwordHash = await bcrypt.hash(temporaryPassword, 12);
  const email = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Employee" WHERE id = ${id} FOR UPDATE`;
    const employee = await tx.employee.findFirst({ where: { id, companyId: session.companyId } });
    if (!employee) throw new ApiError(404, "Employee not found");
    if (employee.userId) throw new ApiError(409, "This employee already has a login");
    if (employee.status === "EXITED") throw new ApiError(409, "Rehire the employee before creating a login");
    const email = employee.email.toLowerCase();
    if (await tx.user.count({ where: { email } })) throw new ApiError(409, "Another login already uses this email");
    const user = await tx.user.create({
      data: { email, passwordHash, role: "EMPLOYEE", companyId: session.companyId, mustChangePassword: true },
    });
    await tx.employee.update({ where: { id }, data: { userId: user.id } });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "EMPLOYEE_LOGIN_CREATED", entity: "Employee", entityId: id }, tx);
    return email;
  });
  return Response.json({ email, temporaryPassword });
});
