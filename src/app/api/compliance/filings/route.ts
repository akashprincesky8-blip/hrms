import { createHash } from "node:crypto";
import { z } from "zod";
import type { FilingKind, FilingStatus, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { lockKey } from "@/lib/db-lock";
import { ApiError, handle, jsonError } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { getCompanySettings } from "@/lib/attendance";
import { normalizeStateCode } from "@/lib/plant-scope";
import type { PayrollRules } from "@/lib/rules";
import { ruleFor } from "@/lib/statutory-rules";
import { monthSchema } from "@/lib/validation";
import {
  ESTABLISHMENT_CODE_RE, ESTABLISHMENT_LABEL, buildEsiReturn, buildLwfReturn, buildPfEcr, buildPtReturn, establishmentOf,
  filingScopeKey, listEstablishments, payslipPlant, multipleEstablishmentsWarning, normalizeEstablishmentCode, parseFilingScope,
  resolveEsiRates, resolvePfRates, resolvePtSlabs, scopesOverlap, slipState, stateFromPlantToday, toFilingSlip, unassignedWarning,
  type BuiltFile, type FilingSlip,
} from "@/lib/statutory-files";
import {
  FILING_SELECT, GENERATED_KINDS, PLANT_SELECT, STATE_KINDS, accessibleScopes, canAccess, canAccessFiling, filingSession,
  filingWhere, plantScopeKey, withScope,
} from "./access";

/**
 * Statutory return files (PF ECR, ESI, PT, LWF) generated from an approved
 * payroll run. Files are downloaded by HR and uploaded on the government
 * portals by hand; nothing here contacts a portal.
 *
 * GET  ?kind&period&status — filings (without file content), newest first,
 *      plus the establishments of each kind of return (plants grouped by PF
 *      establishment code, ESI employer code, PT/LWF registration) and the
 *      plants without a code.
 * POST { kind, month, state?, establishment?, supersedeFiled?, reason? } —
 *      build and store a file from the LOCKED (approved) run of that month.
 *      Without `establishment` the return covers the whole company (PF, ESI)
 *      or state (PT, LWF), as before. With it, only employees whose current
 *      plant carries that code (in that state for PT/LWF).
 *      A current filing that covers the same employees (same kind, period and
 *      state, and the same establishment or a whole-company/state one) is
 *      marked SUPERSEDED in the same transaction; a FILED or PAID one only with
 *      supersedeFiled and a reason. Blocking problems (e.g. a PF member without
 *      UAN) return 422 with the list and store nothing.
 *
 * The establishment is stored in StatutoryFiling.state as "<state>#<code>"
 * (see filingScopeKey), the column the "one current filing" index covers;
 * responses split it into `stateCode` and `establishment`.
 */

const KINDS: FilingKind[] = ["PF_ECR", "ESI_RETURN", "PT_RETURN", "LWF_RETURN", "TDS_24Q"];
const STATUSES: FilingStatus[] = ["GENERATED", "FILED", "PAID", "SUPERSEDED"];

const generateSchema = z.object({
  kind: z.enum(GENERATED_KINDS, { error: "Choose PF ECR, ESI, PT or LWF (TDS returns are prepared from the TDS register)" }),
  month: monthSchema,
  state: z.string().trim().max(3).nullable().optional(),
  establishment: z.string().trim().max(40).nullable().optional(),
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
  const scopes = await accessibleScopes(session);
  const states = scopes?.states ?? null;
  const filings = await db.statutoryFiling.findMany({
    where: {
      companyId: session.companyId,
      ...(kind ? { kind: kind as FilingKind } : {}),
      ...(period ? { period } : {}),
      ...(status ? { status: status as FilingStatus } : {}),
      ...filingWhere(scopes),
    },
    select: FILING_SELECT,
    orderBy: [{ period: "desc" }, { generatedAt: "desc" }],
    take: 300,
  });
  const ids = [...new Set(filings.flatMap((f) => [f.generatedById, f.filedById]).filter((v): v is string => !!v))];
  const users = ids.length ? await db.user.findMany({ where: { companyId: session.companyId, id: { in: ids } }, select: { id: true, email: true, employee: { select: { firstName: true, lastName: true } } } }) : [];
  const [locations, runs, headcount] = await Promise.all([
    db.location.findMany({ where: { companyId: session.companyId }, select: PLANT_SELECT, orderBy: { name: "asc" } }),
    db.payrollRun.findMany({ where: { companyId: session.companyId }, select: { month: true, status: true, approvedAt: true }, orderBy: { month: "desc" }, take: 24 }),
    db.employee.groupBy({ by: ["locationId"], where: { companyId: session.companyId, status: { not: "EXITED" } }, _count: { _all: true } }),
  ]);
  const plantStates = [...new Set(locations.map((l) => (l.state ? normalizeStateCode(l.state) : null)).filter((s): s is string => !!s && canAccess(states, s)))].sort();
  // Establishments per kind of return; a restricted user sees only those whose plants are all theirs, and only their plants without a code.
  const count = new Map(headcount.map((row) => [row.locationId, row._count._all]));
  const plants = locations.map((l) => ({ ...l, state: l.state ? normalizeStateCode(l.state) : null, employees: count.get(l.id) ?? 0 }));
  const establishments = Object.fromEntries(GENERATED_KINDS.map((k) => {
    const listed = listEstablishments(scopes ? plants.filter((p) => scopes.plantIds.has(p.id)) : plants, k, scopes ? 0 : count.get(null) ?? 0);
    return [k, {
      label: ESTABLISHMENT_LABEL[k],
      establishments: listed.establishments.filter((e) => canAccessFiling(scopes, k, e.key)),
      unassigned: listed.unassigned,
    }];
  }));
  return Response.json({
    filings: filings.map(withScope),
    establishments,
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
  const label = ESTABLISHMENT_LABEL[kind];

  let state: string | null = null;
  if (STATE_KINDS.has(kind)) {
    state = parsed.data.state ? normalizeStateCode(parsed.data.state) : null;
    if (!state) return jsonError("Choose the state this return is for");
  } else if (parsed.data.state) {
    return jsonError("PF and ESI returns are company-wide; leave the state empty");
  }
  const establishment = normalizeEstablishmentCode(parsed.data.establishment);
  if (establishment && !ESTABLISHMENT_CODE_RE.test(establishment)) return jsonError(`Enter the ${label} exactly as it is set on the plant`);
  const key = filingScopeKey(state, establishment);
  const scopes = await accessibleScopes(session);
  if (scopes && !key) throw new ApiError(403, "Company-wide PF and ESI returns need access to every plant; choose an establishment whose plants are all yours");
  if (!canAccessFiling(scopes, kind, key)) {
    throw new ApiError(403, establishment ? `You do not have access to every plant with ${label} ${establishment}` : `You do not have access to every plant in ${state}`);
  }
  let establishmentPlants: { id: string; name: string }[] = [];
  if (establishment) {
    const locations = await db.location.findMany({ where: { companyId }, select: PLANT_SELECT, orderBy: { name: "asc" } });
    establishmentPlants = locations.filter((l) => plantScopeKey(l, kind) === key).map((l) => ({ id: l.id, name: l.name }));
    if (!establishmentPlants.length) return jsonError(`No plant${state ? ` in ${state}` : ""} has ${label} ${establishment}. Set it on the plant first.`, 422);
  }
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
      // The plant payroll calculated the slip at; the employee's current plant only for slips from before Stage 6.
      location: { select: PLANT_SELECT },
      employee: {
        select: {
          employeeCode: true, firstName: true, lastName: true, uanNumber: true, esiNumber: true, gender: true,
          dateOfBirth: true, dateOfJoining: true, dateOfLeaving: true, pfApplicable: true, epsEligible: true, location: { select: PLANT_SELECT },
          separations: { where: { stage: { in: ["RELIEVED", "CLOSED"] } }, orderBy: { createdAt: "desc" }, take: 1, select: { type: true } },
        },
      },
    },
    orderBy: { employee: { employeeCode: "asc" } },
  });
  const slips: FilingSlip[] = rows.map((r) => {
    const plant = payslipPlant(r);
    return toFilingSlip(r, {
      employeeCode: r.employee.employeeCode,
      name: `${r.employee.firstName} ${r.employee.lastName}`.trim(),
      uanNumber: r.employee.uanNumber, esiNumber: r.employee.esiNumber, gender: r.employee.gender,
      dateOfBirth: r.employee.dateOfBirth, dateOfJoining: r.employee.dateOfJoining, dateOfLeaving: r.employee.dateOfLeaving,
      separationType: r.employee.separations[0]?.type ?? null,
      // PF membership flags (statutory-files.ts reports a PF deduction for a non-member with a warning and zeroes EPS when not eligible).
      pfApplicable: r.employee.pfApplicable, epsEligible: r.employee.epsEligible,
      state: plant?.state ? normalizeStateCode(plant.state) : null,
      plant,
    });
  });

  const { rules: payroll, snapshot } = await runPayrollRules(companyId, run.totalsJson);
  const ctx = { month, workingDaysPerMonth: payroll.workingDaysPerMonth, ...(establishment ? { establishment } : {}) };
  const on = lastDayOf(month);
  let built: BuiltFile;
  const extra: { message: string; blocking: boolean }[] = [];
  /** The employees of the chosen establishment, warning about those whose plant has no code; or, for a combined return, a warning when plants carry several codes. */
  const narrow = (pool: FilingSlip[]): FilingSlip[] | null => {
    if (!establishment) {
      const several = multipleEstablishmentsWarning(pool, kind);
      if (several) extra.push(several);
      return pool;
    }
    const unassigned = unassignedWarning(pool.filter((s) => !establishmentOf(s, kind)), kind);
    if (unassigned) extra.push(unassigned);
    const mine = pool.filter((s) => establishmentOf(s, kind) === establishment);
    return mine.length ? mine : null;
  };
  const noneAt = () => jsonError(`No employee on the ${month} payroll is at a plant with ${label} ${establishment}`, 422);
  if (kind === "PF_ECR") {
    const rule = await ruleFor(db, { companyId, kind: "PF", on });
    const pool = narrow(slips);
    if (!pool) return noneAt();
    built = buildPfEcr(pool, ctx, resolvePfRates(rule, payroll));
  } else if (kind === "ESI_RETURN") {
    const rule = await ruleFor(db, { companyId, kind: "ESI", on });
    const pool = narrow(slips);
    if (!pool) return noneAt();
    built = buildEsiReturn(pool, ctx, resolveEsiRates(rule, payroll));
  } else {
    const allInState = slips.filter((s) => slipState(s) === state);
    const unplaced = slips.filter((s) => !slipState(s)).length;
    if (unplaced) extra.push({ message: `${unplaced} employee(s) on this payroll have no plant state and are not in any state return. Assign their plant to include them.`, blocking: false });
    if (!allInState.length) return jsonError(`No employee on the ${month} payroll belongs to a plant in ${state}`, 422);
    // Payslips calculated while their plant had no state: filed under the plant's state today.
    const fromPlant = allInState.filter(stateFromPlantToday).map((s) => s.employee.employeeCode);
    if (fromPlant.length) extra.push({ message: `${fromPlant.length} payslip(s) were calculated while their plant had no state (${fromPlant.slice(0, 20).join(", ")}${fromPlant.length > 20 ? ", ..." : ""}): they are included under the plant's state today, ${state}. Their deduction was worked out from the compensation schedule slabs; check the amounts against the ${state} rule before filing.`, blocking: false });
    const inState = narrow(allInState);
    if (!inState) return noneAt();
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
  const totals = {
    ...built.totals,
    warnings: errors.filter((e) => !e.blocking),
    ...(establishment ? { establishment: { code: establishment, label, plants: establishmentPlants.map((p) => p.name) } } : {}),
  } as unknown as Prisma.InputJsonObject;
  /** How a replaced return is named in messages when it is not the same scope as the new one. */
  const scopeName = (other: string | null) => {
    const scope = parseFilingScope(other);
    return scope.establishment ? `${label} ${scope.establishment}` : scope.state ? `whole-state ${scope.state}` : "whole-company";
  };
  const result = await db.$transaction(async (tx) => {
    // Locked per kind, period and state (not establishment), so overlapping scopes are serialised; unchanged for whole-company returns.
    await lockKey(tx, `filing:${companyId}:${kind}:${month}:${state ?? ""}`);
    const current = await tx.statutoryFiling.findMany({ where: { companyId, kind, period: month, status: { not: "SUPERSEDED" } }, select: { id: true, status: true, fileSha256: true, state: true }, orderBy: { generatedAt: "asc" } });
    // Same scope first, then establishment returns inside a combined one (or the combined one an establishment return replaces).
    const previous = current.filter((f) => scopesOverlap(f.state, key)).sort((a, b) => Number(b.state === key) - Number(a.state === key));
    // A plant-restricted user never replaces a return they could not see (e.g. the whole-company one).
    const hidden = previous.find((p) => !canAccessFiling(scopes, kind, p.state));
    if (hidden) throw new ApiError(409, `A ${scopeName(hidden.state)} ${month} return is current and covers these employees; only a user with access to all its plants can replace it`);
    const filed = previous.filter((p) => p.status !== "GENERATED");
    if (filed.length && !supersedeFiled) {
      const first = filed[0];
      throw new ApiError(409, `The ${month} ${first.state === key ? "return" : `${scopeName(first.state)} return`} is already ${first.status.toLowerCase()}. Replacing it needs "supersede filed" and a reason; file the revised return on the portal as a correction.`);
    }
    for (const p of previous) {
      const done = await tx.statutoryFiling.updateMany({ where: { id: p.id, status: p.status }, data: { status: "SUPERSEDED" } });
      if (done.count !== 1) throw new ApiError(409, "This return changed while you were working; reload and try again");
    }
    const filing = await tx.statutoryFiling.create({
      data: {
        companyId, kind, period: month, state: key, locationId: establishmentPlants.length === 1 ? establishmentPlants[0].id : null,
        payrollRunId: run.id, fileName: built.fileName, content: built.content,
        fileSha256: sha, rowCount: built.rowCount, totalsJson: totals, generatedById: session.sub,
        notes: filed.length ? `Replaces ${filed.map((p) => `a ${p.status.toLowerCase()} return${p.state === key ? "" : ` (${scopeName(p.state)})`}`).join(", ")}: ${reason}` : null,
      },
      select: FILING_SELECT,
    });
    const previousOne = previous[0] ?? null;
    await writeAudit({
      companyId, userId: session.sub, action: "STATUTORY_FILING_GENERATED", entity: "StatutoryFiling", entityId: filing.id,
      // Aggregates only: the file itself (UAN, IP numbers, wages) is never logged.
      meta: {
        kind, period: month, state, ...(establishment ? { establishment } : {}), payrollRunId: run.id, rowCount: built.rowCount, sha256: sha, rateSource: built.totals.rateSource.label,
        warnings: errors.length,
        ...(previousOne ? { supersededId: previousOne.id, supersededStatus: previousOne.status, supersededSha256: previousOne.fileSha256 } : {}),
        ...(previous.length > 1 ? { supersededIds: previous.map((p) => p.id) } : {}),
        ...(filed.length ? { reason } : {}),
      },
    }, tx);
    return { filing: withScope(filing), superseded: previousOne?.id ?? null, supersededIds: previous.map((p) => p.id) };
  }, { maxWait: 10_000, timeout: 30_000 });
  return Response.json({ ...result, errors }, { status: 201 });
});
