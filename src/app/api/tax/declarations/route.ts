import { z } from "zod";
import { Prisma, type TaxDeclaration } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError, handle, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { notifyEmployee, notifyRequestApprovers, personName } from "@/lib/notify";
import { permissionScope, requirePermission } from "@/lib/permissions";
import { allOf, scopedEmployeeWhere } from "@/lib/plant-scope";
import { readItems, readPreviousEmployer, type DeclarationItem } from "@/lib/income-tax";
import { TAX_SECTIONS, TAX_SECTION_LABELS } from "@/lib/statutory-rules";
import { hiddenFromEmployee } from "@/lib/form16-visibility";
import {
  assertOwnDocuments, bothRegimes, fyEnded, itemSchema, maskPan, previousEmployerSchema, projectRegime, projectedGross, resolveFy, shiftFy,
} from "../_shared";

/**
 * Income-tax declarations (one per employee and financial year).
 *
 *   Employee (tax.declare, own): GET own; PUT saves regime, items and previous
 *   employer while DRAFT or REJECTED and the year has not ended; POST
 *   { action: "submit" } -> SUBMITTED.
 *   HR (tax.verify): GET ?view=all lists the declarations of employees in
 *   scope; GET ?id= one declaration; POST verify (per-item verified amount,
 *   optional proof document) -> VERIFIED, reject (remarks) -> REJECTED,
 *   reopen (reason) -> DRAFT. The regime can only change while the
 *   declaration is editable, so a VERIFIED regime is locked until HR reopens.
 *
 * Every change is audited with the regime and totals before and after.
 */

const ENTITY = "TaxDeclaration";
const LINK = "/tax";
const TX = { maxWait: 10_000, timeout: 30_000 } as const;
const EDITABLE = ["DRAFT", "REJECTED"] as const;

type Session = Awaited<ReturnType<typeof requireAuth>>;

function snapshot(d: Pick<TaxDeclaration, "regime" | "status" | "declaredTotal" | "verifiedTotal"> | null) {
  return d && { regime: d.regime, status: d.status, declaredTotal: Number(d.declaredTotal), verifiedTotal: Number(d.verifiedTotal) };
}

function shape(d: TaxDeclaration) {
  return {
    id: d.id, fy: d.fy, regime: d.regime, status: d.status,
    items: readItems(d.itemsJson), previousEmployer: readPreviousEmployer(d.previousEmployerJson),
    declaredTotal: Number(d.declaredTotal), verifiedTotal: Number(d.verifiedTotal),
    submittedAt: d.submittedAt, verifiedAt: d.verifiedAt, verifiedById: d.verifiedById, remarks: d.remarks, updatedAt: d.updatedAt,
  };
}

/** Lock one declaration row of this company for a status change. */
async function lockDeclaration(tx: Prisma.TransactionClient, companyId: string, id: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "TaxDeclaration" WHERE id = ${id} AND "companyId" = ${companyId} FOR UPDATE`;
  if (!rows.length) throw new ApiError(404, "Declaration not found");
  return tx.taxDeclaration.findUniqueOrThrow({ where: { id }, include: { employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } } } });
}

/** HR may act on a declaration only for employees inside their tax.verify scope, never their own. */
async function assertVerifiable(session: Session, employeeId: string) {
  const scope = await requirePermission(session, "tax.verify", "PLANT");
  const visible = await db.employee.count({ where: allOf({ companyId: session.companyId, id: employeeId }, await scopedEmployeeWhere(session, scope)) });
  if (!visible) throw new ApiError(404, "Declaration not found");
  if (session.employeeId && session.employeeId === employeeId) throw new ApiError(403, "Your own declaration must be verified by someone else");
}

async function myEmployee(session: Session) {
  await requirePermission(session, "tax.declare", "OWN");
  if (!session.employeeId) throw new ApiError(404, "Your login is not linked to an employee record");
  const employee = await db.employee.findFirst({
    where: { id: session.employeeId, companyId: session.companyId },
    select: { id: true, firstName: true, lastName: true, employeeCode: true, baseSalary: true, dateOfJoining: true, dateOfLeaving: true, panNumber: true },
  });
  if (!employee) throw new ApiError(404, "Employee not found");
  return employee;
}

export const GET = handle(async (req) => {
  const session = await requireAuth();
  const url = new URL(req.url);
  const { fy, today, current } = await resolveFy(db, session.companyId, url.searchParams.get("fy"));
  const id = url.searchParams.get("id");
  const canVerify = (await permissionScope(session, "tax.verify")) !== "NONE";

  if (id) {
    const row = await db.taxDeclaration.findFirst({ where: { id, companyId: session.companyId }, include: { employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true, panNumber: true } } } });
    if (!row) return jsonError("Declaration not found", 404);
    if (row.employeeId !== session.employeeId) await assertVerifiable(session, row.employeeId);
    const docs = readItems(row.itemsJson).map((i) => i.documentId).filter((v): v is string => !!v);
    const found = docs.length ? await db.document.findMany({ where: { id: { in: docs }, companyId: session.companyId, ownerKind: "EMPLOYEE", employeeId: row.employeeId }, select: { id: true, category: true, mime: true, uploadedAt: true } }) : [];
    // Self view: an unreleased Form 16 Part A attached earlier must not be listed back to the employee.
    const hidden = canVerify ? new Set<string>() : await hiddenFromEmployee(db, found);
    const documents = found.filter((d) => !hidden.has(d.id));
    return Response.json({
      declaration: shape(row),
      employee: { id: row.employee.id, employeeCode: row.employee.employeeCode, name: personName(row.employee), pan: maskPan(row.employee.panNumber) },
      documents,
    });
  }

  if (url.searchParams.get("view") === "all") {
    const scope = await requirePermission(session, "tax.verify", "PLANT");
    const status = url.searchParams.get("status");
    if (status && !["DRAFT", "SUBMITTED", "VERIFIED", "REJECTED"].includes(status)) return jsonError("Unknown status");
    const rows = await db.taxDeclaration.findMany({
      where: { companyId: session.companyId, fy, ...(status ? { status: status as TaxDeclaration["status"] } : {}), employee: allOf({ companyId: session.companyId }, await scopedEmployeeWhere(session, scope)) },
      include: { employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true, panNumber: true } } },
      orderBy: [{ status: "asc" }, { updatedAt: "desc" }],
      take: 2000,
    });
    return Response.json({
      fy, current,
      declarations: rows.map((r) => ({
        id: r.id, fy: r.fy, regime: r.regime, status: r.status, declaredTotal: Number(r.declaredTotal), verifiedTotal: Number(r.verifiedTotal),
        submittedAt: r.submittedAt, verifiedAt: r.verifiedAt, items: readItems(r.itemsJson).length,
        employee: { id: r.employee.id, employeeCode: r.employee.employeeCode, name: personName(r.employee), pan: maskPan(r.employee.panNumber) },
      })),
    });
  }

  // Own declaration with a clearly labelled estimate under both regimes.
  const employee = await myEmployee(session);
  const declaration = await db.taxDeclaration.findUnique({ where: { employeeId_fy: { employeeId: employee.id, fy } } });
  const rules = await bothRegimes(db, session.companyId, fy);
  const items = declaration ? readItems(declaration.itemsJson) : [];
  const previous = declaration ? readPreviousEmployer(declaration.previousEmployerJson) : null;
  const gross = await projectedGross(db, session.companyId, employee, fy, today);
  const amounts = items.map((i) => ({ section: i.section, amount: declaration?.status === "VERIFIED" ? i.verified ?? 0 : i.declared }));
  const projectionInput = {
    projectedAnnualGross: gross.projectedAnnualGross, items: amounts, previousEmployerIncome: previous?.income ?? 0, previousEmployerTds: previous?.tds ?? 0, tdsSoFar: gross.ytdTds,
    employeePf: gross.projectedPf, professionalTax: gross.projectedPt,
  };
  const ended = fyEnded(fy, today);
  return Response.json({
    fy, current, fyOptions: [shiftFy(current, -1), current, shiftFy(current, 1)],
    employee: { id: employee.id, employeeCode: employee.employeeCode, name: personName(employee) },
    declaration: declaration ? shape(declaration) : null,
    editable: !ended && (!declaration || (EDITABLE as readonly string[]).includes(declaration.status)),
    yearEnded: ended,
    sections: TAX_SECTIONS.map((value) => ({ value, label: TAX_SECTION_LABELS[value] })),
    allowed: { OLD: rules.OLD?.sectionCaps ?? null, NEW: rules.NEW?.sectionCaps ?? null },
    estimate: {
      note: "Estimate only: salary for the months not yet paid is projected from your current monthly gross salary, and deductions use the amounts on this declaration plus the PF and professional tax payroll deducts (where the regime allows them). Actual TDS is computed by payroll every month.",
      paidMonths: gross.slips.length, projectedMonths: gross.futureMonths,
      OLD: projectRegime(rules.OLD, "OLD", fy, projectionInput),
      NEW: projectRegime(rules.NEW, "NEW", fy, projectionInput),
    },
    viewer: { canVerify },
  });
});

const putSchema = z.object({
  fy: z.string(),
  regime: z.enum(["OLD", "NEW"], { error: "Choose a tax regime" }),
  items: z.array(itemSchema).max(40, "At most 40 items"),
  previousEmployer: previousEmployerSchema,
});

function firstIssue(error: z.ZodError) {
  const issue = error.issues[0];
  const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
  return `${where}${issue?.message ?? "Invalid request"}`;
}

export const PUT = handle(async (req) => {
  const session = await requireAuth();
  const employee = await myEmployee(session);
  const parsed = putSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(firstIssue(parsed.error));
  const d = parsed.data;
  const { fy, today } = await resolveFy(db, session.companyId, d.fy);
  if (fyEnded(fy, today)) return jsonError(`FY ${fy} has ended; declarations for it can no longer be changed`, 409);
  await assertOwnDocuments(db, session.companyId, employee.id, d.items.map((i) => i.documentId));
  const items: DeclarationItem[] = d.items.map((i) => ({ section: i.section, label: i.label || null, declared: Math.round(i.declared * 100) / 100, verified: null, documentId: i.documentId || null }));
  const declaredTotal = items.reduce((sum, i) => sum + i.declared, 0);
  const previousEmployerJson = d.previousEmployer && (d.previousEmployer.income > 0 || d.previousEmployer.tds > 0)
    ? { income: d.previousEmployer.income, tds: d.previousEmployer.tds, employerName: d.previousEmployer.employerName || null, employerTan: d.previousEmployer.employerTan || null }
    : null;

  const saved = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`tax-declaration:${employee.id}:${fy}`}))`;
    const before = await tx.taxDeclaration.findUnique({ where: { employeeId_fy: { employeeId: employee.id, fy } } });
    if (before && !(EDITABLE as readonly string[]).includes(before.status)) {
      throw new ApiError(409, before.status === "VERIFIED" ? "Your declaration is verified; ask HR to reopen it to change it (including the regime)" : "Your declaration is submitted; ask HR to send it back to change it");
    }
    const data = {
      regime: d.regime, itemsJson: items as unknown as Prisma.InputJsonArray, declaredTotal, verifiedTotal: 0,
      previousEmployerJson: previousEmployerJson ?? Prisma.DbNull, status: "DRAFT" as const,
    };
    const after = before
      ? await tx.taxDeclaration.update({ where: { id: before.id }, data })
      : await tx.taxDeclaration.create({ data: { ...data, companyId: session.companyId, employeeId: employee.id, fy } });
    await writeAudit({
      companyId: session.companyId, userId: session.sub, action: "TAX_DECLARATION_SAVED", entity: ENTITY, entityId: after.id,
      meta: { fy, old: snapshot(before), new: snapshot(after), regimeChanged: !!before && before.regime !== after.regime, items: items.length },
    }, tx);
    return after;
  }, TX);
  return Response.json({ declaration: shape(saved) });
});

const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("submit"), fy: z.string() }),
  z.object({
    action: z.literal("verify"), id: z.string().min(1),
    items: z.array(z.object({ verified: z.number().min(0, "Verified amounts cannot be negative").max(1_000_000_000), documentId: z.string().trim().min(1).max(64).nullable().optional() })).max(40),
    remarks: z.string().trim().max(500).nullable().optional(),
  }),
  z.object({ action: z.literal("reject"), id: z.string().min(1), remarks: z.string().trim().min(5, "Give the employee a reason of at least 5 characters").max(500) }),
  z.object({ action: z.literal("reopen"), id: z.string().min(1), reason: z.string().trim().min(5, "Give a reason of at least 5 characters").max(500) }),
]);

export const POST = handle(async (req) => {
  const session = await requireAuth();
  const parsed = actionSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(parsed.error.issues[0]?.path[0] === "action" ? "Unknown action" : firstIssue(parsed.error));
  const d = parsed.data;

  if (d.action === "submit") {
    const employee = await myEmployee(session);
    const { fy, today } = await resolveFy(db, session.companyId, d.fy);
    if (fyEnded(fy, today)) return jsonError(`FY ${fy} has ended; declarations for it can no longer be submitted`, 409);
    const result = await db.$transaction(async (tx) => {
      const found = await tx.taxDeclaration.findUnique({ where: { employeeId_fy: { employeeId: employee.id, fy } } });
      if (!found) throw new ApiError(404, "Save your declaration before submitting it");
      const before = await lockDeclaration(tx, session.companyId, found.id);
      if (!(EDITABLE as readonly string[]).includes(before.status)) throw new ApiError(409, `This declaration is already ${before.status.toLowerCase()}`);
      const after = await tx.taxDeclaration.update({ where: { id: before.id }, data: { status: "SUBMITTED", submittedAt: new Date(), remarks: null } });
      await writeAudit({ companyId: session.companyId, userId: session.sub, action: "TAX_DECLARATION_SUBMITTED", entity: ENTITY, entityId: after.id, meta: { fy, old: snapshot(before), new: snapshot(after) } }, tx);
      await notifyRequestApprovers(tx, session.companyId, employee.id, { title: `${personName(employee)} submitted a tax declaration for FY ${fy}`, link: "/tax?view=verify", type: "APPROVAL" }, { managers: false });
      return after;
    }, TX);
    return Response.json({ declaration: shape(result) });
  }

  const first = await db.taxDeclaration.findFirst({ where: { id: d.id, companyId: session.companyId }, select: { employeeId: true } });
  if (!first) return jsonError("Declaration not found", 404);
  await assertVerifiable(session, first.employeeId);

  const result = await db.$transaction(async (tx) => {
    const before = await lockDeclaration(tx, session.companyId, d.id);
    const audit = (action: string, after: TaxDeclaration, extra: Record<string, unknown> = {}) =>
      writeAudit({ companyId: session.companyId, userId: session.sub, action, entity: ENTITY, entityId: after.id, meta: { fy: after.fy, employeeId: after.employeeId, old: snapshot(before), new: snapshot(after), ...extra } }, tx);
    const tell = (title: string) => notifyEmployee(tx, session.companyId, before.employeeId, { title, link: LINK, type: "PAYROLL" });

    switch (d.action) {
      case "verify": {
        if (before.status !== "SUBMITTED") throw new ApiError(409, `Only a submitted declaration can be verified; this one is ${before.status.toLowerCase()}`);
        const items = readItems(before.itemsJson);
        if (d.items.length !== items.length) throw new ApiError(400, `Enter a verified amount for each of the ${items.length} items`);
        await assertOwnDocuments(tx, session.companyId, before.employeeId, d.items.map((i) => i.documentId));
        const verifiedItems = items.map((item, i) => {
          const v = d.items[i];
          if (v.verified > item.declared) throw new ApiError(400, `Item ${i + 1} (${item.section}): the verified amount cannot exceed the declared ${item.declared}`);
          return { ...item, verified: Math.round(v.verified * 100) / 100, documentId: v.documentId === undefined ? item.documentId : v.documentId || null };
        });
        const verifiedTotal = verifiedItems.reduce((sum, i) => sum + (i.verified ?? 0), 0);
        const after = await tx.taxDeclaration.update({
          where: { id: before.id },
          data: { status: "VERIFIED", itemsJson: verifiedItems as unknown as Prisma.InputJsonArray, verifiedTotal, verifiedById: session.sub, verifiedAt: new Date(), remarks: d.remarks || null },
        });
        await audit("TAX_DECLARATION_VERIFIED", after, { items: verifiedItems.map((i) => ({ section: i.section, declared: i.declared, verified: i.verified, documentId: i.documentId })) });
        await tell(`Your tax declaration for FY ${after.fy} was verified`);
        return after;
      }
      case "reject": {
        if (before.status !== "SUBMITTED") throw new ApiError(409, `Only a submitted declaration can be sent back; this one is ${before.status.toLowerCase()}`);
        const after = await tx.taxDeclaration.update({ where: { id: before.id }, data: { status: "REJECTED", remarks: d.remarks, verifiedById: session.sub, verifiedAt: new Date() } });
        await audit("TAX_DECLARATION_REJECTED", after, { remarks: d.remarks });
        await tell(`Your tax declaration for FY ${after.fy} needs changes`);
        return after;
      }
      case "reopen": {
        if (before.status !== "VERIFIED" && before.status !== "SUBMITTED") throw new ApiError(409, `Only a submitted or verified declaration can be reopened; this one is ${before.status.toLowerCase()}`);
        const after = await tx.taxDeclaration.update({ where: { id: before.id }, data: { status: "DRAFT", verifiedTotal: 0, verifiedById: null, verifiedAt: null, remarks: d.reason } });
        await audit("TAX_DECLARATION_REOPENED", after, { reason: d.reason, regimeUnlocked: before.status === "VERIFIED" });
        await tell(`Your tax declaration for FY ${after.fy} was reopened: you can change it and submit again`);
        return after;
      }
    }
  }, TX);
  return Response.json({ declaration: shape(result) });
});
