import { db } from "@/lib/db";
import { handle, requireAuth } from "@/lib/api";
import { permissionScope } from "@/lib/permissions";
import { plantIdsFor } from "@/lib/plant-scope";
import { GATE_STATUS_LABELS, ID_TYPES, VEHICLE_PURPOSES, VEHICLE_TYPES, deskAccess, deskCovers } from "@/lib/gate";

/** What the gate page may show the viewer: invite rights, desk plants and the pick lists. */
export const GET = handle(async () => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  const [desk, inviteScope, plantIds] = await Promise.all([deskAccess(session), permissionScope(session, "gate.visitors.invite"), plantIdsFor(session)]);
  const all = await db.location.findMany({ where: { companyId: session.companyId, isActive: true }, select: { id: true, name: true }, orderBy: { name: "asc" } });
  return Response.json({
    me: { role: session.role, employeeId: session.employeeId ?? null },
    invite: { scope: inviteScope, allowed: inviteScope !== "NONE", forOthers: inviteScope !== "NONE" && inviteScope !== "OWN" },
    desk: desk ? { plants: all.filter((plant) => deskCovers(desk, plant.id)), blacklist: desk.plants === null && (await permissionScope(session, "gate.security")) === "COMPANY" } : null,
    plants: plantIds ? all.filter((plant) => plantIds.includes(plant.id)) : all,
    vehicleTypes: VEHICLE_TYPES, purposes: VEHICLE_PURPOSES, idTypes: ID_TYPES,
    statuses: Object.entries(GATE_STATUS_LABELS).map(([value, label]) => ({ value, label })),
  });
});
