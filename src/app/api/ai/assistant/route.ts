import { z } from "zod";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";
import { clientIp } from "@/lib/ratelimit";
import { sharedRateLimit } from "@/lib/ratelimit-server";
import {
  aiComplete,
  assistantSystemPrompt,
  trimHistory,
} from "@/lib/ai";
import { signAssistantMessage, verifyAssistantMessage } from "@/lib/ai-history";
import { dateOnlyInTimeZone, monthStart, todayISO } from "@/lib/utils";
import { getCompanySettings } from "@/lib/attendance";

/**
 * POST /api/ai/assistant — Nypun AI chat, grounded in role-scoped company data.
 * Employees get a personal snapshot; approvers get a company-wide one.
 */

const chatSchema = z.object({
  messages: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string().min(1).max(1200),
        /** HMAC the server attached to its reply; unsigned assistant turns
         *  are dropped before the history reaches the model. */
        sig: z.string().max(200).optional(),
      })
    )
    .min(1)
    .max(24),
});

const isApprover = (role: string) => ["ADMIN", "HR"].includes(role);

async function buildFacts(
  role: string,
  companyId: string,
  employeeId: string | undefined,
  companyName: string,
  timezone: string,
  weekOffDay: number
): Promise<string[]> {
  const now = new Date();
  const dateOnly = dateOnlyInTimeZone(now, timezone);
  const monthStartDate = monthStart(dateOnly.toISOString().slice(0, 7));
  const facts: string[] = [`Company name: ${companyName}`];

  if (isApprover(role)) {
    const [headcount, todayRecords, holidayCount] = await Promise.all([
      db.employee.count({ where: { companyId, status: { in: ["ACTIVE", "ON_LEAVE"] } } }),
      db.attendanceRecord.findMany({ where: { companyId, date: dateOnly }, select: { employeeId: true, status: true } }),
      db.holiday.count({ where: { companyId, date: dateOnly } }),
    ]);
    const count = (s: string) => todayRecords.filter((r) => r.status === s).length;
    const present = todayRecords.filter((r) => ["PRESENT", "LATE", "HALF_DAY"].includes(r.status)).length;

    facts.push(`Active employees: ${headcount}`);
    const missing = holidayCount || dateOnly.getUTCDay() === weekOffDay ? 0 : Math.max(0, headcount - new Set(todayRecords.map((record) => record.employeeId)).size);
    facts.push(
      `Today's attendance: ${present} present, ${count("LATE")} late, ${count("ON_LEAVE")} on leave, ${count("ABSENT") + missing} absent or not punched in`
    );

    const otMonth = await db.overtimeLog.aggregate({
      where: { companyId, date: { gte: monthStartDate }, status: { in: ["AUTO_DRAFT", "APPROVED", "PAID"] } },
      _sum: { actualMinutes: true },
    });
    facts.push(`Overtime logged this month: ${Math.round(((otMonth._sum.actualMinutes ?? 0) / 60) * 10) / 10} hours`);

    const pendingLeaves = await db.leaveRequest.count({ where: { employee: { companyId }, status: "PENDING" } });
    const pendingRegularizations = await db.regularizationRequest.count({
      where: { employee: { companyId }, status: "PENDING" },
    });
    const pendingOt = await db.overtimeLog.count({ where: { companyId, status: { in: ["PENDING", "AUTO_DRAFT"] } } });
    facts.push(`Pending approvals: ${pendingLeaves} leave, ${pendingRegularizations} regularization, ${pendingOt} overtime requests`);

    const departments = await db.department.findMany({
      where: { companyId },
      include: { _count: { select: { employees: { where: { status: "ACTIVE" } } } } },
    });
    if (departments.length > 0) {
      facts.push(`Departments: ${departments.map((d) => `${d.name} (${d._count.employees})`).join(", ")}`);
    }

    const announcements = await db.announcement.findMany({
      where: { companyId },
      orderBy: { publishedAt: "desc" },
      take: 3,
      select: { title: true, publishedAt: true },
    });
    if (announcements.length > 0) {
      facts.push(`Latest announcements: ${announcements.map((a) => `"${a.title}"`).join(", ")}`);
    }
  } else {
    // Personal snapshot only — never expose other employees' data.
    const [myMonthRecords, myPending] = await Promise.all([
      db.attendanceRecord.findMany({
        where: { employeeId: employeeId ?? "", date: { gte: monthStartDate, lte: dateOnly } },
        select: { status: true, workedMinutes: true, otMinutes: true },
      }),
      db.leaveRequest.count({ where: { employeeId: employeeId ?? "", status: "PENDING" } }),
    ]);
    const present = myMonthRecords.filter((r) => ["PRESENT", "LATE", "HALF_DAY"].includes(r.status)).length;
    const workedHours = Math.round((myMonthRecords.reduce((a, r) => a + r.workedMinutes, 0) / 60) * 10) / 10;
    const otHours = Math.round((myMonthRecords.reduce((a, r) => a + r.otMinutes, 0) / 60) * 10) / 10;

    facts.push(
      `My attendance this month: ${present} days present, ${myMonthRecords.filter((r) => r.status === "LATE").length} late, ${myMonthRecords.filter((r) => r.status === "ABSENT").length} absent, ${myMonthRecords.filter((r) => r.status === "ON_LEAVE").length} on leave`
    );
    facts.push(`My worked hours this month: ${workedHours}; overtime: ${otHours} hours`);
    facts.push(`My pending leave requests: ${myPending}`);

    if (employeeId) {
      const year = dateOnly.getUTCFullYear();
      const balances = await db.leaveBalance.findMany({
        where: { employeeId, year },
        include: { leaveType: { select: { name: true } } },
      });
      if (balances.length > 0) {
        facts.push(
          `My leave balances for ${year}: ${balances
            .map((b) => `${b.leaveType.name}: ${Number(b.entitled) + Number(b.carriedForward) - Number(b.used) - Number(b.pending)} remaining of ${Number(b.entitled) + Number(b.carriedForward)}`)
            .join(", ")}`
        );
      }
    }
  }

  const upcomingHoliday = await db.holiday.findFirst({
    where: { companyId, date: { gte: dateOnly } },
    orderBy: { date: "asc" },
    select: { name: true, date: true },
  });
  if (upcomingHoliday) {
    facts.push(`Next holiday: ${upcomingHoliday.name} on ${upcomingHoliday.date.toISOString().slice(0, 10)}`);
  }

  return facts;
}

export const POST = handle(async (req: Request) => {
  const session = await requireAuth();

  const limit = await sharedRateLimit(`ai-assist:${session.sub}:${clientIp(req)}`, 10, 60_000);
  if (!limit.allowed) {
    return Response.json(
      { error: `Too many AI requests — try again in ${limit.retryAfterSeconds}s` },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds ?? 60) } }
    );
  }

  const parsed = chatSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Invalid conversation payload");
  // User turns are the caller's own words; assistant turns are only kept when
  // they carry the signature this server issued with the reply, so a client
  // cannot fabricate history to steer the model.
  const trusted = parsed.data.messages.filter(
    (message) => message.role === "user" || verifyAssistantMessage(message.content, message.sig),
  );
  const history = trimHistory(trusted);
  const last = history[history.length - 1];
  if (!last || last.role !== "user") return jsonError("The last message must be from you");

  const [company, settings] = await Promise.all([
    db.company.findUnique({ where: { id: session.companyId }, select: { name: true } }),
    getCompanySettings(session.companyId),
  ]);
  const facts = await buildFacts(session.role, session.companyId, session.employeeId, company?.name ?? "your company", settings.timezone, settings.weekOffDay);

  const reply = await aiComplete({
    system: assistantSystemPrompt({
      role: session.role,
      companyName: company?.name ?? "your company",
      today: todayISO(new Date(), settings.timezone),
      facts,
    }),
    // Signatures are for the next request's authenticity check, not the model.
    messages: history.map(({ role, content }) => ({ role, content })),
  });

  return Response.json({ reply, sig: signAssistantMessage(reply) });
});
