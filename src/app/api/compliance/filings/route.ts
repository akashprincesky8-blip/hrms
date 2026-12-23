import { createHash } from "node:crypto";
import { z } from "zod";
import type { FilingKind, FilingStatus, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError, handle, jsonError } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { getCompanySettings } from "@/lib/attendance";
import { normalizeStateCode } from "@/lib/plant-scope";
import type { PayrollRules } from "@/lib/rules";
import { ruleFor } from "@/lib/statutory-rules";
import { monthSchema } from "@/lib/validation";
import {
  buildEsiReturn, buildLwfReturn, buildPfEcr, buildPtReturn, resolveEsiRates, resolvePfRates, resolvePtSlabs,
  slipState, toFilingSlip, type BuiltFile, type FilingSlip,
} from "@/lib/statutory-files";
import { FILING_SELECT, accessibleStates, canAccess, filingSession } from "./access";

/**
 * Statutory return files (PF ECR, ESI, PT, LWF) generated from an approved
 * payroll run. Files are downloaded by HR and uploaded on the government
 * portals by hand; nothing here contacts a portal.
 *
 * GET  ?kind&period&status — filings (without file content), newest first.
 * POST { kind, month, state?, supersedeFiled?, reason? } — build and store a
 *      file from the LOCKED (approved) run of that month. A current filing for
 *      the same kind, period and state is marked SUPERSEDED in the same
 *      transaction; a FILED or PAID one only with supersedeFiled and a reason.
 *      Blocking problems (e.g. a PF member without UAN) return 422 with the list
 *      and store nothing.
 */

const GENERATED_KINDS = ["PF_ECR", "ESI_RETURN", "PT_RETURN", "LWF_RETURN"] as const;
type GeneratedKind = (typeof GENERATED_KINDS)[number];
const STATE_KINDS = new Set<GeneratedKind>(["PT_RETURN", "LWF_RETURN"]);
const KINDS: FilingKind[] = ["PF_ECR", "ESI_RETURN", "PT_RETURN", "LWF_RETURN", "TDS_24Q"];
const STATUSES: FilingStatus[] = ["GENERATED", "FILED", "PAID", "SUPERSEDED"];

const generateSchema = z.object({
  kind: z.enum(GENERATED_KINDS, { error: "Choose PF ECR, ESI, PT or LWF (TDS returns are prepared from the TDS register)" }),
  month: monthSchema,
  state: z.string().trim().max(3).nullable().optional(),
  supersedeFiled: z.boolean().optional(),
  reason: z.string().trim().max(500).optional(),
});

export const GET = handle(async (req) => {
  const session = await filingSession();
  const url = new URL(req.url);
  const kind = url.searchParams.get("kind") || undefined;
  const period = url.searchParams.get("period") || undefined;
  const status = url.searchParams.get("status") || undefined;
  if (kind && !KINDS.includes(kind as FilingKind)) return jsonError("Unknown return type");
  if (period && !monthSchema.safeParse(period).success) return jsonError("Period must be in YYYY-MM format");
  if (status && !STATUSES.includes(status as FilingStatus)) return jsonError("Unknown status");
  const states = await accessibleStates(session);
  const filings = await db.statutoryFiling.findMany({
    where: {
      companyId: session.companyId,
      ...(kind ? { kind: kind as FilingKind } : {}),
      ...(period ? { period } : {}),
      ...(status ? { status: status as FilingStatus } : {}),
      ...(states ? { state: { in: [...states] } } : {}),
    },
    select: FILING_SELECT,
    orderBy: [{ period: "desc" }, { generatedAt: "desc" }],
    take: 300,
  });
  const ids = [...new Set(filings.flatMap((f) => [f.generatedById, f.filedById]).filter((v): v is string => !!v))];
  const users = ids.length ? await db.user.findMany({ where: { companyId: session.companyId, id: { in: ids } }, select: { id: true, email: true, employee: { select: { firstName: true, lastName: true } } } }) : [];
  const [locations, runs] = await Promise.all([
    db.location.findMany({ where: { companyId: session.companyId, state: { not: null } }, select: { state: true } }),
    db.payrollRun.findMany({ where: { companyId: session.companyId }, select: { month: true, status: true, approvedAt: true }, orderBy: { month: "desc" }, take: 24 }),
  ]);
  const plantStates = [...new Set(locations.map((l) => (l.state ? normalizeStateCode(l.state) : null)).filter((s): s is string => !!s && canAccess(states, s)))].sort();
  return Response.json({
    filings,
    people: Object.fromEntries(users.map((u) => [u.id, u.employee ? `${u.employee.firstName} ${u.employee.lastName}`.trim() : u.email])),
    states: plantStates,
    runs,
    allPlants: states === null,
  });
});

function lastDayOf(month: string) {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0));
}

/** Payroll rules the run was calculated with (its settings snapshot), else today's company rules. */
async function runPayrollRules(companyId: string, totals: Prisma.JsonValue | null): Promise<{ rules: PayrollRules; snapshot: boolean }> {
  const snap = (totals as { settingsSnapshot?: { payrollRules?: Partial<PayrollRules> } } | null)?.settingsSnapshot?.payrollRules;
  const current = (await getCompanySettings(companyId)).payrollRules;
  if (snap && typeof snap.workingDaysPerMonth === "number" && typeof snap.pfEmployeeRate === "number") return { rules: { ...current, ...snap } as PayrollRules, snapshot: true };
  return { rules: current, snapshot: false };
}

export const POST = handle(async (req) => {
  const session = await filingSession();
  const parsed = generateSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(parsed.error.issues[0]?.message ?? "Invalid request");
  const { kind, month, supersedeFiled, reason } = parsed.data;
  const companyId = session.companyId;

  let state: string | null = null;
  if (STATE_KINDS.has(kind)) {
    state = parsed.data.state ? normalizeStateCode(parsed.data.state) : null;
    if (!state) return jsonError("Choose the state this return is for");
  } else if (parsed.data.state) {
    return jsonError("PF and ESI returns are company-wide; leave the state empty");
  }
  const states = await accessibleStates(session);
  if (states && !state) throw new ApiError(403, "Company-wide PF and ESI returns need access to every plant");
  if (!canAccess(states, state)) throw new ApiError(403, `You do not have access to every plant in ${state}`);
  if (supersedeFiled && (!reason || reason.length < 10)) return jsonError("Give a reason of at least 10 characters for replacing a return that was already filed");

  const run = await db.payrollRun.findUnique({ where: { companyId_month: { companyId, month } } });
  if (!run) return jsonError(`There is no payroll run for ${month}`, 404);
  if (run.status !== "LOCKED" || !run.approvedAt) {
    const why = run.status === "COMPLETED" ? "is calculated but not approved yet" : `is ${run.status.toLowerCase()}`;
    return jsonError(`Payroll for ${month} ${why}. Statutory files are generated only from approved payroll; approve the run first.`, 409);
  }

  const rows = await db.payslip.findMany({
    where: { payrollRunId: run.id, payrollRun: { companyId } },
    select: {
      grossEarnings: true, otPay: true, lopDays: true, componentsJson: true,
      employee: {
        select: {
          employeeCode: true, firstName: true, lastName: true, uanNumber: true, esiNumber: true, gender: true,
          dateOfBirth: true, dateOfJoining: true, dateOfLeaving: true, location: { select: { state: true } },
          separations: { where: { stage: { in: ["RELIEVED", "CLOSED"] } }, orderBy: { createdAt: "desc" }, take: 1, select: { type: true } },
        },
      },
    },
    orderBy: { employee: { employeeCode: "asc" } },
  });
  const slips: FilingSlip[] = rows.map((r) => toFilingSlip(r, {
    employeeCode: r.employee.employeeCode,
    name: `${r.employee.firstName} ${r.employee.lastName}`.trim(),
    uanNumber: r.employee.uanNumber, esiNumber: r.employee.esiNumber, gender: r.employee.gender,
    dateOfBirth: r.employee.dateOfBirth, dateOfJoining: r.employee.dateOfJoining, dateOfLeaving: r.employee.dateOfLeaving,
    separationType: r.employee.separations[0]?.type ?? null,
    state: r.employee.location?.state ? normalizeStateCode(r.employee.location.state) : null,
  }));

  const { rules: payroll, snapshot } = await runPayrollRules(companyId, run.totalsJson);
  const ctx = { month, workingDaysPerMonth: payroll.workingDaysPerMonth };
  const on = lastDayOf(month);
  let built: BuiltFile;
  const extra: { message: string; blocking: boolean }[] = [];
  if (kind === "PF_ECR") {
    const rule = await ruleFor(db, { companyId, kind: "PF", on });
    built = buildPfEcr(slips, ctx, resolvePfRates(rule, payroll));
  } else if (kind === "ESI_RETURN") {
    const rule = await ruleFor(db, { companyId, kind: "ESI", on });
    built = buildEsiReturn(slips, ctx, resolveEsiRates(rule, payroll));
  } else {
    const inState = slips.filter((s) => slipState(s) === state);
    const unplaced = slips.filter((s) => !slipState(s)).length;
    if (unplaced) extra.push({ message: `${unplaced} employee(s) on this payroll have no plant state and are not in any state return. Assign their plant to include them.`, blocking: false });
    if (!inState.length) return jsonError(`No employee on the ${month} payroll belongs to a plant in ${state}`, 422);
    if (kind === "PT_RETURN") {
      const rule = await ruleFor(db, { companyId, kind: "PT", state, on });
      if (!rule) extra.push({ message: `No published PT rule for ${state}: slabs taken from the company payroll rules. Publish the ${state} PT rule for an exact return.`, blocking: false });
      built = buildPtReturn(inState, { ...ctx, state: state! }, resolvePtSlabs(rule, payroll, Number(month.slice(5))));
    } else {
      const rule = await ruleFor(db, { companyId, kind: "LWF", state, on });
      if (!rule) return Response.json({ error: `No published LWF rule for ${state} in force on ${on.toISOString().slice(0, 10)}. LWF return skipped: publish the ${state} LWF rule first if LWF applies.`, skipped: true }, { status: 422 });
      built = buildLwfReturn(inState, { ...ctx, state: state! }, rule);
    }
  }
  if (!snapshot) extra.push({ message: "This run has no settings snapshot: today's company payroll rules were used for the working-day denominator and fallback rates.", blocking: false });
  const errors = [...extra, ...built.errors];
  const blocking = errors.filter((e) => e.blocking);
  if (blocking.length) {
    return Response.json({ error: `${blocking.length} problem(s) must be fixed before this file can be generated`, errors }, { status: 422 });
  }
  if (built.rowCount === 0) return Response.json({ error: "No employee on this payroll falls in this return; nothing to file", errors }, { status: 422 });

  const sha = createHash("sha256").update(built.content, "utf8").digest("hex");
  const totals = { ...built.totals, warnings: errors.filter((e) => !e.blocking) } as unknown as Prisma.InputJsonObject;
  const result = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`filing:${companyId}:${kind}:${month}:${state ?? ""}`}))`;
    const previous = await tx.statutoryFiling.findFirst({ where: { companyId, kind, period: month, state, status: { not: "SUPERSEDED" } }, select: { id: true, status: true, fileSha256: true } });
    if (previous && previous.status !== "GENERATED" && !supersedeFiled) {
      throw new ApiError(409, `The ${month} return is already ${previous.status.toLowerCase()}. Replacing it needs "supersede filed" and a reason; file the revised return on the portal as a correction.`);
    }
    if (previous) {
      const done = await tx.statutoryFiling.updateMany({ where: { id: previous.id, status: previous.status }, data: { status: "SUPERSEDED" } });
      if (done.count !== 1) throw new ApiError(409, "This return changed while you were working; reload and try again");
    }
    const filing = await tx.statutoryFiling.create({
      data: {
        companyId, kind, period: month, state, payrollRunId: run.id, fileName: built.fileName, content: built.content,
        fileSha256: sha, rowCount: built.rowCount, totalsJson: totals, generatedById: session.sub,
        notes: previous && previous.status !== "GENERATED" ? `Replaces a ${previous.status.toLowerCase()} return: ${reason}` : null,
      },
      select: FILING_SELECT,
    });
    await writeAudit({
      companyId, userId: session.sub, action: "STATUTORY_FILING_GENERATED", entity: "StatutoryFiling", entityId: filing.id,
      // Aggregates only: the file itself (UAN, IP numbers, wages) is never logged.
      meta: {
        kind, period: month, state, payrollRunId: run.id, rowCount: built.rowCount, sha256: sha, rateSource: built.totals.rateSource.label,
        warnings: errors.length,
        ...(previous ? { supersededId: previous.id, supersededStatus: previous.status, supersededSha256: previous.fileSha256 } : {}),
        ...(previous && previous.status !== "GENERATED" ? { reason } : {}),
      },
    }, tx);
    return { filing, superseded: previous?.id ?? null };
  }, { maxWait: 10_000, timeout: 30_000 });
  return Response.json({ ...result, errors }, { status: 201 });
});
