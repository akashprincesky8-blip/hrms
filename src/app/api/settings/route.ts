import { z } from "zod";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";
import { getCompanySettings } from "@/lib/attendance";
import { DEFAULT_OT_RULES, DEFAULT_LATE_RULES, DEFAULT_PAYROLL_RULES } from "@/lib/rules";
import { writeAudit } from "@/lib/audit";

export const GET = handle(async () => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER"]);
  const company = await db.company.findUnique({
    where: { id: session.companyId },
    include: { locations: true, settings: true },
  });
  const settings = await getCompanySettings(session.companyId);
  if (session.role === "MANAGER") {
    // Managers may view policy settings read-only, but billingJson holds the
    // bank/GSTIN/Tally endpoint and locations hold precise geo-fence coords.
    const { locations, settings: companySettings, ...companyRest } = company ?? { locations: [], settings: null };
    const safeSettings = companySettings ? { ...companySettings, billingJson: {} } : companySettings;
    return Response.json({
      company: {
        ...companyRest,
        locations: locations.map(({ geoLat: _lat, geoLng: _lng, ...rest }) => { void _lat; void _lng; return rest; }),
        settings: safeSettings,
      },
      settings,
      billing: {},
      viewer: { role: session.role },
    });
  }
  return Response.json({ company, settings, billing: company?.settings?.billingJson ?? {}, viewer: { role: session.role } });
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

const payrollRulesSchema = z.object({
  workingDaysPerMonth: z.number().int().min(1).max(31),
  hoursPerDay: z.number().min(1).max(24),
  countryPreset: z.enum(["IN", "NONE"]),
  pfWageCeiling: z.number().min(0),
  pfEmployeeRate: z.number().min(0).max(100),
  esiGrossCeiling: z.number().min(0),
  esiEmployeeRate: z.number().min(0).max(100),
  ptAnnualSlabs: z.array(z.object({ from: z.number().min(0), to: z.number().positive(), monthly: z.number().min(0) })).max(20),
  tdsSlabs: z.array(z.object({ upto: z.number().positive(), rate: z.number().min(0).max(100) })).max(20),
  standardDeduction: z.number().min(0),
});

const timezoneSchema = z.string().min(1).max(80).refine((value) => {
  try { new Intl.DateTimeFormat("en", { timeZone: value }).format(); return true; } catch { return false; }
}, "Invalid IANA timezone");

const billingSchema = z.object({
  companyGstin: z.string().max(15).optional(),
  companyStateCode: z.string().max(2).optional(),
  companyAddress: z.string().max(300).optional(),
  companyBank: z.string().max(200).optional(),
  invoicePrefix: z.string().max(10).optional(),
  tallyEndpoint: z.string().max(200).optional(),
  tallyVersion: z.enum(["erp9", "prime2.0", "prime2.1"]).optional(),
  tallyCompany: z.string().max(120).optional(),
  tallyEducationMode: z.boolean().optional(),
  salesLedger: z.string().max(80).optional(),
  cgstLedger: z.string().max(80).optional(),
  sgstLedger: z.string().max(80).optional(),
  igstLedger: z.string().max(80).optional(),
  roundOffLedger: z.string().max(80).optional(),
  defaultGstRate: z.union([z.literal(0), z.literal(5), z.literal(12), z.literal(18), z.literal(28)]).optional(),
  termsText: z.string().max(1000).optional(),
});

const patchSchema = z.object({
  name: z.string().min(1).optional(),
  timezone: timezoneSchema.optional(),
  enforceGeoFence: z.boolean().optional(),
  weekOffDay: z.number().int().min(0).max(6).optional(),
  otRules: otRulesSchema.optional(),
  lateRules: lateRulesSchema.optional(),
  payrollRules: payrollRulesSchema.optional(),
  billing: billingSchema.optional(),
});

export const PATCH = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN"]);
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Invalid settings");

  const d = parsed.data;
  await db.$transaction(async (tx) => {
  if (d.name || d.timezone) {
    await tx.company.update({
      where: { id: session.companyId },
      data: { ...(d.name ? { name: d.name } : {}), ...(d.timezone ? { timezone: d.timezone } : {}) },
    });
  }

  await tx.companySettings.upsert({
    where: { companyId: session.companyId },
    create: {
      companyId: session.companyId,
      otRuleJson: { ...DEFAULT_OT_RULES, ...(d.otRules ?? {}) },
      lateRuleJson: { ...DEFAULT_LATE_RULES, ...(d.lateRules ?? {}) },
      payrollJson: { ...DEFAULT_PAYROLL_RULES, ...(d.payrollRules ?? {}) },
      enforceGeoFence: d.enforceGeoFence ?? false,
      weekOffDays: d.weekOffDay ?? 0,
      ...(d.billing ? { billingJson: d.billing } : {}),
    },
    update: {
      ...(d.otRules ? { otRuleJson: d.otRules } : {}),
      ...(d.lateRules ? { lateRuleJson: d.lateRules } : {}),
      ...(d.payrollRules ? { payrollJson: d.payrollRules } : {}),
      ...(d.enforceGeoFence !== undefined ? { enforceGeoFence: d.enforceGeoFence } : {}),
      ...(d.weekOffDay !== undefined ? { weekOffDays: d.weekOffDay } : {}),
      ...(d.billing ? { billingJson: d.billing } : {}),
    },
  });

  await writeAudit({ companyId: session.companyId, userId: session.sub, action: "SETTINGS_UPDATED", entity: "CompanySettings", meta: { fields: Object.keys(d) } }, tx);
  });
  const settings = await getCompanySettings(session.companyId);
  return Response.json({ settings });
});
