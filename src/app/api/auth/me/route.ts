import { db } from "@/lib/db";
import { handle, requireAuth } from "@/lib/api";

export const GET = handle(async () => {
  // The shared terminal reads this to greet the worker; it returns their own
  // profile only, so a punch-only session is enough.
  const session = await requireAuth(undefined, { allowCodeSession: true });
  const user = await db.user.findUnique({
    where: { id: session.sub },
    include: {
      employee: {
        include: { department: true, designation: true, location: true, defaultShift: true },
      },
      company: true,
    },
  });
  if (!user) return Response.json({ error: "Not found" }, { status: 404 });

  return Response.json({
    user: {
      id: user.id,
      email: user.email,
      role: user.role,
      company: { id: user.company.id, name: user.company.name, currency: user.company.currency },
      employee: user.employee
        ? {
            id: user.employee.id,
            name: `${user.employee.firstName} ${user.employee.lastName}`,
            code: user.employee.employeeCode,
            department: user.employee.department?.name,
            designation: user.employee.designation?.title,
            location: user.employee.location?.name,
            shift: user.employee.defaultShift?.name,
          }
        : null,
    },
  });
});
