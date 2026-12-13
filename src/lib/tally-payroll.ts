import { z } from "zod";
import { ApiError } from "./errors";
import { accountLedgerXml, envelope, ledgerEntry, tallyDate, tallyEducationDate, xmlEscape, type TallyVersion } from "./tally-xml";
import { monthEnd } from "./utils";

const breakdown = z.object({
  lines: z.array(
    z.object({
      type: z.enum(["EARNING", "DEDUCTION"]),
      code: z.string().trim().min(1),
      amount: z.number().nonnegative(),
    }),
  ),
});
interface Slip {
  id: string;
  code: string;
  gross: number;
  net: number;
  components: unknown;
}
interface Journal {
  month: string;
  id: string;
  slips: Slip[];
  company?: string;
  version: TallyVersion;
  /** TallyPrime Educational mode: only the 1st, 2nd and 31st can be posted. */
  educationMode?: boolean;
}

/** Voucher date, moved onto an Educational-mode day within the same month when needed. */
function voucherDate(date: Date, educationMode?: boolean) {
  return tallyDate(educationMode ? tallyEducationDate(date).date : date);
}

/** Generated only from reviewed payslips. Re-exports use the same remote IDs. */
export function payrollJournal(input: Journal) {
  const ledgers = new Map<string, string>();
  const vouchers: string[] = [];
  let total = 0;
  for (const slip of input.slips) {
    const parsed = breakdown.safeParse(slip.components);
    if (!parsed.success) throw new ApiError(409, "Invalid payslip breakdown");
    const credits = new Map<string, number>();
    let gross = 0;
    let reductions = 0;
    for (const line of parsed.data.lines) {
      const amount = Math.round(line.amount * 100);
      if (line.type === "EARNING") gross += amount;
      else if (["LOP", "LATE", "GATE"].includes(line.code)) reductions += amount;
      else if (amount) {
        const name = line.code==="ADVANCE" ? "Employee advances" : `Payroll ${line.code} payable`;
        credits.set(name, (credits.get(name) ?? 0) + amount);
      }
    }
    const net = Math.round(slip.net * 100);
    const expense = gross - reductions;
    if (
      !Number.isSafeInteger(expense) ||
      net < 0 ||
      gross !== Math.round(slip.gross * 100) ||
      expense !== net + [...credits.values()].reduce((a, b) => a + b, 0)
    ) {
      throw new ApiError(409, `Unbalanced payslip for ${slip.code}; reconcile before exporting`);
    }
    if (!expense) continue;
    total += expense;
    const name = `Salary payable - ${slip.code}`;
    if (net) credits.set(name, net);
    ledgers.set("Salary expense", "Indirect Expenses");
    const entries = [ledgerEntry("Salary expense", true, expense / 100)];
    for (const [ledger, amount] of credits) {
      ledgers.set(ledger, ledger==="Employee advances" ? "Loans & Advances (Asset)" : "Current Liabilities");
      entries.push(ledgerEntry(ledger, false, amount / 100));
    }
    const key = xmlEscape(`HRMS-${input.id}-${slip.id}`);
    vouchers.push(`<VOUCHER REMOTEID="${key}" VCHTYPE="Journal" ACTION="Create" OBJVIEW="Accounting Voucher View">
      <DATE>${voucherDate(monthEnd(input.month), input.educationMode)}</DATE><VOUCHERTYPENAME>Journal</VOUCHERTYPENAME>
      <VOUCHERNUMBER>${xmlEscape(`SAL-${input.month}-${slip.code}`)}</VOUCHERNUMBER>
      <REFERENCE>${key}</REFERENCE><NARRATION>Salary ${xmlEscape(input.month)} · ${xmlEscape(slip.code)}</NARRATION>
      ${entries.join("\n")}
    </VOUCHER>`);
  }
  if (!vouchers.length) throw new ApiError(409, "No non-zero salary journals for this month");
  const options = { company: input.company, version: input.version };
  return {
    count: vouchers.length,
    total: total / 100,
    ledgers: [...ledgers.keys()],
    masters: envelope(
      [...ledgers].map(([name, parent]) => accountLedgerXml({ name, parent })),
      options,
    ),
    journals: envelope(vouchers, { ...options, reportName: "Vouchers" }),
  };
}

/** Post only the net salary already recorded as disbursed. Bank master must exist. */
export function payrollPayments(input:Journal & {bank:string;date:Date;reference:string}) {
 const vouchers:string[]=[];
 let paise=0;
 for(const slip of input.slips){
  const amount=Math.round(slip.net*100);
  if(!amount)continue;
  const liability=`Salary payable - ${slip.code}`;
  if(!Number.isSafeInteger(amount)||amount<0||input.bank.toLowerCase()===liability.toLowerCase())throw new ApiError(409,'Verify payment amount and bank ledger');
  const key=xmlEscape(`HRMS-PAY-${input.id}-${slip.id}`);
  vouchers.push(`<VOUCHER REMOTEID="${key}" VCHTYPE="Payment" ACTION="Create" OBJVIEW="Accounting Voucher View">
  <DATE>${voucherDate(input.date, input.educationMode)}</DATE><VOUCHERTYPENAME>Payment</VOUCHERTYPENAME>
  <VOUCHERNUMBER>${xmlEscape(`PAY-${input.month}-${slip.code}`)}</VOUCHERNUMBER>
  <REFERENCE>${xmlEscape(input.reference)}</REFERENCE><NARRATION>Salary payment ${xmlEscape(input.month)} · ${xmlEscape(slip.code)}</NARRATION>
  ${ledgerEntry(liability,true,amount/100)}${ledgerEntry(input.bank,false,amount/100)}
  </VOUCHER>`);
  paise+=amount;
 }
 if(!vouchers.length)throw new ApiError(409,'No positive payments to export');
 return {xml:envelope(vouchers,{company:input.company,version:input.version,reportName:'Vouchers'}),count:vouchers.length,total:paise/100};
}
