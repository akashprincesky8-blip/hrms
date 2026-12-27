import type { ApprovalRequest, DisciplinaryAction, DisciplinaryCase, DisciplinaryEvent, DisciplinaryStatus, Prisma, Role } from "@prisma/client";
import { db } from "./db";
import { lockKey } from "./db-lock";
import { ApiError } from "./errors";
import { writeAudit } from "./audit";
import { approverUserIds, notifyEmployee, notifyUsers, personName } from "./notify";
import { companyToday, readSteps, startApproval } from "./approvals";
import { permissionScope } from "./permissions";
import { scopedEmployeeWhere } from "./plant-scope";
import { addCalendarDays } from "./utils";
import { assertLetterFillable, employeeLetterVars, issueLetter, letterDate, resolveLetterTemplate, type LetterKind, type LetterVars } from "./letters";

/**
 * Disciplinary cases (misconduct, show-cause, enquiry, decision, appeal).
 *
 *   OPEN ── show-cause letter ──> SHOW_CAUSE ── enquiry / hearing ──> ENQUIRY
 *     │                              │                                  │
 *     └──────────── propose action (DISCIPLINARY_ACTION approval) ──────┘
 *                                    v
 *                             DECISION_PENDING
 *        approved -> DECIDED (action set, decision letter issued, employee told)
 *        rejected / cancelled -> back to ENQUIRY, SHOW_CAUSE or OPEN
 *   DECIDED ── employee appeals within the window ──> APPEALED ── appeal decided ──> DECIDED
 *   DECIDED ──> CLOSED          OPEN / SHOW_CAUSE / ENQUIRY ──> WITHDRAWN
 *
 * Nothing happens automatically. Every action goes through the approval
 * engine and only an approval sets `action`.
 *
 * Natural justice: an action other than NONE or VERBAL_WARNING can only be
 * proposed (and approved) after a show-cause letter was issued AND either the
 * employee's reply was recorded or the reply window has elapsed. The reply
 * window is chosen per show-cause (default DEFAULT_REPLY_DAYS = 7 calendar
 * days) and can be extended; it is a company practice setting, not a
 * statutory period: follow the certified standing orders that apply.
 *
 * Appeals: the employee may appeal a decided action (other than NONE) within
 * the appeal window chosen when the action is proposed (default
 * DEFAULT_APPEAL_DAYS = 15 calendar days from the decision). One appeal per
 * case. It is decided by someone holding `disciplinary.decide` who did not
 * take the original decision:
 *   UPHELD   - the appeal succeeds, the action is set aside (action -> NONE)
 *   MODIFIED - the action is replaced by a LESSER action (never a harsher one)
 *   REJECTED - the action stands
 * and an APPEAL_DECISION letter is issued.
 *
 * Effects are recorded only:
 *   FINE        - fineAmount is stored; payroll recovers it in instalments
 *                 within the company's fine cap (src/lib/discipline-pay.ts,
 *                 FineRecovery rows per payslip).
 *   SUSPENSION  - actionFrom/actionTo are stored; payroll treats those days per
 *                 the discipline policy (loss of pay plus subsistence allowance).
 *   TERMINATION - the decision and letter are recorded; the employee is NOT
 *                 exited. HR starts a Separation of type TERMINATION
 *                 (/separations), which has its own approval and exit steps.
 *
 * Visibility (see caseAccess):
 *   FULL    - `disciplinary.view` covering the employee (default ADMIN/HR,
 *             company-wide narrowed by plant access), or an approver of the
 *             case's pending action. Never the employee themself.
 *   SUBJECT - the employee, once a letter (show-cause or decision) was issued
 *             to them: letters, the allegation as put to them, reply dates,
 *             their own replies, the decision and appeals. Never the
 *             incident description, witnesses or internal notes.
 *   RAISER  - whoever raised the case (e.g. a line manager): the summary they
 *             entered and the status, no timeline.
 *
 * Event timeline (DisciplinaryEvent.kind): RAISED, NOTE, SHOW_CAUSE (note =
 * allegation, letterId), REPLY_DUE (on = reply-by date; a later one extends
 * the window), REPLY_RECEIVED (note, documentId), ENQUIRY, HEARING,
 * ACTION_PROPOSED, APPEAL_WINDOW (note = days), PROPOSAL_REJECTED,
 * PROPOSAL_CANCELLED, DECIDED (letterId), APPEAL_BY (on = last appeal date),
 * APPEAL_FILED, APPEAL_DECIDED (letterId), CLOSED, WITHDRAWN.
 */

type Tx = Prisma.TransactionClient;
type Client = Tx | typeof db;

export const DISCIPLINARY_MODULE = "DISCIPLINARY_ACTION";
export const DISCIPLINARY_ENTITY = "DisciplinaryCase";
export const caseLink = (id: string) => `/disciplinary/${encodeURIComponent(id)}`;
export const letterLink = (id: string) => `/letters/${encodeURIComponent(id)}`;

export const DEFAULT_REPLY_DAYS = 7;
export const DEFAULT_APPEAL_DAYS = 15;
export const MAX_WINDOW_DAYS = 90;

export const SEVERITIES = ["MINOR", "MAJOR", "GROSS"] as const;
export const ACTIONS = ["NONE", "VERBAL_WARNING", "WRITTEN_WARNING", "FINE", "SUSPENSION", "DEMOTION", "TERMINATION"] as const satisfies readonly DisciplinaryAction[];
export const STATUSES = ["OPEN", "SHOW_CAUSE", "ENQUIRY", "DECISION_PENDING", "DECIDED", "APPEALED", "CLOSED", "WITHDRAWN"] as const satisfies readonly DisciplinaryStatus[];
/** Stages in which steps can be recorded and an action proposed. */
export const WORKING_STATUSES: DisciplinaryStatus[] = ["OPEN", "SHOW_CAUSE", "ENQUIRY"];
export const APPEAL_OUTCOMES = ["UPHELD", "MODIFIED", "REJECTED"] as const;
export type AppealOutcome = (typeof APPEAL_OUTCOMES)[number];

export const ACTION_LABELS: Record<DisciplinaryAction, string> = {
  NONE: "No action", VERBAL_WARNING: "Verbal warning", WRITTEN_WARNING: "Written warning", FINE: "Fine",
  SUSPENSION: "Suspension", DEMOTION: "Demotion", TERMINATION: "Termination",
};
export const STATUS_LABELS: Record<DisciplinaryStatus, string> = {
  OPEN: "Open", SHOW_CAUSE: "Show-cause issued", ENQUIRY: "Enquiry", DECISION_PENDING: "Decision pending",
  DECIDED: "Decided", APPEALED: "Under appeal", CLOSED: "Closed", WITHDRAWN: "Withdrawn",
};
export const OUTCOME_LABELS: Record<AppealOutcome, string> = { UPHELD: "Upheld (action set aside)", MODIFIED: "Modified", REJECTED: "Rejected (action stands)" };

/** Severity order, used to allow only lesser actions on appeal. */
export const ACTION_RANK: Record<DisciplinaryAction, number> = { NONE: 0, VERBAL_WARNING: 1, WRITTEN_WARNING: 2, FINE: 3, SUSPENSION: 4, DEMOTION: 5, TERMINATION: 6 };

/** Letter issued when an action is decided (null: recorded without a letter). */
export const DECISION_LETTER_KIND: Record<DisciplinaryAction, LetterKind | null> = {
  NONE: null, VERBAL_WARNING: null, WRITTEN_WARNING: "WARNING", FINE: "WARNING", SUSPENSION: "SUSPENSION", DEMOTION: "OTHER", TERMINATION: "TERMINATION",
};

export function needsShowCause(action: DisciplinaryAction): boolean {
  return action !== "NONE" && action !== "VERBAL_WARNING";
}

export const EVENT_LABELS: Record<string, string> = {
  RAISED: "Case raised", NOTE: "Note", SHOW_CAUSE: "Show-cause notice issued", REPLY_DUE: "Reply due by", REPLY_RECEIVED: "Reply received",
  ENQUIRY: "Enquiry", HEARING: "Hearing", ACTION_PROPOSED: "Action proposed for approval", APPEAL_WINDOW: "Appeal window",
  PROPOSAL_REJECTED: "Proposed action rejected", PROPOSAL_CANCELLED: "Proposed action withdrawn", DECIDED: "Action decided",
  APPEAL_BY: "Appeal allowed until", APPEAL_FILED: "Appeal filed", APPEAL_DECIDED: "Appeal decided", CLOSED: "Case closed", WITHDRAWN: "Case withdrawn",
};

/** What the employee sees of each event: the whole entry, only its date and kind, or nothing (absent). */
const SUBJECT_EVENTS: Record<string, "full" | "date"> = {
  SHOW_CAUSE: "full", REPLY_DUE: "full", REPLY_RECEIVED: "full", HEARING: "date", DECIDED: "full", APPEAL_BY: "full",
  APPEAL_FILED: "full", APPEAL_DECIDED: "full", CLOSED: "date", WITHDRAWN: "date",
};

export type Witness = { name: string; employeeId?: string | null; statement?: string | null };
export function readWitnesses(json: Prisma.JsonValue | null | undefined): Witness[] {
  return Array.isArray(json) ? (json as unknown as Witness[]).filter((w) => w && typeof w === "object" && typeof w.name === "string") : [];
}

const iso = (date: Date | null | undefined) => (date ? date.toISOString().slice(0, 10) : null);
const money = (value: Prisma.Decimal | number | null | undefined) => (value == null ? null : Number(value).toFixed(2));

// ---------- Pure rules ----------

type EventLite = Pick<DisciplinaryEvent, "kind" | "on" | "createdAt">;
const TIE: Record<string, number> = { SHOW_CAUSE: 0, REPLY_DUE: 1 };
function chronological<E extends EventLite>(events: E[]): E[] {
  return [...events].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (TIE[a.kind] ?? 2) - (TIE[b.kind] ?? 2));
}

export interface NaturalJustice {
  showCauseIssued: boolean;
  showCauseOn: string | null;
  replyBy: string | null;
  replyReceived: boolean;
  windowElapsed: boolean;
  /** An action that needs a show-cause may be proposed. */
  satisfied: boolean;
}

/** Show-cause state of the latest show-cause notice (a newer notice starts a new reply window). */
export function naturalJustice(events: EventLite[], today: Date): NaturalJustice {
  let showCause: EventLite | null = null;
  let replyBy: Date | null = null;
  let replied = false;
  for (const event of chronological(events)) {
    if (event.kind === "SHOW_CAUSE") { showCause = event; replyBy = null; replied = false; }
    else if (event.kind === "REPLY_DUE" && showCause) replyBy = event.on;
    else if (event.kind === "REPLY_RECEIVED" && showCause) replied = true;
  }
  const windowElapsed = !!replyBy && today.getTime() > replyBy.getTime();
  return { showCauseIssued: !!showCause, showCauseOn: iso(showCause?.on), replyBy: iso(replyBy), replyReceived: replied, windowElapsed, satisfied: !!showCause && (replied || windowElapsed) };
}

/** Last day to appeal (latest APPEAL_BY), or null when no appeal is possible. */
export function appealBy(events: EventLite[]): Date | null {
  const last = chronological(events).filter((e) => e.kind === "APPEAL_BY").pop();
  return last?.on ?? null;
}

/** The stage a case returns to when a proposed action is rejected or withdrawn. */
export function stageBeforeProposal(events: Pick<DisciplinaryEvent, "kind">[]): DisciplinaryStatus {
  if (events.some((e) => e.kind === "ENQUIRY" || e.kind === "HEARING")) return "ENQUIRY";
  if (events.some((e) => e.kind === "SHOW_CAUSE")) return "SHOW_CAUSE";
  return "OPEN";
}

/** Required fields per action (dates for suspension, amount for a fine). Returns an error message or null. */
export function validateActionTerms(action: DisciplinaryAction, terms: { actionFrom?: Date | null; actionTo?: Date | null; fineAmount?: number | null }): string | null {
  if (action === "SUSPENSION") {
    if (!terms.actionFrom || !terms.actionTo) return "Give the suspension start and end dates";
    if (terms.actionTo < terms.actionFrom) return "Suspension cannot end before it starts";
  } else if (terms.actionTo) return "An end date applies only to a suspension";
  if (action === "FINE") {
    if (terms.fineAmount == null || !(terms.fineAmount > 0)) return "Enter the fine amount";
  } else if (terms.fineAmount != null) return "A fine amount applies only to a fine";
  return null;
}

// ---------- Access ----------

export type Viewer = { sub: string; role: Role; companyId: string; employeeId?: string | null };
export type CaseAccess = "FULL" | "SUBJECT" | "RAISER" | "NONE";
type CaseKeys = Pick<DisciplinaryCase, "id" | "companyId" | "employeeId" | "createdById" | "approvalRequestId">;

async function employeeInScope(session: Viewer, permission: "disciplinary.view" | "disciplinary.decide" | "disciplinary.raise", employeeId: string): Promise<boolean> {
  const scope = await permissionScope(session, permission);
  if (scope === "NONE") return false;
  return (await db.employee.count({ where: { AND: [{ id: employeeId, companyId: session.companyId }, await scopedEmployeeWhere(session, scope)] } })) > 0;
}

/** A letter (show-cause or decision) has been issued to the employee in this case. */
async function issuedToSubject(client: Client, caseId: string): Promise<boolean> {
  return (await client.disciplinaryEvent.count({ where: { caseId, letterId: { not: null } } })) > 0;
}

/** Approver (any level) of the case's pending action approval. */
async function pendingApprover(client: Client, session: Viewer, approvalRequestId: string | null): Promise<boolean> {
  if (!approvalRequestId) return false;
  const request = await client.approvalRequest.findFirst({ where: { id: approvalRequestId, companyId: session.companyId, status: "PENDING" }, select: { stepsJson: true } });
  return !!request && readSteps(request.stepsJson).some((step) => step.userIds.includes(session.sub));
}

export async function caseAccess(session: Viewer, kase: CaseKeys, client: Client = db): Promise<CaseAccess> {
  if (kase.companyId !== session.companyId) return "NONE";
  if (session.employeeId && kase.employeeId === session.employeeId) return (await issuedToSubject(client, kase.id)) ? "SUBJECT" : "NONE";
  if (await employeeInScope(session, "disciplinary.view", kase.employeeId)) return "FULL";
  if (await pendingApprover(client, session, kase.approvalRequestId)) return "FULL";
  if (kase.createdById === session.sub) return "RAISER";
  return "NONE";
}

/** May record steps, issue letters and propose actions: `disciplinary.decide` covering the employee, never on one's own case. */
export async function canManageCase(session: Viewer, kase: Pick<DisciplinaryCase, "employeeId">): Promise<boolean> {
  if (session.employeeId && kase.employeeId === session.employeeId) return false;
  return employeeInScope(session, "disciplinary.decide", kase.employeeId);
}

/** Ids of the cases the session may open, with the access each gives (FULL beats RAISER). */
export async function visibleCaseIds(session: Viewer, where: Prisma.DisciplinaryCaseWhereInput = {}): Promise<Map<string, CaseAccess>> {
  const base: Prisma.DisciplinaryCaseWhereInput = { AND: [{ companyId: session.companyId }, where] };
  const notMe: Prisma.DisciplinaryCaseWhereInput = session.employeeId ? { employeeId: { not: session.employeeId } } : {};
  const out = new Map<string, CaseAccess>();
  const take = 500;
  const select = { id: true } as const;
  const viewScope = await permissionScope(session, "disciplinary.view");
  const full = viewScope === "NONE" ? [] : await db.disciplinaryCase.findMany({ where: { AND: [base, notMe, { employee: await scopedEmployeeWhere(session, viewScope) }] }, select, take, orderBy: { createdAt: "desc" } });
  for (const row of full) out.set(row.id, "FULL");
  const pending = await db.approvalRequest.findMany({ where: { companyId: session.companyId, module: DISCIPLINARY_MODULE, entityType: DISCIPLINARY_ENTITY, status: "PENDING" }, select: { entityId: true, stepsJson: true } });
  const approving = pending.filter((r) => readSteps(r.stepsJson).some((s) => s.userIds.includes(session.sub))).map((r) => r.entityId);
  if (approving.length) for (const row of await db.disciplinaryCase.findMany({ where: { AND: [base, notMe, { id: { in: approving } }] }, select })) out.set(row.id, "FULL");
  for (const row of await db.disciplinaryCase.findMany({ where: { AND: [base, notMe, { createdById: session.sub }] }, select, take })) if (!out.has(row.id)) out.set(row.id, "RAISER");
  if (session.employeeId) {
    for (const row of await db.disciplinaryCase.findMany({ where: { AND: [base, { employeeId: session.employeeId, events: { some: { letterId: { not: null } } } }] }, select, take })) out.set(row.id, "SUBJECT");
  }
  return out;
}

// ---------- Presentation ----------

export const employeeSelect = {
  id: true, employeeCode: true, firstName: true, lastName: true, status: true, managerId: true,
  designation: { select: { title: true } }, department: { select: { name: true } }, location: { select: { id: true, name: true } },
} satisfies Prisma.EmployeeSelect;

export const caseInclude = {
  employee: { select: employeeSelect },
  events: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
  appeals: { orderBy: { createdAt: "asc" } },
} satisfies Prisma.DisciplinaryCaseInclude;

export type CaseRow = Prisma.DisciplinaryCaseGetPayload<{ include: typeof caseInclude }>;

function presentEmployee(e: CaseRow["employee"]) {
  return { id: e.id, employeeCode: e.employeeCode, name: `${e.firstName} ${e.lastName}`.trim(), status: e.status, designation: e.designation?.title ?? null, department: e.department?.name ?? null, plant: e.location?.name ?? null };
}

const decidedStage = (status: DisciplinaryStatus) => status === "DECIDED" || status === "APPEALED" || status === "CLOSED";

/** One case as the given access may see it. `people` maps user ids to names (FULL only). */
export function presentCase(kase: CaseRow, access: Exclude<CaseAccess, "NONE">, ctx: { today: Date; people?: Record<string, { name: string }>; letters?: { id: string; kind: string; refNo: string; subject: string; issuedOn: Date }[] }) {
  const common = {
    id: kase.id, caseNo: kase.caseNo, category: kase.category, incidentDate: iso(kase.incidentDate), status: kase.status, statusLabel: STATUS_LABELS[kase.status],
    employee: presentEmployee(kase.employee), createdAt: kase.createdAt, access,
    action: decidedStage(kase.status) ? kase.action : null,
    actionLabel: decidedStage(kase.status) && kase.action ? ACTION_LABELS[kase.action] : null,
  };
  if (access === "RAISER") return { ...common, severity: kase.severity, description: kase.description, witnesses: readWitnesses(kase.witnessesJson) };

  const nj = naturalJustice(kase.events, ctx.today);
  const lastAppealDay = appealBy(kase.events);
  const appealed = kase.appeals.length > 0;
  const appealOpen = kase.status === "DECIDED" && !appealed && !!kase.action && kase.action !== "NONE" && !!lastAppealDay && ctx.today.getTime() <= lastAppealDay.getTime();
  const terms = decidedStage(kase.status) ? { actionFrom: iso(kase.actionFrom), actionTo: iso(kase.actionTo), fineAmount: money(kase.fineAmount) } : { actionFrom: null, actionTo: null, fineAmount: null };
  const letters = (ctx.letters ?? []).map((l) => ({ id: l.id, kind: l.kind, refNo: l.refNo, subject: l.subject, issuedOn: iso(l.issuedOn) }));
  const appeals = kase.appeals.map((a) => ({ id: a.id, filedOn: iso(a.filedOn), grounds: a.grounds, status: a.status, decision: a.decision, newAction: a.newAction, decidedOn: iso(a.decidedOn) }));

  if (access === "SUBJECT") {
    const events = kase.events.flatMap((e) => {
      const mode = SUBJECT_EVENTS[e.kind];
      if (!mode) return [];
      return [{ id: e.id, kind: e.kind, label: EVENT_LABELS[e.kind] ?? e.kind, on: iso(e.on), note: mode === "full" ? e.note : null, letterId: mode === "full" ? e.letterId : null, documentId: e.kind === "REPLY_RECEIVED" ? e.documentId : null }];
    });
    return {
      ...common, ...terms, events, letters, appeals,
      replyBy: nj.replyBy, appealBy: iso(lastAppealDay),
      canReply: nj.showCauseIssued && (kase.status === "SHOW_CAUSE" || kase.status === "ENQUIRY"),
      canAppeal: appealOpen,
    };
  }

  const name = (id: string | null | undefined) => (id ? ctx.people?.[id]?.name ?? null : null);
  return {
    ...common, ...terms,
    severity: kase.severity, description: kase.description, witnesses: readWitnesses(kase.witnessesJson),
    proposedAction: kase.status === "DECISION_PENDING" ? kase.proposedAction : null,
    proposedTerms: kase.status === "DECISION_PENDING" ? { actionFrom: iso(kase.actionFrom), actionTo: iso(kase.actionTo), fineAmount: money(kase.fineAmount) } : null,
    decisionNote: kase.decisionNote, decidedAt: kase.decidedAt, decidedBy: name(kase.decidedById), createdBy: name(kase.createdById),
    approvalRequestId: kase.approvalRequestId,
    events: kase.events.map((e) => ({ id: e.id, kind: e.kind, label: EVENT_LABELS[e.kind] ?? e.kind, on: iso(e.on), note: e.note, letterId: e.letterId, documentId: e.documentId, by: name(e.byUserId), createdAt: e.createdAt, visibleToEmployee: !!SUBJECT_EVENTS[e.kind] })),
    letters, appeals,
    naturalJustice: nj, appealBy: iso(lastAppealDay), appealOpen,
    /** TERMINATION is only recorded here: the exit itself is a Separation. */
    nextStep: kase.action === "TERMINATION" && decidedStage(kase.status)
      ? { label: "Start a Separation of type Termination to exit the employee (it has its own approval)", href: "/separations" }
      : null,
  };
}

// ---------- Writes ----------

async function lockCase(tx: Tx, id: string, companyId: string): Promise<CaseRow> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM DisciplinaryCase WHERE id = ${id} AND companyId = ${companyId} FOR UPDATE`;
  if (!rows.length) throw new ApiError(404, "Case not found");
  return tx.disciplinaryCase.findUniqueOrThrow({ where: { id }, include: caseInclude });
}

/** Next case number like "DC/2026/0007", unique per company. */
export async function nextCaseNo(tx: Tx, companyId: string, on: Date): Promise<string> {
  const prefix = `DC/${on.getUTCFullYear()}/`;
  await lockKey(tx, `disciplinary:${companyId}:${prefix}`);
  const count = await tx.disciplinaryCase.count({ where: { companyId, caseNo: { startsWith: prefix } } });
  return `${prefix}${String(count + 1).padStart(4, "0")}`;
}

function addEvent(tx: Tx, caseId: string, data: { kind: string; on: Date; by: string; note?: string | null; letterId?: string | null; documentId?: string | null }) {
  return tx.disciplinaryEvent.create({ data: { caseId, kind: data.kind, on: data.on, note: data.note ?? null, letterId: data.letterId ?? null, documentId: data.documentId ?? null, byUserId: data.by } });
}

const latestNote = (kase: CaseRow, kind: string) => chronological(kase.events).filter((e) => e.kind === kind).pop()?.note ?? null;

async function caseLetterVars(tx: Tx, kase: CaseRow): Promise<LetterVars> {
  return {
    ...(await employeeLetterVars(tx, kase.companyId, kase.employeeId)),
    caseNo: kase.caseNo, category: kase.category, incidentDate: letterDate(kase.incidentDate),
    allegation: latestNote(kase, "SHOW_CAUSE") ?? kase.description,
  };
}

function termVars(action: DisciplinaryAction, terms: { actionFrom: Date | null; actionTo: Date | null; fineAmount: Prisma.Decimal | number | null }): LetterVars {
  const fine = money(terms.fineAmount);
  return {
    action: ACTION_LABELS[action], actionFrom: letterDate(terms.actionFrom) ?? "N/A", actionTo: letterDate(terms.actionTo) ?? "N/A", fineAmount: fine ?? "N/A",
    // "Fine: N/A" in a warning read oddly: the fine is named only when there is one.
    actionSummary: action === "FINE" && fine ? `${ACTION_LABELS[action]} of INR ${fine}` : ACTION_LABELS[action],
  };
}

function assertWorking(kase: CaseRow) {
  if (!WORKING_STATUSES.includes(kase.status)) {
    throw new ApiError(409, kase.status === "DECISION_PENDING" ? "An action is waiting for approval; cancel that request first" : `This case is ${STATUS_LABELS[kase.status].toLowerCase()}`);
  }
}

export interface RaiseInput {
  employeeId: string; category: string; severity: (typeof SEVERITIES)[number]; incidentDate: Date; description: string; witnesses: Witness[];
}

export async function raiseCase(tx: Tx, session: Viewer, input: RaiseInput) {
  const employee = await tx.employee.findFirst({ where: { id: input.employeeId, companyId: session.companyId }, select: { id: true, status: true, firstName: true, lastName: true, employeeCode: true } });
  if (!employee) throw new ApiError(404, "Employee not found");
  if (employee.status === "EXITED") throw new ApiError(409, "This employee has exited");
  const today = await companyToday(tx, session.companyId);
  if (input.incidentDate > today) throw new ApiError(400, "The incident date cannot be in the future");
  const caseNo = await nextCaseNo(tx, session.companyId, today);
  const kase = await tx.disciplinaryCase.create({
    data: {
      companyId: session.companyId, employeeId: employee.id, caseNo, category: input.category, severity: input.severity, incidentDate: input.incidentDate,
      description: input.description, witnessesJson: input.witnesses.length ? (input.witnesses as unknown as Prisma.InputJsonArray) : undefined, createdById: session.sub,
    },
  });
  await addEvent(tx, kase.id, { kind: "RAISED", on: today, by: session.sub });
  // HR/ADMIN are told a case exists; the title carries no allegation.
  const hr = (await approverUserIds(tx, session.companyId, employee.id, { managers: false })).filter((id) => id !== session.sub);
  await notifyUsers(tx, hr, { type: "INFO", title: `Disciplinary case ${caseNo} raised`, body: `${personName(employee)} (${employee.employeeCode})`, link: caseLink(kase.id) });
  await writeAudit({ companyId: session.companyId, userId: session.sub, action: "DISCIPLINARY_RAISED", entity: DISCIPLINARY_ENTITY, entityId: kase.id, meta: { caseNo, employeeId: employee.id, category: input.category, severity: input.severity } }, tx);
  return kase;
}

async function audit(tx: Tx, session: Viewer, kase: CaseRow, action: string, meta: Record<string, unknown> = {}) {
  await writeAudit({ companyId: session.companyId, userId: session.sub, action, entity: DISCIPLINARY_ENTITY, entityId: kase.id, meta: { caseNo: kase.caseNo, ...meta } }, tx);
}

/** Issue a show-cause letter (kind SHOW_CAUSE) with a reply-by date. A later notice (e.g. amended charges) starts a new reply window. */
export async function issueShowCause(tx: Tx, session: Viewer, caseId: string, input: { allegation?: string | null; replyDays?: number | null; replyBy?: Date | null; templateId?: string | null }) {
  const kase = await lockCase(tx, caseId, session.companyId);
  assertWorking(kase);
  const today = await companyToday(tx, session.companyId);
  const replyDays = input.replyBy ? Math.round((input.replyBy.getTime() - today.getTime()) / 86400000) : input.replyDays ?? DEFAULT_REPLY_DAYS;
  if (replyDays < 1 || replyDays > MAX_WINDOW_DAYS) throw new ApiError(400, `The reply window must be 1 to ${MAX_WINDOW_DAYS} days from today`);
  const replyBy = addCalendarDays(today, replyDays);
  const allegation = input.allegation?.trim() || kase.description;
  const wording = await resolveLetterTemplate(tx, session.companyId, "SHOW_CAUSE", { templateId: input.templateId });
  const vars: LetterVars = { ...(await caseLetterVars(tx, kase)), allegation, replyBy: letterDate(replyBy), replyDays };
  await assertLetterFillable(tx, session.companyId, "SHOW_CAUSE", wording, vars);
  const letter = await issueLetter(tx, {
    companyId: session.companyId, kind: "SHOW_CAUSE", issuedById: session.sub, ...wording, vars,
    employeeId: kase.employeeId, entityType: DISCIPLINARY_ENTITY, entityId: kase.id, issuedOn: today,
  });
  await addEvent(tx, kase.id, { kind: "SHOW_CAUSE", on: today, by: session.sub, note: allegation, letterId: letter.id });
  await addEvent(tx, kase.id, { kind: "REPLY_DUE", on: replyBy, by: session.sub });
  if (kase.status === "OPEN") await tx.disciplinaryCase.update({ where: { id: kase.id }, data: { status: "SHOW_CAUSE" } });
  await notifyEmployee(tx, session.companyId, kase.employeeId, { type: "INFO", title: `Show-cause notice ${letter.refNo}`, body: `Reply by ${iso(replyBy)}`, link: caseLink(kase.id) });
  await audit(tx, session, kase, "DISCIPLINARY_SHOW_CAUSE", { letterId: letter.id, refNo: letter.refNo, replyBy: iso(replyBy) });
  return letter;
}

/** Give the employee more time to reply to the latest show-cause. */
export async function extendReply(tx: Tx, session: Viewer, caseId: string, replyBy: Date) {
  const kase = await lockCase(tx, caseId, session.companyId);
  assertWorking(kase);
  const today = await companyToday(tx, session.companyId);
  const nj = naturalJustice(kase.events, today);
  if (!nj.showCauseIssued) throw new ApiError(409, "Issue a show-cause notice first");
  if (nj.replyBy && iso(replyBy)! <= nj.replyBy) throw new ApiError(400, `Choose a date after the current reply date (${nj.replyBy})`);
  if (replyBy.getTime() > addCalendarDays(today, MAX_WINDOW_DAYS).getTime()) throw new ApiError(400, `The reply date must be within ${MAX_WINDOW_DAYS} days`);
  await addEvent(tx, kase.id, { kind: "REPLY_DUE", on: replyBy, by: session.sub, note: "Reply window extended" });
  await notifyEmployee(tx, session.companyId, kase.employeeId, { type: "INFO", title: `Reply date extended: ${kase.caseNo}`, body: `Reply by ${iso(replyBy)}`, link: caseLink(kase.id) });
  await audit(tx, session, kase, "DISCIPLINARY_REPLY_EXTENDED", { replyBy: iso(replyBy) });
}

/** Record the employee's reply (by HR, or by the employee themself). Late replies are accepted and marked. */
export async function recordReply(tx: Tx, session: Viewer, caseId: string, input: { text: string; on?: Date | null; documentId?: string | null }, bySubject: boolean) {
  const kase = await lockCase(tx, caseId, session.companyId);
  if (kase.status !== "SHOW_CAUSE" && kase.status !== "ENQUIRY") throw new ApiError(409, "A reply can be recorded only while the show-cause or enquiry is open");
  const today = await companyToday(tx, session.companyId);
  const nj = naturalJustice(kase.events, today);
  if (!nj.showCauseIssued) throw new ApiError(409, "No show-cause notice has been issued");
  const on = bySubject ? today : input.on ?? today;
  if (on > today) throw new ApiError(400, "The reply date cannot be in the future");
  if (nj.showCauseOn && iso(on)! < nj.showCauseOn) throw new ApiError(400, "The reply date cannot be before the show-cause notice");
  if (input.documentId) {
    const doc = await tx.document.findFirst({ where: { id: input.documentId, employeeId: kase.employeeId, employee: { companyId: session.companyId } }, select: { id: true } });
    if (!doc) throw new ApiError(404, "Attach a document from this employee's documents");
  }
  const late = !!nj.replyBy && iso(on)! > nj.replyBy;
  await addEvent(tx, kase.id, { kind: "REPLY_RECEIVED", on, by: session.sub, note: late ? `[Received after ${nj.replyBy}] ${input.text}` : input.text, documentId: input.documentId ?? null });
  if (bySubject) {
    const hr = (await approverUserIds(tx, session.companyId, kase.employeeId, { managers: false }));
    await notifyUsers(tx, hr, { type: "INFO", title: `Reply received: ${kase.caseNo}`, link: caseLink(kase.id) });
  }
  await audit(tx, session, kase, "DISCIPLINARY_REPLY", { bySubject, late });
}

/** Internal note, enquiry record or hearing record. Enquiry/hearing move the case to ENQUIRY. */
export async function addNote(tx: Tx, session: Viewer, caseId: string, input: { kind: "NOTE" | "ENQUIRY" | "HEARING"; on?: Date | null; note: string }) {
  const kase = await lockCase(tx, caseId, session.companyId);
  if (input.kind === "NOTE") {
    if (kase.status === "CLOSED" || kase.status === "WITHDRAWN") throw new ApiError(409, `This case is ${STATUS_LABELS[kase.status].toLowerCase()}`);
  } else assertWorking(kase);
  const today = await companyToday(tx, session.companyId);
  const on = input.on ?? today;
  if (input.kind !== "HEARING" && on > today) throw new ApiError(400, "The date cannot be in the future");
  if (input.kind === "HEARING" && on.getTime() > addCalendarDays(today, MAX_WINDOW_DAYS).getTime()) throw new ApiError(400, `A hearing date must be within ${MAX_WINDOW_DAYS} days`);
  await addEvent(tx, kase.id, { kind: input.kind, on, by: session.sub, note: input.note });
  if (input.kind !== "NOTE" && kase.status !== "ENQUIRY") await tx.disciplinaryCase.update({ where: { id: kase.id }, data: { status: "ENQUIRY" } });
  // The employee is told a hearing date (never the note).
  if (input.kind === "HEARING" && on >= today && (await issuedToSubject(tx, kase.id))) {
    await notifyEmployee(tx, session.companyId, kase.employeeId, { type: "INFO", title: `Hearing on ${iso(on)}: ${kase.caseNo}`, link: caseLink(kase.id) });
  }
  await audit(tx, session, kase, `DISCIPLINARY_${input.kind}`, { on: iso(on) });
}

export interface ProposeInput {
  action: DisciplinaryAction; note: string; actionFrom?: Date | null; actionTo?: Date | null; fineAmount?: number | null; appealDays?: number | null;
  /**
   * Note for the approvers (a FINE above the pay policy's cap:
   * fineApprovalNotice in src/lib/discipline-pay.ts, no wage figures). Kept
   * on the approval and shown in its inbox description.
   */
  approverNotice?: string | null;
}

/**
 * Key of the approvers' note on a DISCIPLINARY_ACTION approval. It is kept on
 * the first entry of ApprovalRequest.stepsJson, the request's only JSON field
 * (the approval engine ignores unknown keys there).
 */
const APPROVER_NOTICE_KEY = "approverNotice";

/** The approvers' note stored on a DISCIPLINARY_ACTION approval, if any. */
export function approverNoticeOf(request: Pick<ApprovalRequest, "stepsJson">): string | null {
  const first = readSteps(request.stepsJson)[0] as unknown as Record<string, unknown> | undefined;
  const value = first?.[APPROVER_NOTICE_KEY];
  return typeof value === "string" && value.trim() ? value : null;
}

/** Propose an action: checks natural justice and the decision letter, then opens a DISCIPLINARY_ACTION approval. */
export async function proposeAction(tx: Tx, session: Viewer, caseId: string, input: ProposeInput) {
  const kase = await lockCase(tx, caseId, session.companyId);
  assertWorking(kase);
  const today = await companyToday(tx, session.companyId);
  const terms = { actionFrom: input.actionFrom ?? null, actionTo: input.actionTo ?? null, fineAmount: input.fineAmount ?? null };
  const problem = validateActionTerms(input.action, terms);
  if (problem) throw new ApiError(400, problem);
  if (needsShowCause(input.action)) {
    const nj = naturalJustice(kase.events, today);
    if (!nj.showCauseIssued) throw new ApiError(409, `Issue a show-cause notice before proposing ${ACTION_LABELS[input.action].toLowerCase()}`);
    if (!nj.satisfied) throw new ApiError(409, `Record the employee's reply or wait until the reply date (${nj.replyBy}) has passed`);
  }
  const appealDays = input.appealDays ?? DEFAULT_APPEAL_DAYS;
  if (appealDays < 1 || appealDays > MAX_WINDOW_DAYS) throw new ApiError(400, `The appeal window must be 1 to ${MAX_WINDOW_DAYS} days`);

  // Fail now, not at approval, if the decision letter cannot be filled.
  const kind = DECISION_LETTER_KIND[input.action];
  if (kind) {
    const wording = await resolveLetterTemplate(tx, session.companyId, kind, { useCompanyTemplate: kind !== "OTHER" });
    const vars: LetterVars = { ...(await caseLetterVars(tx, kase)), ...termVars(input.action, terms), decisionNote: input.note, appealBy: letterDate(addCalendarDays(today, appealDays)), appealDays };
    await assertLetterFillable(tx, session.companyId, kind, wording, vars);
  }

  const suspensionDays = input.action === "SUSPENSION" && terms.actionFrom && terms.actionTo ? Math.round((terms.actionTo.getTime() - terms.actionFrom.getTime()) / 86400000) + 1 : null;
  const approval = await startApproval(tx, {
    companyId: session.companyId, module: DISCIPLINARY_MODULE, entityType: DISCIPLINARY_ENTITY, entityId: kase.id,
    title: `${ACTION_LABELS[input.action]}: case ${kase.caseNo} (${kase.employee.employeeCode})`,
    requesterUserId: session.sub, subjectEmployeeId: kase.employeeId,
    amount: terms.fineAmount, days: suspensionDays,
  });
  const approverNotice = input.action === "FINE" ? input.approverNotice?.trim().slice(0, 1000) || null : null;
  if (approverNotice && approval.status === "PENDING") {
    const request = await tx.approvalRequest.findUniqueOrThrow({ where: { id: approval.id }, select: { stepsJson: true } });
    const steps = readSteps(request.stepsJson);
    if (steps.length) {
      const [first, ...rest] = steps;
      await tx.approvalRequest.update({ where: { id: approval.id }, data: { stepsJson: [{ ...first, [APPROVER_NOTICE_KEY]: approverNotice }, ...rest] as unknown as Prisma.InputJsonArray } });
    }
  }
  await tx.disciplinaryCase.update({
    where: { id: kase.id },
    data: { status: "DECISION_PENDING", proposedAction: input.action, actionFrom: terms.actionFrom, actionTo: terms.actionTo, fineAmount: terms.fineAmount, approvalRequestId: approval.id },
  });
  await addEvent(tx, kase.id, { kind: "ACTION_PROPOSED", on: today, by: session.sub, note: `${ACTION_LABELS[input.action]}: ${input.note}` });
  await addEvent(tx, kase.id, { kind: "APPEAL_WINDOW", on: today, by: session.sub, note: String(appealDays) });
  await audit(tx, session, kase, "DISCIPLINARY_PROPOSED", { action: input.action, approvalRequestId: approval.id, appealDays, ...(approverNotice ? { approverNotice } : {}) });
  return approval;
}

/** Approval handler: the decision. Records the action, issues the letter and tells the employee. */
export async function applyApprovedAction(tx: Tx, request: ApprovalRequest) {
  const kase = await lockCase(tx, request.entityId, request.companyId);
  if (kase.status !== "DECISION_PENDING" || kase.approvalRequestId !== request.id || !kase.proposedAction) {
    throw new ApiError(409, "This case is no longer waiting for this decision");
  }
  const action = kase.proposedAction;
  const today = await companyToday(tx, request.companyId);
  if (needsShowCause(action) && !naturalJustice(kase.events, today).satisfied) throw new ApiError(409, "The show-cause step is incomplete for this case");
  const approved = await tx.approvalAction.findFirst({ where: { requestId: request.id, decision: "APPROVED" }, orderBy: { createdAt: "desc" } });
  const deciderId = approved?.actorUserId ?? request.requesterUserId ?? kase.createdById;
  const proposal = latestNote(kase, "ACTION_PROPOSED");
  const proposalReason = proposal?.replace(/^[^:]*:\s*/, "") ?? null;
  const decisionNote = approved?.comment?.trim() || proposalReason || ACTION_LABELS[action];
  const appealDays = Number(latestNote(kase, "APPEAL_WINDOW")) || DEFAULT_APPEAL_DAYS;
  const lastAppealDay = addCalendarDays(today, appealDays);

  const kind = DECISION_LETTER_KIND[action];
  let letter: { id: string; refNo: string } | null = null;
  if (kind) {
    const wording = await resolveLetterTemplate(tx, request.companyId, kind, { useCompanyTemplate: kind !== "OTHER" });
    const vars: LetterVars = { ...(await caseLetterVars(tx, kase)), ...termVars(action, kase), decisionNote, appealBy: letterDate(lastAppealDay), appealDays };
    letter = await issueLetter(tx, {
      companyId: request.companyId, kind, issuedById: deciderId, ...wording, vars,
      employeeId: kase.employeeId, entityType: DISCIPLINARY_ENTITY, entityId: kase.id, issuedOn: today,
    });
  }
  await tx.disciplinaryCase.update({ where: { id: kase.id }, data: { status: "DECIDED", action, decidedById: deciderId, decidedAt: new Date(), decisionNote } });
  await addEvent(tx, kase.id, { kind: "DECIDED", on: today, by: deciderId, note: ACTION_LABELS[action], letterId: letter?.id ?? null });
  const subjectInformed = !!letter || (await issuedToSubject(tx, kase.id));
  if (action !== "NONE" && subjectInformed) await addEvent(tx, kase.id, { kind: "APPEAL_BY", on: lastAppealDay, by: deciderId });
  if (subjectInformed) {
    await notifyEmployee(tx, request.companyId, kase.employeeId, {
      type: "INFO", title: `Decision in case ${kase.caseNo}: ${ACTION_LABELS[action]}`,
      body: action !== "NONE" ? `You may appeal until ${iso(lastAppealDay)}` : null, link: caseLink(kase.id),
    });
  }
  await writeAudit({ companyId: request.companyId, userId: deciderId, action: "DISCIPLINARY_DECIDED", entity: DISCIPLINARY_ENTITY, entityId: kase.id, meta: { caseNo: kase.caseNo, action, letterId: letter?.id ?? null, approvalRequestId: request.id } }, tx);
}

/** Approval handler: rejected or cancelled. The case returns to the stage it was in. */
export async function revertProposal(tx: Tx, request: ApprovalRequest, outcome: "REJECTED" | "CANCELLED") {
  const kase = await lockCase(tx, request.entityId, request.companyId);
  if (kase.status !== "DECISION_PENDING" || kase.approvalRequestId !== request.id) return;
  const last = await tx.approvalAction.findFirst({ where: { requestId: request.id, decision: outcome }, orderBy: { createdAt: "desc" } });
  const by = last?.actorUserId ?? request.requesterUserId ?? kase.createdById;
  const today = await companyToday(tx, request.companyId);
  await tx.disciplinaryCase.update({ where: { id: kase.id }, data: { status: stageBeforeProposal(kase.events), proposedAction: null, actionFrom: null, actionTo: null, fineAmount: null } });
  await addEvent(tx, kase.id, { kind: outcome === "REJECTED" ? "PROPOSAL_REJECTED" : "PROPOSAL_CANCELLED", on: today, by, note: last?.comment ?? null });
  await writeAudit({ companyId: request.companyId, userId: by, action: `DISCIPLINARY_PROPOSAL_${outcome}`, entity: DISCIPLINARY_ENTITY, entityId: kase.id, meta: { caseNo: kase.caseNo, approvalRequestId: request.id } }, tx);
}

/** The employee appeals a decided action within the appeal window (one appeal per case). */
export async function fileAppeal(tx: Tx, session: Viewer, caseId: string, grounds: string) {
  const kase = await lockCase(tx, caseId, session.companyId);
  if (!session.employeeId || kase.employeeId !== session.employeeId) throw new ApiError(403, "Only the employee concerned can appeal");
  if (kase.status !== "DECIDED" || !kase.action || kase.action === "NONE") throw new ApiError(409, "There is no decided action to appeal");
  if (kase.appeals.length) throw new ApiError(409, "An appeal has already been filed in this case");
  const today = await companyToday(tx, session.companyId);
  const lastDay = appealBy(kase.events);
  if (!lastDay || today > lastDay) throw new ApiError(409, lastDay ? `The appeal window closed on ${iso(lastDay)}` : "This decision cannot be appealed here");
  let appeal;
  try {
    appeal = await tx.disciplinaryAppeal.create({ data: { caseId: kase.id, filedOn: today, grounds } });
  } catch (error) {
    if ((error as { code?: string }).code === "P2002") throw new ApiError(409, "An appeal is already pending in this case");
    throw error;
  }
  await tx.disciplinaryCase.update({ where: { id: kase.id }, data: { status: "APPEALED" } });
  await addEvent(tx, kase.id, { kind: "APPEAL_FILED", on: today, by: session.sub, note: grounds });
  const hr = await approverUserIds(tx, session.companyId, kase.employeeId, { managers: false });
  await notifyUsers(tx, hr, { type: "INFO", title: `Appeal filed: ${kase.caseNo}`, link: caseLink(kase.id) });
  await audit(tx, session, kase, "DISCIPLINARY_APPEAL_FILED", { appealId: appeal.id });
  return appeal;
}

export interface AppealDecisionInput {
  outcome: AppealOutcome; decision: string; newAction?: DisciplinaryAction | null;
  actionFrom?: Date | null; actionTo?: Date | null; fineAmount?: number | null; templateId?: string | null;
}

/**
 * Why `userId` may not decide the appeal, or null. An appeal is a fresh look
 * at the decision: neither the person who took (approved) the original action
 * nor the person who proposed it decides the appeal.
 */
export function appealDeciderConflict(kase: Pick<CaseRow, "decidedById" | "events">, userId: string): string | null {
  if (kase.decidedById === userId) return "The appeal must be decided by someone other than the person who took the original decision";
  const proposal = chronological(kase.events).filter((e) => e.kind === "ACTION_PROPOSED").pop();
  if (proposal?.byUserId === userId) return "The appeal must be decided by someone other than the person who proposed the original action";
  return null;
}

/** Decide the pending appeal (disciplinary.decide, not the original decider or proposer) and issue an APPEAL_DECISION letter. */
export async function decideAppeal(tx: Tx, session: Viewer, caseId: string, input: AppealDecisionInput) {
  const kase = await lockCase(tx, caseId, session.companyId);
  const appeal = kase.appeals.find((a) => a.status === "PENDING");
  if (kase.status !== "APPEALED" || !appeal || !kase.action) throw new ApiError(409, "There is no pending appeal in this case");
  const conflict = appealDeciderConflict(kase, session.sub);
  if (conflict) throw new ApiError(403, conflict);
  const original = kase.action;
  let action: DisciplinaryAction = original;
  let terms = { actionFrom: kase.actionFrom, actionTo: kase.actionTo, fineAmount: kase.fineAmount == null ? null : Number(kase.fineAmount) };
  if (input.outcome === "UPHELD") {
    action = "NONE";
    terms = { actionFrom: null, actionTo: null, fineAmount: null };
  } else if (input.outcome === "MODIFIED") {
    if (!input.newAction) throw new ApiError(400, "Choose the modified action");
    if (ACTION_RANK[input.newAction] >= ACTION_RANK[original]) throw new ApiError(400, `On appeal the action can only be reduced below ${ACTION_LABELS[original].toLowerCase()}`);
    action = input.newAction;
    terms = { actionFrom: input.actionFrom ?? null, actionTo: input.actionTo ?? null, fineAmount: input.fineAmount ?? null };
    const problem = validateActionTerms(action, terms);
    if (problem) throw new ApiError(400, problem);
  }
  const today = await companyToday(tx, session.companyId);
  const wording = await resolveLetterTemplate(tx, session.companyId, "APPEAL_DECISION", { templateId: input.templateId });
  const vars: LetterVars = {
    ...(await caseLetterVars(tx, kase)), ...termVars(action, terms),
    appealFiledOn: letterDate(appeal.filedOn), appealOutcome: OUTCOME_LABELS[input.outcome], appealDecision: input.decision, originalAction: ACTION_LABELS[original],
  };
  await assertLetterFillable(tx, session.companyId, "APPEAL_DECISION", wording, vars);
  const letter = await issueLetter(tx, {
    companyId: session.companyId, kind: "APPEAL_DECISION", issuedById: session.sub, ...wording, vars,
    employeeId: kase.employeeId, entityType: DISCIPLINARY_ENTITY, entityId: kase.id, issuedOn: today,
  });
  await tx.disciplinaryAppeal.update({ where: { id: appeal.id }, data: { status: input.outcome, decision: input.decision, newAction: input.outcome === "REJECTED" ? null : action, decidedById: session.sub, decidedOn: today } });
  await tx.disciplinaryCase.update({ where: { id: kase.id }, data: { status: "DECIDED", action, actionFrom: terms.actionFrom, actionTo: terms.actionTo, fineAmount: terms.fineAmount } });
  await addEvent(tx, kase.id, { kind: "APPEAL_DECIDED", on: today, by: session.sub, note: `${OUTCOME_LABELS[input.outcome]}. ${input.decision}`, letterId: letter.id });
  await notifyEmployee(tx, session.companyId, kase.employeeId, { type: "INFO", title: `Appeal decided: ${kase.caseNo}`, body: OUTCOME_LABELS[input.outcome], link: caseLink(kase.id) });
  await audit(tx, session, kase, "DISCIPLINARY_APPEAL_DECIDED", { appealId: appeal.id, outcome: input.outcome, from: original, to: action, letterId: letter.id });
  return letter;
}

/** Close a decided case once the appeal window has passed or the appeal is decided. */
export async function closeCase(tx: Tx, session: Viewer, caseId: string, note?: string | null) {
  const kase = await lockCase(tx, caseId, session.companyId);
  if (kase.status !== "DECIDED") throw new ApiError(409, kase.status === "APPEALED" ? "Decide the pending appeal first" : "Only a decided case can be closed; withdraw it instead");
  const today = await companyToday(tx, session.companyId);
  const lastDay = appealBy(kase.events);
  if (!kase.appeals.length && lastDay && today <= lastDay) throw new ApiError(409, `The employee can appeal until ${iso(lastDay)}; close the case after that`);
  await tx.disciplinaryCase.update({ where: { id: kase.id }, data: { status: "CLOSED" } });
  await addEvent(tx, kase.id, { kind: "CLOSED", on: today, by: session.sub, note: note ?? null });
  await audit(tx, session, kase, "DISCIPLINARY_CLOSED");
}

/** Withdraw a case before any decision. The raiser may withdraw while it is still OPEN with no letter issued. */
export async function withdrawCase(tx: Tx, session: Viewer, caseId: string, reason: string, asManager: boolean) {
  const kase = await lockCase(tx, caseId, session.companyId);
  assertWorking(kase);
  const informed = kase.events.some((e) => e.letterId);
  if (!asManager && (kase.createdById !== session.sub || kase.status !== "OPEN" || informed)) throw new ApiError(403, "You do not have permission for this action");
  const today = await companyToday(tx, session.companyId);
  await tx.disciplinaryCase.update({ where: { id: kase.id }, data: { status: "WITHDRAWN" } });
  await addEvent(tx, kase.id, { kind: "WITHDRAWN", on: today, by: session.sub, note: reason });
  if (informed) await notifyEmployee(tx, session.companyId, kase.employeeId, { type: "INFO", title: `Case ${kase.caseNo} withdrawn`, link: caseLink(kase.id) });
  await audit(tx, session, kase, "DISCIPLINARY_WITHDRAWN", { reason });
}
