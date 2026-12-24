import { z } from "zod";
import type { Prisma, StatutoryRule } from "@prisma/client";
import { db } from "@/lib/db";
import { writeAudit } from "@/lib/audit";
import { ApiError, handle, jsonError, requireAuth } from "@/lib/api";
import { dateOnlySchema } from "@/lib/validation";
import { parseDateOnly } from "@/lib/utils";
import { permissionScope, requirePermission, type Permission } from "@/lib/permissions";
import { assertCompanyWide } from "@/lib/plant-scope";
import {
  RULE_KINDS, RULE_STATUSES, assertPayrollOpen, listRuleTimeline, normalizeRule, parsePayload, payrollGuardFor,
  planPublish, planRetire, scopeLabel, scopeLockKey, sourceRefSchema, ymd, type RuleKind,
} from "@/lib/statutory-rules";

/**
 * Statutory rule master (maker-checker).
 *
 * Permissions (catalogue defaults equal the previous role checks):
 *   GET                          compliance.rules.view    (ADMIN, HR)
 *   POST, edit, discard, version compliance.rules.edit    (ADMIN, HR)
 *   review, reopen               compliance.rules.review  (ADMIN, HR)
 *   publish, retire              compliance.rules.publish (ADMIN)
 * Rules apply to the whole company, so every write also needs access to
 * every plant (assertCompanyWide). Discarding someone else's draft needs
 * compliance.rules.publish.
 */

const ENTITY = "StatutoryRule";
const TX = { maxWait: 10_000, timeout: 30_000 } as const;

/** Audit snapshot of a rule: every field a reviewer would compare. */
function snapshot(rule: StatutoryRule) {
  return {
    kind: rule.kind, state: rule.state, status: rule.status, version: rule.version,
    effectiveFrom: ymd(rule.effectiveFrom), effectiveTo: rule.effectiveTo ? ymd(rule.effectiveTo) : null,
    payload: rule.payloadJson, sourceRef: rule.sourceRef, notes: rule.notes, supersedesId: rule.supersedesId,
  };
}

async function lockScope(tx: Prisma.TransactionClient, companyId: string, kind: string, state: string | null) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${scopeLockKey(companyId, kind, state)}))`;
}

async function nextVersion(tx: Prisma.TransactionClient, companyId: string, kind: string, state: string | null) {
  const top = await tx.statutoryRule.aggregate({ where: { companyId, kind, state }, _max: { version: true } });
  return (top._max.version ?? 0) + 1;
}

/** Load a rule of this company, then lock its timeline and re-read it so status checks see committed state. */
async function lockedRule(tx: Prisma.TransactionClient, companyId: string, id: string) {
  const first = await tx.statutoryRule.findFirst({ where: { id, companyId } });
  if (!first) throw new ApiError(404, "Rule not found");
  await lockScope(tx, companyId, first.kind, first.state);
  return tx.statutoryRule.findFirstOrThrow({ where: { id, companyId } });
}

/** Status-guarded update: fails cleanly if another user changed the status meanwhile. */
async function transition(tx: Prisma.TransactionClient, rule: StatutoryRule, data: Prisma.StatutoryRuleUpdateManyMutationInput) {
  const done = await tx.statutoryRule.updateMany({ where: { id: rule.id, companyId: rule.companyId, status: rule.status }, data });
  if (done.count !== 1) throw new ApiError(409, "This rule changed while you were working; reload and try again");
  return tx.statutoryRule.findFirstOrThrow({ where: { id: rule.id } });
}

function requireStatus(rule: StatutoryRule, status: StatutoryRule["status"], verb: string) {
  if (rule.status !== status) throw new ApiError(409, `Only a ${status.toLowerCase()} rule can be ${verb}; this one is ${rule.status.toLowerCase()}`);
}

function revalidate(rule: StatutoryRule) {
  const payload = parsePayload(rule.kind as RuleKind, rule.payloadJson);
  if (!payload.success) throw new ApiError(409, `The stored values are not valid (${payload.message}); edit the draft before continuing`);
  if (!(RULE_KINDS as readonly string[]).includes(rule.kind)) throw new ApiError(409, "Unknown rule type");
}

type Session = Awaited<ReturnType<typeof requireAuth>>;

const ACTION_PERMISSION: Record<string, Permission> = {
  edit: "compliance.rules.edit", discard: "compliance.rules.edit", "new-version": "compliance.rules.edit",
  review: "compliance.rules.review", reopen: "compliance.rules.review",
  publish: "compliance.rules.publish", retire: "compliance.rules.publish",
};

/** A whole-company rule write: the permission and access to every plant. */
async function writer(session: Session, permission: Permission) {
  await requirePermission(session, permission, "COMPANY");
  await assertCompanyWide(session, "Statutory rules");
}

export const GET = handle(async (req) => {
  const session = await requireAuth();
  await requirePermission(session, "compliance.rules.view", "COMPANY");
  const { sub, role, companyId } = session;
  const url = new URL(req.url);
  const kind = url.searchParams.get("kind") || undefined;
  const status = url.searchParams.get("status") || undefined;
  const stateParam = url.searchParams.get("state");
  const on = url.searchParams.get("on") || undefined;
  if (kind && !(RULE_KINDS as readonly string[]).includes(kind)) return jsonError("Unknown rule type");
  if (status && !(RULE_STATUSES as readonly string[]).includes(status)) return jsonError("Unknown status");
  if (on && !dateOnlySchema.safeParse(on).success) return jsonError("Date must be in YYYY-MM-DD format");
  if (stateParam && stateParam !== "CENTRAL" && !/^[A-Za-z]{2,3}$/.test(stateParam)) return jsonError("State must be a 2–3 letter code");
  const state = !stateParam ? undefined : stateParam === "CENTRAL" ? null : stateParam.toUpperCase();
  const groups = await listRuleTimeline(db, {
    companyId, kind: kind as RuleKind | undefined, state, status: status as (typeof RULE_STATUSES)[number] | undefined,
    on: on ? parseDateOnly(on)! : undefined,
  });
  const ids = [...new Set(groups.flatMap((g) => g.rules.flatMap((r) => [r.createdById, r.reviewedById, r.publishedById])).filter((v): v is string => !!v))];
  const users = ids.length ? await db.user.findMany({ where: { companyId, id: { in: ids } }, select: { id: true, email: true, employee: { select: { firstName: true, lastName: true } } } }) : [];
  return Response.json({
    groups,
    people: Object.fromEntries(users.map((u) => [u.id, u.employee ? `${u.employee.firstName} ${u.employee.lastName}`.trim() : u.email])),
    me: { id: sub, role, canPublish: (await permissionScope(session, "compliance.rules.publish")) !== "NONE" },
  });
});

export const POST = handle(async (req) => {
  const session = await requireAuth();
  await writer(session, "compliance.rules.edit");
  const { sub, companyId } = session;
  const input = normalizeRule(await req.json().catch(() => null));
  const rule = await db.$transaction(async (tx) => {
    await lockScope(tx, companyId, input.kind, input.state);
    const created = await tx.statutoryRule.create({
      data: {
        companyId, kind: input.kind, state: input.state, effectiveFrom: input.effectiveFrom, effectiveTo: input.effectiveTo,
        payloadJson: input.payload as Prisma.InputJsonValue, sourceRef: input.sourceRef, notes: input.notes,
        status: "DRAFT", version: await nextVersion(tx, companyId, input.kind, input.state), createdById: sub,
      },
    });
    await writeAudit({ companyId, userId: sub, action: "STATUTORY_RULE_CREATED", entity: ENTITY, entityId: created.id, meta: { old: null, new: snapshot(created) } }, tx);
    return created;
  }, TX);
  return Response.json({ rule }, { status: 201 });
});

const editable = z.object({
  effectiveFrom: z.string(),
  effectiveTo: z.string().nullable().optional(),
  payload: z.unknown(),
  sourceRef: z.string(),
  notes: z.string().nullable().optional(),
});
const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("edit"), id: z.string().min(1) }).extend(editable.shape),
  z.object({ action: z.literal("review"), id: z.string().min(1), note: z.string().trim().max(500).optional() }),
  z.object({ action: z.literal("reopen"), id: z.string().min(1), reason: z.string().trim().min(5, "Give a reason of at least 5 characters").max(500) }),
  z.object({ action: z.literal("discard"), id: z.string().min(1) }),
  z.object({ action: z.literal("publish"), id: z.string().min(1) }),
  z.object({ action: z.literal("retire"), id: z.string().min(1), reason: z.string().trim().min(5, "Give a reason of at least 5 characters").max(500), lastDay: z.union([z.literal(""), z.null(), dateOnlySchema]).optional() }),
  z.object({ action: z.literal("new-version"), id: z.string().min(1), effectiveFrom: dateOnlySchema.optional(), sourceRef: sourceRefSchema.optional() }),
]);

export const PATCH = handle(async (req) => {
  const session = await requireAuth();
  const { sub, role, companyId } = session;
  const parsed = actionSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return jsonError(issue?.path[0] === "action" ? "Unknown action" : `${String(issue?.path.join(".") || "Request")}: ${issue?.message ?? "invalid"}`);
  }
  const d = parsed.data;
  const permission = ACTION_PERMISSION[d.action];
  if (permission === "compliance.rules.publish" && (await permissionScope(session, permission)) === "NONE") {
    await writeAudit({ companyId, userId: sub, action: "STATUTORY_RULE_DENIED", entity: ENTITY, entityId: d.id, meta: { action: d.action, role } });
    return jsonError("Only an administrator can publish or retire statutory rules", 403);
  }
  await writer(session, permission);
  const canPublish = d.action === "discard" && (await permissionScope(session, "compliance.rules.publish")) !== "NONE";

  const result = await db.$transaction(async (tx) => {
    const rule = await lockedRule(tx, companyId, d.id);
    const audit = (action: string, before: StatutoryRule | null, after: StatutoryRule | null, extra: Record<string, unknown> = {}) =>
      writeAudit({ companyId, userId: sub, action, entity: ENTITY, entityId: (after ?? before)!.id, meta: { old: before && snapshot(before), new: after && snapshot(after), ...extra } }, tx);

    switch (d.action) {
      case "edit": {
        requireStatus(rule, "DRAFT", "edited");
        if (rule.createdById !== sub) throw new ApiError(403, "Only the author can edit a draft; ask them, or create a new version");
        const input = normalizeRule({ kind: rule.kind, state: rule.state, effectiveFrom: d.effectiveFrom, effectiveTo: d.effectiveTo, payload: d.payload, sourceRef: d.sourceRef, notes: d.notes });
        const updated = await transition(tx, rule, {
          effectiveFrom: input.effectiveFrom, effectiveTo: input.effectiveTo, payloadJson: input.payload as Prisma.InputJsonValue,
          sourceRef: input.sourceRef, notes: input.notes,
        });
        await audit("STATUTORY_RULE_UPDATED", rule, updated);
        return updated;
      }
      case "review": {
        requireStatus(rule, "DRAFT", "reviewed");
        if (rule.createdById === sub) throw new ApiError(403, "A rule must be reviewed by someone other than its author");
        revalidate(rule);
        const updated = await transition(tx, rule, { status: "REVIEWED", reviewedById: sub, reviewedAt: new Date() });
        await audit("STATUTORY_RULE_REVIEWED", rule, updated, { note: d.note ?? null });
        return updated;
      }
      case "reopen": {
        requireStatus(rule, "REVIEWED", "sent back to draft");
        const updated = await transition(tx, rule, { status: "DRAFT", reviewedById: null, reviewedAt: null });
        await audit("STATUTORY_RULE_REOPENED", rule, updated, { reason: d.reason });
        return updated;
      }
      case "discard": {
        requireStatus(rule, "DRAFT", "discarded");
        if (rule.createdById !== sub && !canPublish) throw new ApiError(403, "Only the author or an administrator can discard a draft");
        const done = await tx.statutoryRule.deleteMany({ where: { id: rule.id, companyId, status: "DRAFT" } });
        if (done.count !== 1) throw new ApiError(409, "This rule changed while you were working; reload and try again");
        await audit("STATUTORY_RULE_DISCARDED", rule, null);
        return null;
      }
      case "publish": {
        requireStatus(rule, "REVIEWED", "published");
        if (rule.createdById === sub) throw new ApiError(403, "A rule must be published by someone other than its author");
        revalidate(rule);
        const published = await tx.statutoryRule.findMany({ where: { companyId, kind: rule.kind, state: rule.state, status: "PUBLISHED" }, orderBy: { effectiveFrom: "asc" } });
        const steps = planPublish(rule, published);
        // TDS: only a run in progress blocks (payroll trues up the rest of the year); other kinds: any processed month.
        await assertPayrollOpen(tx, companyId, rule.effectiveFrom, rule.effectiveTo, `Publishing ${scopeLabel(rule.kind, rule.state)} from ${ymd(rule.effectiveFrom)}`, new Date(), payrollGuardFor(rule.kind));
        for (const step of steps) {
          const previous = published.find((p) => p.id === step.id)!;
          const changed = await transition(tx, previous, step.type === "close" ? { effectiveTo: step.effectiveTo } : { status: "RETIRED" });
          await audit(step.type === "close" ? "STATUTORY_RULE_CLOSED" : "STATUTORY_RULE_SUPERSEDED", previous, changed, { by: rule.id });
        }
        const updated = await transition(tx, rule, { status: "PUBLISHED", publishedById: sub, publishedAt: new Date() });
        await audit("STATUTORY_RULE_PUBLISHED", rule, updated, { closed: steps.filter((s) => s.type === "close").map((s) => s.id), retired: steps.filter((s) => s.type === "retire").map((s) => s.id) });
        return updated;
      }
      case "retire": {
        requireStatus(rule, "PUBLISHED", "retired");
        const plan = planRetire(rule, d.lastDay ? parseDateOnly(d.lastDay) : null);
        await assertPayrollOpen(tx, companyId, plan.changedFrom, plan.changedTo, plan.type === "end" ? `Ending this rule on ${ymd(plan.effectiveTo)}` : "Withdrawing this rule", new Date(), payrollGuardFor(rule.kind));
        const updated = await transition(tx, rule, plan.type === "end" ? { effectiveTo: plan.effectiveTo } : { status: "RETIRED" });
        await audit(plan.type === "end" ? "STATUTORY_RULE_ENDED" : "STATUTORY_RULE_RETIRED", rule, updated, { reason: d.reason });
        return updated;
      }
      case "new-version": {
        if (rule.status !== "PUBLISHED" && rule.status !== "RETIRED") throw new ApiError(409, "Create new versions from a published or retired rule; edit the draft instead");
        const input = normalizeRule({
          kind: rule.kind, state: rule.state, effectiveFrom: d.effectiveFrom ?? ymd(rule.effectiveFrom), effectiveTo: null,
          payload: rule.payloadJson, sourceRef: d.sourceRef ?? rule.sourceRef, notes: rule.notes,
        });
        const created = await tx.statutoryRule.create({
          data: {
            companyId, kind: input.kind, state: input.state, effectiveFrom: input.effectiveFrom, effectiveTo: null,
            payloadJson: input.payload as Prisma.InputJsonValue, sourceRef: input.sourceRef, notes: input.notes,
            status: "DRAFT", version: await nextVersion(tx, companyId, rule.kind, rule.state), supersedesId: rule.id, createdById: sub,
          },
        });
        await audit("STATUTORY_RULE_VERSIONED", null, created, { from: snapshot(rule), fromId: rule.id });
        return created;
      }
    }
  }, TX);
  return Response.json({ rule: result });
});
