import { db } from "@/lib/db";
import { ApiError, handle, jsonError } from "@/lib/api";
import { authenticateDevice } from "@/lib/kiosk";
import { kioskAuthenticationOptions } from "@/lib/webauthn";

/**
 * Passkey options for a punch on the shared office device.
 *
 * `?code=` is the employee code shown on the kiosk after a face match (or typed
 * by the operator). Only employees who enrolled a credential on this phone get
 * options; every other punch path stays face-based.
 */
export const GET = handle(async (req: Request) => {
  const device = await authenticateDevice(req);
  const code = new URL(req.url).searchParams.get("code")?.trim();
  if (!code) return jsonError("Employee code missing");
  const employee = await db.employee.findFirst({
    where: { companyId: device.companyId, employeeCode: code, status: { in: ["ACTIVE", "ON_LEAVE"] } },
    select: { userId: true },
  });
  if (!employee?.userId) throw new ApiError(404, "This employee has no account on this system");
  const options = await kioskAuthenticationOptions({ request: req, userId: employee.userId, companyId: device.companyId });
  return Response.json({ options });
});
