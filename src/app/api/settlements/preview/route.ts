import { db } from "@/lib/db";
import { handle, jsonError, requireAuth } from "@/lib/api";
import { fnfPreview } from "@/lib/encashment";
import { requirePermission } from "@/lib/permissions";
import { scopedEmployeeWhere } from "@/lib/plant-scope";

/**
 * Read-only preview; uses the same verified wages and rules as preparation.
 * The gratuity fields are unchanged; `computed` adds the proposed F&F figures
 * (unpaid salary, leave encashment, notice recovery / pay, gratuity, held
 * salaries to release, advances) with their working, and `computed.assets`:
 * unreturned assets, APPROVED asset recoveries (deducted as assetRecovery)
 * and recoveries still awaiting approval.
 */
export const GET = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const { companyId } = session;
  const scope = await requirePermission(session, "settlements.prepare", "PLANT");
  const code = new URL(req.url).searchParams.get("code")?.trim();
  if (!code) return jsonError("Employee code missing");
  if (!(await db.employee.count({ where: { companyId, employeeCode: code, AND: [await scopedEmployeeWhere(session, scope)] } })))
    return jsonError("Select an exited employee with a recorded last working day", 404);
  return Response.json(await fnfPreview(companyId, code), {
    headers: { "Cache-Control": "private, no-store" },
  });
});
