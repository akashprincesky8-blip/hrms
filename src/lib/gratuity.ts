/**
 * Statutory gratuity (India, Payment of Gratuity Act 1972).
 *
 * The engine never decides eligibility on its own: it recomputes from the
 * employee's recorded joining and leaving dates and their verified monthly
 * basic (plus dearness allowance, when one exists) and returns the figure
 * *with its basis* so a human reviewer can approve it. Nothing here writes a
 * settlement; the reviewer's entered amount stays authoritative, and the route
 * refuses amounts above the statutory ceiling.
 *
 * Rules implemented:
 *  - eligibility: five years of continuous service, where 4 years + 240 days
 *    in the fifth year counts as five;
 *  - 15 days' wages per completed year of service (months beyond the last
 *    completed year are ignored, as the Act prescribes);
 *  - a month is 26 working days, so daily wages = monthly wages / 26;
 *  - the statutory ceiling under Section 4(3) (₹20,00,000 since 2018).
 */
export const GRATUITY_CEILING = 2_000_000;
/** Days that count as a full year of service in the fifth year. */
export const GRATUITY_FIFTH_YEAR_DAYS = 240;
export const GRATUITY_MIN_YEARS = 5;

export interface GratuityInput {
  dateOfJoining: Date;
  dateOfLeaving: Date;
  /** Verified monthly basic (last drawn). */
  basicMonthly: number;
  /** Dearness allowance included in "wages" under the Act, when applicable. */
  dearnessAllowanceMonthly?: number;
  /** Override only with a reviewed compliance note (e.g. a settled court order). */
  ceiling?: number;
}

export interface ServicePeriod {
  years: number;
  months: number;
  days: number;
  totalDays: number;
  /** Completed years used for the money calculation. */
  completedYears: number;
  /** 4 years + ≥240 days in the fifth year counts as five years. */
  eligible: boolean;
}

const DAY = 86_400_000;

/** Calendar-accurate service between two dates (UTC day boundaries). */
export function servicePeriod(dateOfJoining: Date, dateOfLeaving: Date): ServicePeriod {
  const start = Date.UTC(dateOfJoining.getUTCFullYear(), dateOfJoining.getUTCMonth(), dateOfJoining.getUTCDate());
  const end = Date.UTC(dateOfLeaving.getUTCFullYear(), dateOfLeaving.getUTCMonth(), dateOfLeaving.getUTCDate());
  const totalDays = Math.max(0, Math.round((end - start) / DAY));
  // The last working day is part of service.
  let years = dateOfLeaving.getUTCFullYear() - dateOfJoining.getUTCFullYear();
  let months = dateOfLeaving.getUTCMonth() - dateOfJoining.getUTCMonth();
  let days = dateOfLeaving.getUTCDate() - dateOfJoining.getUTCDate();
  if (days < 0) {
    months -= 1;
    const previousMonth = new Date(Date.UTC(dateOfLeaving.getUTCFullYear(), dateOfLeaving.getUTCMonth(), 0));
    days += previousMonth.getUTCDate();
  }
  if (months < 0) {
    years -= 1;
    months += 12;
  }
  if (years < 0) return { years: 0, months: 0, days: 0, totalDays, completedYears: 0, eligible: false };

  const eligible = years >= GRATUITY_MIN_YEARS || (years === GRATUITY_MIN_YEARS - 1 && totalDays >= (GRATUITY_MIN_YEARS - 1) * 365 + GRATUITY_FIFTH_YEAR_DAYS);
  return {
    years,
    months,
    days,
    totalDays,
    completedYears: years,
    eligible,
  };
}

export interface GratuityResult {
  eligible: boolean;
  /** Amount payable after applying the ceiling. */
  amount: number;
  /** Amount before the ceiling, for the reviewer's information. */
  gross: number;
  ceiling: number;
  capped: boolean;
  completedYears: number;
  service: ServicePeriod;
  /** Human-readable basis stored with the settlement. */
  basis: string;
  reason?: string;
}

const round2 = (value: number) => Math.round(value * 100) / 100;

export function computeGratuity(input: GratuityInput): GratuityResult {
  const service = servicePeriod(input.dateOfJoining, input.dateOfLeaving);
  const ceiling = input.ceiling ?? GRATUITY_CEILING;
  const wages = Math.max(0, input.basicMonthly) + Math.max(0, input.dearnessAllowanceMonthly ?? 0);
  const base: GratuityResult = {
    eligible: false,
    amount: 0,
    gross: 0,
    ceiling,
    capped: false,
    completedYears: service.completedYears,
    service,
    basis: "",
  };

  if (input.dateOfLeaving < input.dateOfJoining) {
    return { ...base, basis: "Leaving date precedes joining date", reason: "Check the joining and last working dates" };
  }
  if (!service.eligible) {
    return {
      ...base,
      basis: `Service ${service.years}y ${service.months}m ${service.days}d (${service.totalDays} days) — below the five-year continuous-service threshold`,
      reason: "Less than five years of continuous service; gratuity is payable only on the statutory exceptions (death/disablement)",
    };
  }
  if (wages <= 0) {
    return { ...base, eligible: true, basis: "No verified monthly basic on record", reason: "Record the verified basic (and DA) before computing gratuity" };
  }

  // 15 days' wages per completed year, with a 26-day month.
  const gross = round2((wages * 15 * service.completedYears) / 26);
  const amount = Math.min(gross, ceiling);
  const basis = [
    `Service ${service.years}y ${service.months}m (${service.completedYears} completed years)`,
    `wages ₹${round2(wages).toFixed(2)}/month = ₹${round2((wages * 15) / 26).toFixed(2)} per 15 days`,
    `15 × ${round2((wages * 15) / 26).toFixed(2)} × ${service.completedYears} = ₹${gross.toFixed(2)}`,
    `ceiling ₹${ceiling.toFixed(2)}${gross > ceiling ? " applied" : ""}`,
  ].join(" · ");

  return {
    eligible: true,
    amount,
    gross,
    ceiling,
    capped: gross > ceiling,
    completedYears: service.completedYears,
    service,
    basis,
    ...(gross > ceiling ? { reason: `Gross gratuity exceeds the statutory ceiling; ₹${ceiling.toFixed(2)} is payable` } : {}),
  };
}
