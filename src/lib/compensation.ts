import {z} from 'zod';
import type {PayrollRules,SalaryComponent} from './rules';
import {ApiError} from './errors';
const rate=z.number().positive().max(100);
const amount=z.number().min(0).max(99999999).multipleOf(0.01);
const label=z.string().trim().min(2).max(200);
export const policyTerms=z.object({
 state:label,category:label,source:label,eligibility:label,
 minimum:amount.positive(),pfEmployeeRate:rate,pfEmployerRate:rate,pfWageCeiling:amount.positive(),esiEmployeeRate:rate,esiEmployerRate:rate,esiGrossCeiling:amount.positive(),
 ptAnnualSlabs:z.array(z.object({from:amount,to:amount.positive(),monthly:amount})).min(1).max(30).refine(rows=>rows.some(r=>r.monthly>0)&&rows.every((r,i)=>r.from===(i?rows[i-1].to:0)&&r.to>r.from),'Provide contiguous PT slabs starting at zero'),
 insurance:amount,mediclaim:amount,food:amount,transport:amount,gratuityProvision:amount,welfareEmployee:amount,welfareEmployer:amount,
});
export type Terms=z.infer<typeof policyTerms>;
export function resolveTerms(value:unknown,base:PayrollRules,basic:number,components:SalaryComponent[]){
 const parsed=policyTerms.safeParse(value);
 if(!parsed.success)throw new ApiError(409,'Invalid compensation version');
 const t=parsed.data;
 if(basic<t.minimum)throw new ApiError(409,'Basic salary below the reviewed monthly minimum. Verify the applicable wage basis.');
 if(t.welfareEmployee)components.push({code:'LWF',name:'Labour welfare fund',type:'DEDUCTION',calcType:'FIXED',value:t.welfareEmployee});
 const rules:PayrollRules={...base,pfEmployeeRate:t.pfEmployeeRate,pfWageCeiling:t.pfWageCeiling,esiEmployeeRate:t.esiEmployeeRate,esiGrossCeiling:t.esiGrossCeiling,ptAnnualSlabs:t.ptAnnualSlabs};
 return {t,rules};
}
const round=(v:number)=>Math.round(v*100)/100;
/**
 * Employer cost of one month. `pfBase`/`earnedPfBase` are PF wages (basic +
 * DA); `otPay` is excluded from the ESI coverage test but still contributes.
 */
export function employerCosts(t:Terms,pfBase:number,gross:number,earnedPfBase:number,earnedGross:number,otPay=0){
 if(earnedGross>t.ptAnnualSlabs[t.ptAnnualSlabs.length-1].to)throw new ApiError(409,'PT schedule does not cover the earned wage');
 const pf=(w:number)=>round(Math.min(t.pfWageCeiling,w)*t.pfEmployerRate/100);
 const esi=(w:number,ot=0)=>w-ot<=t.esiGrossCeiling?round(w*t.esiEmployerRate/100):0;
 const fixed=round(t.insurance+t.mediclaim+t.food+t.transport+t.welfareEmployer+t.gratuityProvision);
 const monthly=round(gross+pf(pfBase)+esi(gross)+fixed);
 return {monthly,annual:round(monthly*12),pf:pf(earnedPfBase),esi:esi(earnedGross,otPay),fixed,employerCost:round(earnedGross+pf(earnedPfBase)+esi(earnedGross,otPay)+fixed)};
}
