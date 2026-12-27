import { db } from "./db";

/**
 * Who may approve Indian compensation schedules: active administrators the
 * company designated in Settings -> Permissions, plus the user ids listed in
 * the COMPLIANCE_REVIEWERS environment variable (kept for existing installs).
 * Independence is still checked by the caller: nobody reviews their own
 * proposal or their own schedule.
 */
export function envReviewerIds(): string[] {
  return (process.env.COMPLIANCE_REVIEWERS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

/** The ids stored for the company (never the env ones). */
export async function storedReviewerIds(companyId: string): Promise<string[]> {
  const row = await db.companySettings.findUnique({ where: { companyId }, select: { complianceReviewerIds: true } });
  const ids = row?.complianceReviewerIds;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

export async function isComplianceReviewer(companyId: string, userId: string): Promise<boolean> {
  if (envReviewerIds().includes(userId)) return true;
  if (!(await storedReviewerIds(companyId)).includes(userId)) return false;
  // A stored id counts only while that user is still an active administrator of this company.
  return (await db.user.count({ where: { id: userId, companyId, role: "ADMIN", isActive: true } })) === 1;
}
