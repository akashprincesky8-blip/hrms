/**
 * Statutory gratuity (India, Payment of Gratuity Act 1972).
 *
 * The engine never decides eligibility on its own: it recomputes from the
 * employee's recorded joining and leaving dates and their verified monthly
 * basic (plus dearness allowance, when one exists) and returns the figure
 * *with its basis* so a human reviewer can approve it. Nothing here writes a
 * settlement; the reviewer's entered amount stays authoritative, and the route
 * refuses amounts above the computed entitlement.
 *
 * Ordinary five-year eligibility is the default. The jurisdiction-dependent
 * 240-day interpretation is opt-in after compliance review. Death/disablement
 * exceptions require a separate reviewed process; this engine does not infer them.
 * A fraction exceeding six months counts as another year for the amount.
 *
 * Formula factors: a published GRATUITY statutory rule (ceilingAmount,
 * daysPerYear, divisor, minimumServiceYears; see settlement-gratuity.ts)
 * wins. Without one, the documented defaults below keep the previous
 * behaviour: ceiling 20,00,000, 15 days' wages per completed year, a 26-day
 * month and five years of continuous service.
 */
export const GRATUITY_CEILING = 2_000_000;
/** Reviewed, opt-in fifth-year eligibility threshold. */
export const GRATUITY_FIFTH_YEAR_DAYS = 240;
export const GRATUITY_MIN_YEARS = 5;
/** Default days' wages per completed year and day divisor (without a published rule). */
export const GRATUITY_DAYS_PER_YEAR = 15;
export const GRATUITY_DIVISOR = 26;

export interface GratuityInput {
  dateOfJoining: Date;
  dateOfLeaving: Date;
  /** Verified monthly basic (last drawn). */
  basicMonthly: number;
  /** Dearness allowance included in "wages" under the Act, when applicable. */
  dearnessAllowanceMonthly?: number;
  /** Override only with a reviewed compliance note (e.g. a settled court order). */
  ceiling?: number;
  /** Enable only after review of jurisdiction and continuous-service evidence. */
  allow240DayEligibility?: boolean;
  /** Days' wages per completed year (published rule); default GRATUITY_DAYS_PER_YEAR. */
  daysPerYear?: number;
  /** Monthly wage ÷ divisor = a day's wage (published rule); default GRATUITY_DIVISOR. */
  divisor?: number;
  /** Minimum continuous service in years (published rule); default GRATUITY_MIN_YEARS. */
  minimumServiceYears?: number;
  /** Where the factors came from, printed in the basis (e.g. "rule:<id> v2"). */
  source?: string;
}

export interface ServicePeriod {
  years: number;
  months: number;
  days: number;
  totalDays: number;
  /** Payable years, including a service fraction exceeding six months. */
  completedYears: number;
  /** Eligibility under the selected, reviewed service rule. */
  eligible: boolean;
}

const DAY = 86_400_000;

/**
 * Calendar-accurate service between two dates (UTC day boundaries). The date
 * of leaving is the last working day and counts as served, matching payroll:
 * joining 2020-01-01 and leaving 2024-12-31 is exactly five years.
 */
export function servicePeriod(
  dateOfJoining: Date,
  lastWorkingDay: Date,
  allow240DayEligibility = false,
  minimumServiceYears = GRATUITY_MIN_YEARS,
): ServicePeriod {
  const dateOfLeaving = new Date(
    Date.UTC(lastWorkingDay.getUTCFullYear(), lastWorkingDay.getUTCMonth(), lastWorkingDay.getUTCDate() + 1),
  );
  const start = Date.UTC(
    dateOfJoining.getUTCFullYear(),
    dateOfJoining.getUTCMonth(),
    dateOfJoining.getUTCDate(),
  );
  const end = Date.UTC(
    dateOfLeaving.getUTCFullYear(),
    dateOfLeaving.getUTCMonth(),
    dateOfLeaving.getUTCDate(),
  );
  const totalDays = Math.max(0, Math.round((end - start) / DAY));
  // Calendar elapsed-service convention; anniversaries are tested explicitly.
  let years = dateOfLeaving.getUTCFullYear() - dateOfJoining.getUTCFullYear();
  let months = dateOfLeaving.getUTCMonth() - dateOfJoining.getUTCMonth();
  let days = dateOfLeaving.getUTCDate() - dateOfJoining.getUTCDate();
  if (days < 0) {
    months -= 1;
    const previousMonth = new Date(
      Date.UTC(dateOfLeaving.getUTCFullYear(), dateOfLeaving.getUTCMonth(), 0),
    );
    days += previousMonth.getUTCDate();
  }
  if (months < 0) {
    years -= 1;
    months += 12;
  }
  if (years < 0)
    return {
      years: 0,
      months: 0,
      days: 0,
      totalDays,
      completedYears: 0,
      eligible: false,
    };

  // Whole years only for the 240-day reading; a fractional minimum is compared on elapsed years.
  const minYears = Math.max(0, minimumServiceYears);
  const elapsed = years + months / 12 + days / 365;
  const eligible =
    (Number.isInteger(minYears) ? years >= minYears : elapsed >= minYears) ||
    (allow240DayEligibility &&
      Number.isInteger(minYears) && minYears >= 1 &&
      years === minYears - 1 &&
      end -
        Date.UTC(
          dateOfJoining.getUTCFullYear() + minYears - 1,
          dateOfJoining.getUTCMonth(),
          dateOfJoining.getUTCDate(),
        ) >=
        GRATUITY_FIFTH_YEAR_DAYS * DAY);
  return {
    years,
    months,
    days,
    totalDays,
    completedYears: years + (months > 6 || (months === 6 && days > 0) ? 1 : 0),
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
  const minYears = input.minimumServiceYears ?? GRATUITY_MIN_YEARS;
  const service = servicePeriod(
    input.dateOfJoining,
    input.dateOfLeaving,
    input.allow240DayEligibility,
    minYears,
  );
  const ceiling = input.ceiling ?? GRATUITY_CEILING;
  const perYear = input.daysPerYear ?? GRATUITY_DAYS_PER_YEAR;
  const divisor = input.divisor ?? GRATUITY_DIVISOR;
  const source = input.source ? ` · factors: ${input.source}` : "";
  const wages =
    Math.max(0, input.basicMonthly) +
    Math.max(0, input.dearnessAllowanceMonthly ?? 0);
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
    return {
      ...base,
      basis: "Leaving date precedes joining date",
      reason: "Check the joining and last working dates",
    };
  }
  if (!service.eligible) {
    return {
      ...base,
      basis: `Service ${service.years}y ${service.months}m ${service.days}d (${service.totalDays} days) — below the ${minYears === 5 ? "five" : minYears}-year continuous-service threshold${source}`,
      reason:
        `Less than ${minYears === 5 ? "five" : minYears} years of continuous service; gratuity is payable only on the statutory exceptions (death/disablement)`,
    };
  }
  if (wages <= 0) {
    return {
      ...base,
      eligible: true,
      basis: "No verified monthly basic on record",
      reason: "Record the verified basic (and DA) before computing gratuity",
    };
  }

  // `perYear` days' wages per completed year, with a `divisor`-day month (defaults 15 and 26).
  const gross = round2((wages * perYear * service.completedYears) / divisor);
  const amount = Math.min(gross, ceiling);
  const basis = [
    `Service ${service.years}y ${service.months}m (${service.completedYears} completed years)`,
    `wages ₹${round2(wages).toFixed(2)}/month = ₹${round2((wages * perYear) / divisor).toFixed(2)} per ${perYear} days (÷ ${divisor})`,
    `${round2((wages * perYear) / divisor).toFixed(2)} × ${service.completedYears} = ₹${gross.toFixed(2)}`,
    `ceiling ₹${ceiling.toFixed(2)}${gross > ceiling ? " applied" : ""}`,
  ].join(" · ") + source;

  return {
    eligible: true,
    amount,
    gross,
    ceiling,
    capped: gross > ceiling,
    completedYears: service.completedYears,
    service,
    basis,
    ...(gross > ceiling
      ? {
          reason: `Gross gratuity exceeds the statutory ceiling; ₹${ceiling.toFixed(2)} is payable`,
        }
      : {}),
  };
}
