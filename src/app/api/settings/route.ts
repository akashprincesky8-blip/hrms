import { z } from "zod";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";
import { getCompanySettings } from "@/lib/attendance";
import { DEFAULT_OT_RULES, DEFAULT_LATE_RULES } from "@/lib/rules";

export const GET = handle(async () => {
  const session = await requireAuth();
  const company = await db.company.findUnique({
    where: { id: session.companyId },
    include: { locations: true, settings: true },
  });
  const settings = await getCompanySettings(session.companyId);
  return Response.json({ company, settings, viewer: { role: session.role } });
});

const otRulesSchema = z.object({
  enabled: z.boolean(),
  minMinutesPerBlock: z.number().min(0).max(240),
  roundingMinutes: z.number().min(1).max(60),
  weekdayMultiplier: z.number().min(1).max(4),
  weekOffMultiplier: z.number().min(1).max(4),
  holidayMultiplier: z.number().min(1).max(4),
  nightShiftExtra: z.number().min(0).max(2),
  dailyCapHours: z.number().min(1).max(12),
  weeklyCapHours: z.number().min(1).max(60),
  monthlyCapHours: z.number().min(1).max(200),
  requirePreApproval: z.boolean(),
  autoDetectFromAttendance: z.boolean(),
});

const lateRulesSchema = z.object({
  graceMinutes: z.number().min(0).max(120),
  lateMarksBeforeHalfDay: z.number().min(0).max(30),
  deductionType: z.enum(["NONE", "PER_MINUTE", "LATE_MARK", "HALF_DAY"]),
  perMinuteAmount: z.number().min(0),
  lateMarkAmount: z.number().min(0),
  escalationAfterCount: z.number().min(1).max(30),
  allowRegularization: z.boolean(),
});

const patchSchema = z.object({
  name: z.string().min(1).optional(),
  weekOffDay: z.number().int().min(0).max(6).optional(),
  otRules: otRulesSchema.optional(),
  lateRules: lateRulesSchema.optional(),
});

export const PATCH = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN"]);
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Invalid settings");

  const d = parsed.data;
  if (d.name) {
    await db.company.update({ where: { id: session.companyId }, data: { name: d.name } });
  }

  await db.companySettings.upsert({
    where: { companyId: session.companyId },
    create: {
      companyId: session.companyId,
      otRuleJson: { ...DEFAULT_OT_RULES, ...(d.otRules ?? {}) },
      lateRuleJson: { ...DEFAULT_LATE_RULES, ...(d.lateRules ?? {}) },
      payrollJson: {},
      weekOffDays: d.weekOffDay ?? 0,
    },
    update: {
      ...(d.otRules ? { otRuleJson: d.otRules } : {}),
      ...(d.lateRules ? { lateRuleJson: d.lateRules } : {}),
      ...(d.weekOffDay !== undefined ? { weekOffDays: d.weekOffDay } : {}),
    },
  });

  const settings = await getCompanySettings(session.companyId);
  return Response.json({ settings });
});
