import { z } from "zod";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";

type Ctx = { params: Promise<{ id: string }> };

const reviewSchema = z.object({
  status: z.enum(["APPROVED", "REJECTED", "CANCELLED"]),
  note: z.string().optional(),
});

export const PATCH = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth();
  const { id } = await ctx.params;
  const parsed = reviewSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Invalid review");

  const { status, note } = parsed.data;
  const request = await db.leaveRequest.findUnique({ where: { id } });
  if (!request) return jsonError("Leave request not found", 404);
  if (request.status !== "PENDING") return jsonError("This request was already reviewed");

  const isApprover = ["ADMIN", "HR", "MANAGER"].includes(session.role);
  const isOwner = session.employeeId && request.employeeId === session.employeeId;

  // Approvers may approve/reject/cancel; employees may only cancel their own pending request.
  if (!isApprover) {
    if (!isOwner) return jsonError("You do not have permission for this action", 403);
    if (status !== "CANCELLED") return jsonError("You can only cancel your own request", 403);
  }

  const updated = await db.leaveRequest.update({
    where: { id },
    data: {
      status: status,
      reviewerId: session.employeeId,
      reviewedAt: new Date(),
      reviewNote: note,
    },
  });

  // Adjust the balance: pending → used (approved) or back (rejected/cancelled)
  const year = request.startDate.getFullYear();
  const balance = await db.leaveBalance.findUnique({
    where: { employeeId_leaveTypeId_year: { employeeId: request.employeeId, leaveTypeId: request.leaveTypeId, year } },
  });
  if (balance) {
    if (status === "APPROVED") {
      await db.leaveBalance.update({
        where: { id: balance.id },
        data: { pending: { decrement: request.days }, used: { increment: request.days } },
      });
    } else {
      await db.leaveBalance.update({
        where: { id: balance.id },
        data: { pending: { decrement: request.days } },
      });
    }
  }

  // Mark attendance ON_LEAVE for each day in the range (max 31 days, skip existing records)
  if (status === "APPROVED" && !request.isHalfDay) {
    const cursor = new Date(request.startDate);
    for (let i = 0; i < 31 && cursor <= request.endDate; i++) {
      const day = new Date(cursor);
      await db.attendanceRecord.upsert({
        where: { employeeId_date: { employeeId: request.employeeId, date: day } },
        create: {
          companyId: session.companyId,
          employeeId: request.employeeId,
          date: day,
          status: "ON_LEAVE",
          notes: `Approved leave: ${request.reason}`,
        },
        update: { status: "ON_LEAVE" },
      });
      cursor.setDate(cursor.getDate() + 1);
    }
  }

  return Response.json({ request: updated });
});
