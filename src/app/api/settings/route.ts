import { encashmentPolicySchema, fnfPolicySchema } from "@/lib/encashment";
import { assetPolicySchema } from "@/lib/assets";
import { disciplinePolicySchema, readDisciplinePolicy } from "@/lib/discipline-pay";
import { ALLOWED_GST_RATES, gstinProblem, stateCodeFromGstin } from "@/lib/billing";
import { issueMessage } from "@/lib/validation";
import { z } from "zod";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";
import { getCompanySettings } from "@/lib/attendance";
import { DEFAULT_OT_RULES, DEFAULT_LATE_RULES, DEFAULT_PAYROLL_RULES } from "@/lib/rules";
import { statutoryTerms } from "@/lib/payroll-inputs";
import { writeAudit } from "@/lib/audit";
import { biometricPolicySchema, resolveBiometricPolicy } from "@/lib/biometrics";
import { permissionScope, requirePermission, scopeAtLeast } from "@/lib/permissions";
import { assertCompanyWide } from "@/lib/plant-scope";
import { publicLocation } from "../locations/_lib";

/** Monthly attendance lock and punch de-duplication (defaults when the company has no settings row). */
function attendanceLockSettings(row?: { attendanceLockRequired: boolean; duplicatePunchMinutes: number } | null) {
  return { attendanceLockRequired: row?.attendanceLockRequired ?? false, duplicatePunchMinutes: row?.duplicatePunchMinutes ?? 2 };
}

/**
 * What the settings page may offer this viewer. The device and PIN sections
 * call APIs that refuse roles without the permission, so their tabs are
 * hidden instead of failing with 403.
 */
async function viewerOf(session: Awaited<ReturnType<typeof requireAuth>>) {
  const devices = await permissionScope(session, "attendance.devices.manage");
  return {
    role: session.role,
    email: session.email,
    canManageDevices: scopeAtLeast(devices, "PLANT"),
    canManagePins: session.role === "ADMIN" || session.role === "HR",
  };
}

export const GET = handle(async () => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER"]);
  const company = await db.company.findUnique({
    where: { id: session.companyId },
    include: { locations: true, settings: true },
  });
  const settings = await getCompanySettings(session.companyId);
  if (session.role === "MANAGER") {
    // Managers may view policy settings read-only, but billingJson holds the
    // bank/GSTIN/Tally endpoint, locations hold geo-fence coordinates and
    // statutory registrations (the same serializer as GET /api/locations),
    // and the plan, trial and paid-until dates are the platform's business.
    const { locations, settings: companySettings, ...companyRest } = company ?? { locations: [], settings: null };
    const { platformPlanId: _plan, trialEndsAt: _trial, paidUntil: _paid, billingCycle: _cycle, createdByPlatformAdminId: _creator, ...companyPublic } =
      companyRest as typeof companyRest & { platformPlanId?: unknown; trialEndsAt?: unknown; paidUntil?: unknown; billingCycle?: unknown; createdByPlatformAdminId?: unknown };
    void [_plan, _trial, _paid, _cycle, _creator];
    const safeSettings = companySettings ? { ...companySettings, billingJson: {} } : companySettings;
    return Response.json({
      company: {
        ...companyPublic,
        locations: locations.map((location) => publicLocation(location)),
        settings: safeSettings,
      },
      settings,
      biometrics: resolveBiometricPolicy(companySettings?.biometricJson),
      attendanceLock: attendanceLockSettings(companySettings),
      disciplinePolicy: readDisciplinePolicy(companySettings?.disciplinePolicyJson),
      billing: {},
      viewer: await viewerOf(session),
    });
  }
  return Response.json({
    company,
    settings,
    biometrics: resolveBiometricPolicy(company?.settings?.biometricJson),
    attendanceLock: attendanceLockSettings(company?.settings),
    disciplinePolicy: readDisciplinePolicy(company?.settings?.disciplinePolicyJson),
    billing: company?.settings?.billingJson ?? {},
    viewer: await viewerOf(session),
  });
});

const otRulesSchema = z.object({
  enabled: z.boolean(),
  minMinutesPerBlock: z.number().min(0).max(240),
  roundingMinutes: z.number().min(1).max(60),
  weekdayMultiplier: z.number().min(1).max(4),
  weekOffMultiplier: z.number().min(1).max(4),
  holidayMultiplier: z.number().min(1).max(4),
  nightShiftExtra: z.number().min(0).max(2),
  minimumMinutes: z.number().int().min(0).max(240),
  dailyCapHours: z.number().min(1).max(12),
  weeklyCapHours: z.number().min(1).max(60),
  monthlyCapHours: z.number().min(1).max(200),
  requirePreApproval: z.boolean(),
  autoDetectFromAttendance: z.boolean(),
  compOffEnabled: z.boolean().optional(),
  compOffRate: z.number().min(0.5).max(3).optional(),
  compOffExpiryDays: z.number().int().min(1).max(365).optional(),
});

const lateRulesSchema = z.object({
  graceMinutes: z.number().min(0).max(120),
  lateMarksBeforeHalfDay: z.number().min(0).max(30),
  deductionType: z.enum(["NONE", "PER_MINUTE", "LATE_MARK", "HALF_DAY"]),
  perMinuteAmount: z.number().min(0),
  lateMarkAmount: z.number().min(0),
  escalationAfterCount: z.number().min(1).max(30),
  allowRegularization: z.boolean(),
  // Below this many worked minutes a shift day is ABSENT, not a half day.
  minHalfDayMinutes: z.number().int().min(0).max(720).optional(),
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
  tdsRebateLimit: z.number().min(0).optional(),
  tdsCessRate: z.number().min(0).max(100).optional(),
  // Company policy (not statutory): leave encashment and F&F notice-pay basis.
  encashment: encashmentPolicySchema.optional(),
  fnf: fnfPolicySchema.optional(),
  // Company policy: a payslip below the notified minimum wage blocks
  // completing and approving the run (default: warning only).
  minWage: z.strictObject({ block: z.boolean() }).optional(),
  // Company policy: total deductions at most this percent of the month's
  // wages; optional deductions beyond it are deferred (default 50, rules.ts).
  maxDeductionPercent: z.number().min(1).max(100).optional(),
});

const leadDays = z.number().int().min(0).max(3650);

const timezoneSchema = z.string().min(1).max(80).refine((value) => {
  try { new Intl.DateTimeFormat("en", { timeZone: value }).format(); return true; } catch { return false; }
}, "Company timezone: use an IANA name such as Asia/Kolkata");

const billingSchema = z.object({
  // Printed on every invoice and exported to Tally: refuse a malformed GSTIN
  // (blank is allowed until the company is registered).
  companyGstin: z.string().trim().toUpperCase().max(15).optional()
    .refine((value) => !value || gstinProblem(value) === null, "Company GSTIN: enter a valid 15-character GSTIN (2-digit state code, PAN, entity number, Z, check character)"),
  companyStateCode: z.string().trim().optional()
    .refine((value) => !value || /^\d{2}$/.test(value), "Company state code: use the 2-digit GST state code, e.g. 27"),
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
  defaultGstRate: z.number().refine((rate) => ALLOWED_GST_RATES.includes(rate), "Use a notified GST rate").optional(),
  termsText: z.string().max(1000).optional(),
}).superRefine((billing, ctx) => {
  // The GSTIN starts with the state code; a mismatch would pick IGST vs
  // CGST+SGST the wrong way on every invoice.
  const fromGstin = stateCodeFromGstin(billing.companyGstin);
  if (fromGstin && billing.companyStateCode && billing.companyStateCode !== fromGstin) {
    ctx.addIssue({ code: "custom", path: ["companyStateCode"], message: `Company state code ${billing.companyStateCode} does not match the GSTIN, which is registered in state ${fromGstin}` });
  }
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
  biometrics: biometricPolicySchema.optional(),
  attendanceLockRequired: z.boolean().optional(),
  duplicatePunchMinutes: z.number().int().min(1).max(30).optional(),
  assetPolicy: assetPolicySchema.optional(),
  // Fines and suspension in payroll (defaults in src/lib/discipline-pay.ts).
  disciplinePolicy: disciplinePolicySchema.optional(),
  // Expiry alert lead times in days (strict here; the reader tolerates old values).
  alertPolicy: z.strictObject({ documents: leadDays, certificates: leadDays, skills: leadDays, licences: leadDays, default: leadDays }).partial().optional(),
});

export const PATCH = handle(async (req: Request) => {
  // settings.manage (administrators by default); company-wide, so a user
  // limited to some plants cannot hold it in practice.
  const session = await requireAuth();
  await requirePermission(session, "settings.manage", "COMPANY");
  if (session.role !== "ADMIN") await assertCompanyWide(session, "Company settings");
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  // Name the field and the rule, as the other settings APIs do.
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid settings"));

  const d = parsed.data;
  // The Tally endpoint is a server-side connection target: administrators only.
  if (d.billing && session.role !== "ADMIN") {
    const before = (await db.companySettings.findUnique({ where: { companyId: session.companyId }, select: { billingJson: true } }))?.billingJson as { tallyEndpoint?: string } | null;
    if ((d.billing.tallyEndpoint ?? "") !== (before?.tallyEndpoint ?? "")) return jsonError("Only an administrator can change the Tally endpoint", 403);
  }
  const current = await getCompanySettings(session.companyId);
  const company = await db.company.findUniqueOrThrow({ where: { id: session.companyId }, select: { country: true } });
  if (d.payrollRules && company.country === "IN" && JSON.stringify(statutoryTerms({ ...current.payrollRules, ...d.payrollRules })) !== JSON.stringify(statutoryTerms(current.payrollRules))) {
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "STATUTORY_CHANGE_DENIED", entity: "CompanySettings" });
    return jsonError("Indian statutory terms require a reviewed compliance migration, not a settings edit", 403);
  }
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
      payrollJson: { ...DEFAULT_PAYROLL_RULES, countryPreset: current.payrollRules.countryPreset, ...(d.payrollRules ?? {}) },
      enforceGeoFence: d.enforceGeoFence ?? false,
      weekOffDays: d.weekOffDay ?? 0,
      ...(d.billing ? { billingJson: d.billing } : {}),
      ...(d.biometrics ? { biometricJson: d.biometrics } : {}),
      ...(d.attendanceLockRequired !== undefined ? { attendanceLockRequired: d.attendanceLockRequired } : {}),
      ...(d.duplicatePunchMinutes !== undefined ? { duplicatePunchMinutes: d.duplicatePunchMinutes } : {}),
      ...(d.assetPolicy ? { assetPolicyJson: d.assetPolicy } : {}),
      ...(d.disciplinePolicy ? { disciplinePolicyJson: d.disciplinePolicy } : {}),
      ...(d.alertPolicy ? { alertPolicyJson: d.alertPolicy } : {}),
    },
    update: {
      // Merge instead of replace: a stale settings form must not wipe a key
      // added by a newer release (it would silently reset to the default).
      ...(d.otRules ? { otRuleJson: { ...current.otRules, ...d.otRules } } : {}),
      ...(d.lateRules ? { lateRuleJson: { ...current.lateRules, ...d.lateRules } } : {}),
      ...(d.payrollRules ? { payrollJson: { ...current.payrollRules, ...d.payrollRules } } : {}),
      ...(d.enforceGeoFence !== undefined ? { enforceGeoFence: d.enforceGeoFence } : {}),
      ...(d.weekOffDay !== undefined ? { weekOffDays: d.weekOffDay } : {}),
      ...(d.billing ? { billingJson: d.billing } : {}),
      ...(d.biometrics ? { biometricJson: d.biometrics } : {}),
      ...(d.attendanceLockRequired !== undefined ? { attendanceLockRequired: d.attendanceLockRequired } : {}),
      ...(d.duplicatePunchMinutes !== undefined ? { duplicatePunchMinutes: d.duplicatePunchMinutes } : {}),
      ...(d.assetPolicy ? { assetPolicyJson: d.assetPolicy } : {}),
      ...(d.disciplinePolicy ? { disciplinePolicyJson: d.disciplinePolicy } : {}),
      ...(d.alertPolicy ? { alertPolicyJson: d.alertPolicy } : {}),
    },
  });

  await writeAudit({ companyId: session.companyId, userId: session.sub, action: "SETTINGS_UPDATED", entity: "CompanySettings", meta: { fields: Object.keys(d) } }, tx);
  });
  const settings = await getCompanySettings(session.companyId);
  const lockRow = await db.companySettings.findUnique({ where: { companyId: session.companyId }, select: { attendanceLockRequired: true, duplicatePunchMinutes: true } });
  return Response.json({ settings, attendanceLock: attendanceLockSettings(lockRow) });
});
