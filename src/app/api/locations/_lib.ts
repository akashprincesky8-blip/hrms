/**
 * Shared by the locations and settings routes (not a route file).
 *
 * What a non-HR viewer may see of a plant: no geo-fence coordinates and no
 * statutory registrations (PF establishment, ESI employer, factory licence,
 * PT and LWF numbers).
 */
export const STATUTORY_LOCATION_FIELDS = ["pfEstablishmentCode", "esiEmployerCode", "factoryLicenceNo", "factoryLicenceValidTo", "ptRegistrationNo", "lwfRegistrationNo"] as const;
const HIDDEN = ["geoLat", "geoLng", ...STATUTORY_LOCATION_FIELDS] as const;

export function publicLocation<T extends Record<string, unknown>>(location: T): Omit<T, (typeof HIDDEN)[number]> {
  const visible: Record<string, unknown> = { ...location };
  for (const key of HIDDEN) delete visible[key];
  return visible as Omit<T, (typeof HIDDEN)[number]>;
}
