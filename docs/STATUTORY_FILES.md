# Statutory return files

Nypun HRMS prepares the monthly PF, ESI, professional-tax (PT) and labour
welfare fund (LWF) returns from **approved** payroll. HR downloads each file and
uploads it on the government portal themselves. The product never logs in to,
calls or scrapes EPFO, ESIC or any state portal.

- Page: **Control → PF, ESI & PT returns** (`/compliance/filings`)
- API: `GET/POST /api/compliance/filings`, `GET/PATCH /api/compliance/filings/:id`
- Builders: `src/lib/statutory-files.ts` (pure functions, unit-tested in
  `tests/statutory-files.test.ts`)
- Permission: `compliance.filings.manage` (Admin and HR by default). UAN, ESIC IP
  numbers and wages are visible only to holders of this permission.

Portal layouts change without notice. **Always compare the file with the
template the portal offers on the day you upload.** Where this document says
"assumption", the detail was not confirmed against a current official
specification.

## Workflow

1. Calculate payroll and have an administrator approve it (run status `LOCKED`).
   A run that is only calculated (`COMPLETED`) is refused with a message.
2. Generate the return: choose the type, the payroll month, (PT, LWF) the
   state and, optionally, the establishment (see "Returns per establishment").
   Problems are listed per employee:
   - **Must fix** (blocking): nothing is stored. Example: PF was deducted but
     the employee has no 12-digit UAN.
   - **Check** (warnings): the file is stored; read them before upload. They
     are kept with the return (`totalsJson.warnings`).
3. Download the file (every download is audited) and upload it on the portal.
4. Mark it **uploaded** (`FILED`), then **record the challan** (reference, date,
   amount paid) → `PAID`. A challan can also be recorded straight from
   `GENERATED`.
5. Regenerating a return replaces the current one: the old row becomes
   `SUPERSEDED` in the same transaction (the database allows only one
   non-superseded return per company, type, period and scope). A return that is
   already `FILED` or `PAID` is replaced only when you tick "replace filed
   return" and give a reason; that reason is stored on the new return and in the
   audit log. File the revised return on the portal as a correction.

Each stored return keeps the exact file, its SHA-256 (sent as `X-Content-SHA256`
on download), row count and totals. Audit events: `STATUTORY_FILING_GENERATED`,
`_DOWNLOADED`, `_FILED`, `_PAID`. Audit entries hold counts, totals and hashes
only, never the file contents.

### Plant-restricted HR

Users limited to some plants (`UserPlantAccess`) cannot generate or see the
company-wide PF and ESI returns. They can work with a state's PT/LWF return
only when every plant of the company in that state is one of theirs, and with
an establishment's return only when every plant carrying that code is theirs.

## Returns per establishment

A company with several plants may be registered under several PF
establishment codes, ESI employer codes, or PT/LWF registrations (for
example one Maharashtra PTRC per site). These are set per plant on
**Settings → Plants** (`Location.pfEstablishmentCode`, `esiEmployerCode`,
`ptRegistrationNo`, `lwfRegistrationNo`). The portals take one return per
establishment, so a return can be generated for one code:

- `POST /api/compliance/filings { kind, month, state?, establishment }`. The
  return then holds only employees whose plant carries that code (for PT and
  LWF: in the chosen state). The plant is the one **on the payslip**
  (`Payslip.locationId`, stamped when payroll calculates the run), so an
  employee who moved plant after the month stays in the old plant's return.
  Payslips calculated before Stage 6 have no plant; for those the employee's
  current plant is used, and an employee who moved since is filed under the
  new plant's code (move them back or file by hand if that is wrong). The
  same plant decides the state for PT and LWF when payroll did not record
  one. Without `establishment` the return is whole-company (PF, ESI) or
  whole-state (PT, LWF) exactly as before.
- `GET /api/compliance/filings` lists, per kind, the establishments (code,
  plants, current employees) and the plants **without a code** (plus, for PF
  and ESI, employees with no plant). The page offers them in the
  "Establishment" picker.
- File names carry the code: `ECR_<code>_YYYY-MM.txt`, `ESI_<code>_YYYY-MM.csv`,
  `PT_<STATE>_<reg>_YYYY-MM.csv`, `LWF_<STATE>_<reg>_YYYY-MM.csv` (`/` in a code
  becomes `-`). The PT file's first line names the registration. Totals keep
  `establishment: { code, label, plants }`.
- An unknown code (no plant has it, or none in the chosen state) is refused
  with 422, as is a code whose plants have no employee on that payroll.

Plants without a code form an **unassigned** group. It cannot be filed on its
own: each establishment return carries a warning naming the liable employees
(PF deducted, ESI covered, PT or LWF deducted) at uncoded plants, who are in no
establishment's return. Set the code on the plant and generate its return, or
use the whole-company return.

When the liable employees' plants carry two or more codes, a whole-company or
whole-state return gets a warning that the portal expects one return per
establishment. A company whose plants all share one code (or have none) sees
no change at all: no warning, and the whole-company file is the same as
before.

**One current return per employee.** A whole-company (or whole-state) return
and an establishment return of the same kind and period cover the same
people, so they cannot both be current: generating one supersedes the other
(several establishment returns at once when a whole-company return is
generated), with the usual rule that a `FILED` or `PAID` return is replaced
only with "replace filed return" and a reason. Returns for different codes are
independent.

**Storage.** `StatutoryFiling` has no establishment column. The scope is kept
in `StatutoryFiling.state`, which the "one current filing" index
(`companyId, kind, period, COALESCE(state, '')` where not superseded) already
covers: the state code, or null, for a whole-company/state return, and
`<state>#<code>` for an establishment (`#MHBAN0012345` for PF and ESI,
`MH#27123456789P` for PT). Codes never contain `#`. The API returns the parts as
`stateCode` and `establishment`. `locationId` is set when exactly one plant
carries the code.

**Control tower.** The "Returns not filed" tile expects one whole-company PF
and ESI return and one PT return per state, as before. When a kind is filed
per establishment for the month (any establishment return of that kind and
period, and no whole-company/state one), every establishment on that month's
calculated or approved payroll becomes its own item (`PF ECR: <code>`,
`PT return (MH): <reg>`), found from the plant on each payslip as above (PF:
members with a PF deduction; ESI: covered employees; PT: everyone in the
state). An establishment without a return counts as not generated and worsens
the tile; employees at plants with no code are named in a note. Plant-
restricted viewers still see only state PT returns whose plants are all
theirs.

## Where the rates come from

Rates are never hard-coded. For each return the published statutory rule in
force on the **last day of the payroll month** is used (`ruleFor` in
`src/lib/statutory-rules.ts`; PT and LWF by the state). Without a published
rule the company payroll rules are used (the run's settings snapshot, else the
current company settings). Every return records the source in
`totals.rateSource` and shows it on the page.

Payroll (Stage 3) stores the wages it used in `Payslip.componentsJson.statutory`
(`pfWages`, `epsWages`, `edliWages`, `esiCovered`, `esiWages`, `ptGross`,
`lwfWages`, `state`, ...). The builders read those when present. For older
payslips they derive the same values: PF wages = basic + DA (`pfWages`) ×
(working days − LOP) / working days; earned gross = gross earnings − LOP − leave
encashment.

Fallback assumptions when no PF rule is published (shown on the return):
employer PF rate = the employee rate in payroll rules; EPS = 8.33% of EPS wages;
EDLI and admin charges are not estimated.

## Days

Payroll stores LOP on its working-day denominator (for example 26) for the whole
month, including days before joining or after leaving. Calendar days paid =
round(days in month × (working days − LOP) / working days), capped at the days
employed in the month. **NCP days** (PF) = days employed − days paid. ESI "days
for which wages paid" = days paid. Both are whole days (assumption: the portals
expect whole numbers).

## PF — ECR 2.0 text file (`ECR_YYYY-MM.txt`)

Upload: EPFO Unified Portal (employer) → Payments → ECR upload.

One line per member, no header line, CRLF line endings (assumption: the portal
accepts either line ending), 11 fields separated by `#~#`:

| # | Field | Source |
|---|-------|--------|
| 1 | UAN | Employee UAN (12 digits) |
| 2 | Member name | Employee first + last name (`#~#` and line breaks removed) |
| 3 | Gross wages | Earned gross |
| 4 | EPF wages | PF wages contributions were computed on (capped at the ceiling when the rule restricts contributions to it) |
| 5 | EPS wages | min(PF wages, wage ceiling); 0 for a member who reached 58 before the month |
| 6 | EDLI wages | min(PF wages, wage ceiling) |
| 7 | EPF contribution (EE share) | PF actually deducted on the payslip |
| 8 | EPS contribution | EPS wages × EPS rate |
| 9 | EPF−EPS difference (ER share) | EPF wages × employer rate − EPS |
| 10 | NCP days | See "Days" |
| 11 | Refund of advances | 0 (not tracked) |

Rounding: whole rupees, half up, per member; EPS and the difference are worked
out from the rounded wages. Members are employees with a PF deduction line;
employees above the ceiling who are not PF members are therefore not listed.

Blocking: PF deducted but UAN missing, not 12 digits, or shared with another
employee. Warnings: deducted PF differs from rate × EPF wages (the file shows
what was deducted); payroll's stored employer PF differs from the file; no date
of birth (age-58 check skipped); member turns 58 during the month (EPS should
cover only the days before the birthday — check that line by hand).

Not handled: arrears (the ECR arrear fields are not part of this layout),
international workers, exits (mark them on the portal). For several PF
establishment codes, generate one ECR per code (see "Returns per
establishment").

Totals: members, wages, EE share, EPS, difference, employer total, NCP days, and
— only with a published PF rule — EDLI and admin charges as estimates. The
portal computes the challan.

## ESI — monthly contribution (`ESI_YYYY-MM.csv`)

Upload: ESIC employer portal → Monthly contributions. The portal takes its own
Excel template; copy these rows into that template (this CSV has the same
columns and order). UTF-8 with BOM so Excel shows names correctly.

| Column | Value |
|--------|-------|
| IP Number | Employee ESIC IP number (10 digits) |
| IP Name | Employee name |
| No of Days for which wages paid | Days paid (whole days) |
| Total Monthly Wages | Earned gross incl. overtime, excl. leave encashment (rupees and paise) |
| Reason Code for Zero working days | See below |
| Last Working Day | DD/MM/YYYY for exit codes |

Rows: employees with an ESI deduction, or ESI-covered (payroll's `esiCovered`
flag, which follows the contribution period; for older payslips: monthly gross
without overtime within the ceiling). Assumption: the exact heading text on the
current template may differ slightly; the order is what matters when pasting.

Reason codes (from the ESIC template's code list; only 0, 2, 3 and 5 are filled
automatically):

| Code | Meaning | Used when |
|------|---------|-----------|
| 0 | Without reason / any other | Rows with paid days and no exit |
| 1 | On leave | HR fills in |
| 2 | Left service | Employment ended on or before the month end (resignation, termination, absconding, end of contract, mutual, or unknown type) |
| 3 | Retired | Separation type RETIREMENT |
| 4 | Out of coverage | Not used (such employees are not listed) |
| 5 | Expired | Separation type DEATH |
| 6–13 | Non-implemented area, compliance by immediate employer, suspension of work, strike/lockout, retrenchment, no work, does not belong to this employer, duplicate IP | HR fills in |

For codes 2, 3 and 5 the last working day is the employee's date of leaving.
Zero-day rows with no known reason get a **blank** reason code and a warning:
fill it in before upload. A mid-month leaver gets code 2 and the last working day
on a row that also has wages, with a warning (assumption: the portal accepts an
exit code on a row with wages; if it does not, clear them and record the exit on
the portal).

Blocking: ESI-covered employee without an IP number, IP number not 10 digits, or
shared IP number. Totals: wages, employee contribution deducted, employer
contribution as stored by payroll (when known), and an employer estimate (each
share rounded up to the next rupee) when a published ESI rule gives the
employer rate. The portal computes the challan.

## Professional tax — state return (`PT_<STATE>_YYYY-MM.csv`)

Upload: the state's PT portal or return form. State forms differ; this file is
the data to transcribe, not the state's own form.

Employees: those whose payslip state (payroll's `statutory.state`, else the
employee's current plant state) is the chosen state. Employees with no plant
state are not in any state return (warning with their count).

Slabs: the published PT rule for the state (gender-specific slabs win, month
overrides such as February applied — the same logic as payroll's
`professionalTax`), else the company payroll PT slabs (gross strictly above
`from`). Gross = payroll's `ptGross`, else earned gross.

The CSV has two sections: a slab summary (slab, applies to, gross above, up to,
tax per employee, employees, tax deducted, tax as per slab), then one row per
employee (code, name, gender, gross, slab, tax as per slab, tax deducted).
Warnings: tax deducted differs from the slab; gross not covered by any slab.
Amounts in rupees and paise as deducted.

## Labour welfare fund (`LWF_<STATE>_YYYY-MM.csv`)

Generated only when a published LWF rule exists for the state; otherwise the
request is refused with "No published LWF rule … LWF return skipped". A month
that is not one of the rule's deduction months is refused ("no return is due").

Liable employees: wages this month > 0 and within the rule's wage ceiling (if
any). Columns: code, name, gross wages, employee contribution as per rule,
employee contribution deducted, employer contribution. Warnings when the
deduction differs from the rule.

## Not generated here

- TDS 24Q: prepared from the TDS register (`FilingKind.TDS_24Q` exists for that
  module); this endpoint refuses it.
- Challan amounts and interest/damages: computed by the portals.
