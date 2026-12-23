import { db } from "@/lib/db";
import { ApiError, handle, jsonError, requireAuth } from "@/lib/api";
import { requirePermission } from "@/lib/permissions";
import { companyDay } from "@/lib/lifecycle";
import { managedPlantIds } from "@/lib/training";
import {
  SECTION_KEYS, SECTION_TITLES, buildSection, isSectionKey, monthOf, sectionAllowed, shiftMonth, type TowerContext,
} from "@/lib/control-tower";

/**
 * Management control tower (controltower.view, PLANT or COMPANY).
 *
 * GET                      — the plants the viewer may filter by and the
 *                            sections their permissions open.
 * GET ?section=<key>       — one section's tiles ({ section: null } when it is
 *                            hidden for this viewer, e.g. safety without data).
 * ?plantId=<id>            — narrow to one plant the viewer may see.
 *
 * Live figures: never cached by the browser or a proxy.
 */
const NO_STORE = { "Cache-Control": "private, no-store" };

export const GET = handle(async (req) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "controltower.view", "PLANT");
  const plants = await managedPlantIds(session, scope);
  if (plants && !plants.length) throw new ApiError(403, "You are not assigned to any plant");

  const params = new URL(req.url).searchParams;
  const plantId = params.get("plantId") || null;
  const sectionParam = params.get("section");
  if (sectionParam !== null && !isSectionKey(sectionParam)) return jsonError(`section must be one of ${SECTION_KEYS.join(", ")}`);
  if (plantId) {
    const plant = await db.location.findFirst({ where: { id: plantId, companyId: session.companyId }, select: { id: true } });
    if (!plant) return jsonError("Plant not found", 404);
    if (plants && !plants.includes(plantId)) throw new ApiError(403, "You cannot view this plant");
  }

  const on = await companyDay(session.companyId);
  const ctx: TowerContext = { on, now: new Date(), plantIds: plantId ? [plantId] : plants, plantFilter: plantId };
  const base = { on: on.toISOString().slice(0, 10), month: monthOf(on), lastMonth: shiftMonth(monthOf(on), -1), plantId, generatedAt: ctx.now.toISOString() };

  if (sectionParam !== null) {
    const section = await buildSection(db, session, sectionParam, ctx);
    return Response.json({ ...base, section }, { headers: NO_STORE });
  }

  const [locations, allowed] = await Promise.all([
    db.location.findMany({ where: { companyId: session.companyId, isActive: true, ...(plants ? { id: { in: plants } } : {}) }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    Promise.all(SECTION_KEYS.map(async (key) => ((await sectionAllowed(session, key, ctx)) ? key : null))),
  ]);
  return Response.json({
    ...base,
    allPlants: plants === null,
    plants: locations,
    sections: allowed.filter((key): key is NonNullable<typeof key> => key !== null).map((key) => ({ key, title: SECTION_TITLES[key] })),
  }, { headers: NO_STORE });
});
