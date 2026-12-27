import {z} from 'zod';
import {esiShare,rupees,type PayrollRules} from './rules';
import {ApiError} from './errors';
const rate=z.number().positive().max(100);
const amount=z.number().min(0).max(99999999).multipleOf(0.01);
const label=z.string().trim().min(2).max(200);
export const policyTerms=z.object({
 state:label,category:label,source:label,eligibility:label,
 minimum:amount.positive(),pfEmployeeRate:rate,pfEmployerRate:rate,pfWageCeiling:amount.positive(),esiEmployeeRate:rate,esiEmployerRate:rate,esiGrossCeiling:amount.positive(),
 ptAnnualSlabs:z.array(z.object({from:amount,to:amount.positive(),monthly:amount})).min(1).max(30).refine(rows=>rows.every((r,i)=>r.from===(i?rows[i-1].to:0)&&r.to>r.from),'Provide contiguous PT slabs starting at zero'),
 insurance:amount,mediclaim:amount,food:amount,transport:amount,gratuityProvision:amount,welfareEmployee:amount,welfareEmployer:amount,
});
export type Terms=z.infer<typeof policyTerms>;
/**
 * Payroll rules of an approved compensation schedule. An all-zero PT schedule
 * is allowed (a state without PT). Labour welfare fund is deducted only under
 * a published LWF rule (its amounts and deduction months): the schedule's
 * welfareEmployee is never deducted monthly by itself, so payroll warns
 * instead (`lwfWarning`) when no rule applies.
 */
export function resolveTerms(value:unknown,base:PayrollRules,basic:number){
 const parsed=policyTerms.safeParse(value);
 if(!parsed.success)throw new ApiError(409,'Invalid compensation version');
 const t=parsed.data;
 if(basic<t.minimum)throw new ApiError(409,'Basic salary below the reviewed monthly minimum. Verify the applicable wage basis.');
 const rules:PayrollRules={...base,pfEmployeeRate:t.pfEmployeeRate,pfWageCeiling:t.pfWageCeiling,esiEmployeeRate:t.esiEmployeeRate,esiGrossCeiling:t.esiGrossCeiling,ptAnnualSlabs:t.ptAnnualSlabs};
 const lwfWarning=t.welfareEmployee>0||t.welfareEmployer>0
  ?`LWF not applied: the compensation schedule lists labour welfare fund (employee ${t.welfareEmployee.toFixed(2)}, employer ${t.welfareEmployer.toFixed(2)}) but no published LWF rule applies to the employee's plant state; publish the state's LWF rule (amounts and deduction months) to deduct it`
  :null;
 return {t,rules,lwfWarning};
}
const round=(v:number)=>Math.round(v*100)/100;
/**
 * Statutory employer terms that replace the schedule's own (from published
 * StatutoryRule rows). Each field is optional; omitted ones keep the schedule.
 */
export interface EmployerOverrides {
 pf?:{employerRate:number;wageCeiling:number;ceilingApplies:boolean};
 esi?:{employerRate:number;grossCeiling:number;continuing:boolean};
 /** The schedule's PT slabs are not used: a published PT rule applies, or no PT is deducted (state without a rule, PT-exempt employee). */
 ptFromRule?:boolean;
 /** Employer LWF this month under a published LWF rule (replaces welfareEmployer). */
 welfareEmployer?:number;
 /** One-off earnings outside wages (leave encashment): part of employer cost only. */
 nonWage?:number;
 /** Without a published ESI rule: covered earlier in the contribution period. */
 esiContinuing?:boolean;
 /** false: the employee is not a PF member (Employee.pfApplicable), so no employer PF. */
 pfMember?:boolean;
 /** Employer share of benefit premiums this month (payroll employerBenefits): part of employer cost. */
 benefitsEmployer?:number;
 /** EDLI contribution and PF administrative charges under a published PF rule: part of employer cost. */
 pfExtras?:number;
}
/**
 * Employer cost of one month. `pfBase`/`earnedPfBase` are PF wages (basic +
 * DA); `gross` is the contracted monthly gross (no overtime): ESI coverage is
 * tested on it, and once covered the contribution is on the earned gross
 * including overtime. PF is in whole rupees and ESI rounded up to the rupee,
 * as on the payslip. Without `o` the result is the schedule-only calculation.
 */
export function employerCosts(t:Terms,pfBase:number,gross:number,earnedPfBase:number,earnedGross:number,o:EmployerOverrides={}){
 if(!o.ptFromRule&&earnedGross>t.ptAnnualSlabs[t.ptAnnualSlabs.length-1].to)throw new ApiError(409,'PT schedule does not cover the earned wage');
 const pfRate=o.pf?o.pf.employerRate:t.pfEmployerRate,pfCeiling=o.pf?o.pf.wageCeiling:t.pfWageCeiling;
 const pf=(w:number)=>o.pfMember===false?0:rupees(rupees(o.pf&&!o.pf.ceilingApplies?w:Math.min(pfCeiling,w))*pfRate/100);
 const esiRate=o.esi?o.esi.employerRate:t.esiEmployerRate,esiCeiling=o.esi?o.esi.grossCeiling:t.esiGrossCeiling;
 const covered=(o.esi?o.esi.continuing:o.esiContinuing??false)||gross<=esiCeiling;
 const esi=(w:number)=>covered?esiShare(w*esiRate/100):0;
 const welfare=o.welfareEmployer??t.welfareEmployer;
 const fixed=round(t.insurance+t.mediclaim+t.food+t.transport+welfare+t.gratuityProvision);
 const monthly=round(gross+pf(pfBase)+esi(gross)+fixed);
 const earnedEsi=esi(earnedGross);
 // employerCost is the month's cost to company, the same total the payslip
 // shows (payslip-view.ts ctc): earned wages, one-off earnings, employer PF
 // (with EDLI and admin charges), ESI, provisions and benefit premiums.
 const benefits=round(o.benefitsEmployer??0),pfExtras=round(o.pfExtras??0);
 return {monthly,annual:round(monthly*12),pf:pf(earnedPfBase),esi:earnedEsi,fixed,...(benefits?{benefits}:{}),
  employerCost:round(earnedGross+(o.nonWage??0)+pf(earnedPfBase)+pfExtras+earnedEsi+fixed+benefits)};
}
