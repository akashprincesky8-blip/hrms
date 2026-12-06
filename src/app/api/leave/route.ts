import { z } from "zod";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";

const year = new Date().getFullYear();

export const GET = handle(async () => {
  const session = await requireAuth();
  const isApprover = ["ADMIN", "HR", "MANAGER"].includes(session.role);

  const leaveTypes = await db.leaveType.findMany({
    where: { companyId: session.companyId },
    orderBy: { code: "asc" },
  });

  const balances = session.employeeId
    ? await db.leaveBalance.findMany({
        where: { employeeId: session.employeeId, year },
        include: { leaveType: true },
      })
    : [];

  const requests = await db.leaveRequest.findMany({
    where: isApprover
      ? { employee: { companyId: session.companyId } }
      : { employeeId: session.employeeId ?? "" },
    include: {
      employee: { select: { firstName: true, lastName: true, employeeCode: true } },
      leaveType: true,
    },
    orderBy: { createdAt: "desc" },
    take: 200,
  });

  return Response.json({
    leaveTypes,
    balances,
    requests,
    pending: isApprover ? requests.filter((r) => r.status === "PENDING") : [],
    isApprover,
    viewerEmployeeId: session.employeeId,
    year,
  });
});

const applySchema = z.object({
  leaveTypeId: z.string(),
  startDate: z.string(),
  endDate: z.string(),
  isHalfDay: z.boolean().default(false),
  reason: z.string().min(3),
});

export const POST = handle(async (req: Request) => {
  const session = await requireAuth();
  if (!session.employeeId) return jsonError("No employee profile linked to this account", 400);
  const parsed = applySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Invalid leave application");

  const d = parsed.data;
  const start = new Date(`${d.startDate}T00:00:00`);
  const end = new Date(`${d.endDate}T00:00:00`);
  if (end < start) return jsonError("End date must be on or after start date");

  const dayDiff = Math.round((end.getTime() - start.getTime()) / 86400000) + 1;
  const days = d.isHalfDay ? 0.5 : dayDiff;

  const settings = await db.companySettings.findUnique({ where: { companyId: session.companyId } });
  void settings;

  const yearOfStart = start.getFullYear();
  const balance = await db.leaveBalance.findUnique({
    where: { employeeId_leaveTypeId_year: { employeeId: session.employeeId, leaveTypeId: d.leaveTypeId, year: yearOfStart } },
  });
  const entitled = balance ? Number(balance.entitled) + Number(balance.carriedForward) : 0;
  if (balance && Number(balance.used) + Number(balance.pending) + days > entitled) {
    return jsonError(`Insufficient balance: available ${entitled - Number(balance.used) - Number(balance.pending)} days`);
  }

  const request = await db.leaveRequest.create({
    data: {
      employeeId: session.employeeId,
      leaveTypeId: d.leaveTypeId,
      startDate: start,
      endDate: end,
      days,
      isHalfDay: d.isHalfDay,
      reason: d.reason,
      status: "PENDING",
    },
    include: { leaveType: true },
  });

  if (balance) {
    await db.leaveBalance.update({
      where: { id: balance.id },
      data: { pending: { increment: days } },
    });
  }

  return Response.json({ request }, { status: 201 });
});
