'use client';
import {useState} from 'react';
import {Card,EmptyState,Badge,statusTone} from '@/components/ui';
import {patch} from '@/lib/client';
import {useRegister,Input,Entry} from '@/components/operations';
import {fmtDate,fmtMoney} from '@/lib/utils';

type Balance={leaveType:{id:string;code:string;name:string};year:number;entitled:number;carriedForward:number;used:number;pending:number;available:number;projected:boolean};
type Subject={id:string;employeeCode:string;firstName:string;lastName:string;status:string;balances:Balance[];rate:{ratePerDay:number;formula:string}|null;wageError:string|null;policy:{basis:string;divisor:number|string;maxDaysPerYear?:number;minBalanceAfter?:number}};
type Row={id:string;employeeId:string;context:string;days:string;ratePerDay:string;amount:string;status:string;requestedById:string;createdAt:string;exitCaseId:string|null;payslipId:string|null;basisJson:{payMonth?:string;formula?:string;reason?:string};employee:{employeeCode:string;firstName:string;lastName:string};leaveType:{code:string;name:string}};
type Data={rows:Row[];canRequest:boolean;canManage:boolean;viewerEmployeeId:string|null;viewerSub:string;admin:boolean;subject:Subject|null;month:string};

const BASIS:Record<string,string>={BASIC:'basic',BASIC_DA:'basic + DA',GROSS:'gross'};
const divisorLabel=(d:number|string)=>d==='WORKING_DAYS'?'payroll working days':d==='CALENDAR_DAYS'?'calendar days of the month':`${d} days`;

/**
 * Leave encashment: employees request their own; HR loads an employee by code
 * and prepares one for them. Every request goes through approval; payroll pays
 * approved requests in the chosen month.
 */
export default function LeaveEncashment(){
 const [code,setCode]=useState(''),[loaded,setLoaded]=useState('');
 const {data,feedback,busy,save}=useRegister<Data>(loaded?`/api/leave/encashments?employee=${encodeURIComponent(loaded)}`:'/api/leave/encashments');
 const s=data?.subject;
 const forOther=!!loaded&&!!s&&s.id!==data?.viewerEmployeeId;
 return <div className="space-y-4"><h1 className="text-xl font-bold">Leave encashment</h1>{feedback}
 {data&&<fieldset disabled={busy} className="min-w-0 space-y-4">
  {data.canManage&&<Card title="Prepare for an employee" subtitle="Load an employee in your plants to see their encashable balance and prepare a request for approval.">
   <div className="flex flex-wrap items-end gap-2 text-sm">
    <label className="flex-1">Employee code<input className="input mt-1" value={code} onChange={e=>setCode(e.target.value)}/></label>
    <button type="button" className="btn-secondary" disabled={!code.trim()} onClick={()=>setLoaded(code.trim().toUpperCase())}>Load employee</button>
    {loaded&&<button type="button" className="btn-secondary" onClick={()=>{setLoaded('');setCode('')}}>{data.canRequest?'Back to my balance':'Clear'}</button>}
   </div>
  </Card>}
  {s&&<Card title={forOther?`${s.employeeCode} · ${s.firstName} ${s.lastName}`:'My encashable leave'} subtitle={`Rate on ${BASIS[s.policy.basis]??s.policy.basis} ÷ ${divisorLabel(s.policy.divisor)}${s.policy.maxDaysPerYear!=null?` · up to ${s.policy.maxDaysPerYear} day(s) a year`:''}${s.policy.minBalanceAfter!=null?` · keep at least ${s.policy.minBalanceAfter} day(s)`:''}`}>
   {s.status==='EXITED'&&<p className="mb-3 rounded-lg bg-amber-50 p-3 text-sm text-amber-800">This employee has exited: their balance is encashed in the full and final settlement.</p>}
   {!s.balances.length?<EmptyState title="No encashable leave type" hint="HR marks leave types as encashable in Settings → Leave types."/>:<>
    <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr className="text-left text-xs text-slate-500"><th className="py-1 pr-3">Leave type</th><th className="pr-3">Year</th><th className="pr-3">Entitled + carried</th><th className="pr-3">Used</th><th className="pr-3">Pending</th><th className="pr-3">Encashable</th><th>Value</th></tr></thead>
    <tbody>{s.balances.map(b=><tr key={b.leaveType.id} className="border-t border-slate-100"><td className="py-1.5 pr-3">{b.leaveType.name} ({b.leaveType.code})</td><td className="pr-3">{b.year}</td><td className="pr-3">{b.entitled+b.carriedForward}</td><td className="pr-3">{b.used}</td><td className="pr-3">{b.pending}</td><td className="pr-3 font-semibold">{b.available}</td><td>{s.rate?fmtMoney(Math.round(s.rate.ratePerDay*b.available*100)/100):'—'}</td></tr>)}</tbody></table></div>
    {s.rate?<p className="mt-2 text-xs text-slate-500">Day rate {fmtMoney(s.rate.ratePerDay)}: {s.rate.formula.replace(/ x 1 day\(s\) = INR [\d.]+$/,'')}</p>:<p className="mt-2 text-xs text-amber-700">{s.wageError}</p>}
    {s.status!=='EXITED'&&(forOther||data.canRequest)&&<div className="mt-4"><Entry label={forOther?'Submit for approval':'Request encashment'} submit={v=>save({...(forOther?{employeeCode:s.employeeCode}:{}),leaveTypeId:v.leaveTypeId,days:Number(v.days),payMonth:v.payMonth||undefined,reason:v.reason||undefined})}>
     <Input name="leaveTypeId" label="Leave type" options={s.balances.map(b=>({value:b.leaveType.id,label:`${b.leaveType.code} · ${b.available} day(s)`}))}/>
     <Input name="days" type="number" label="Days (in half days)"/>
     <Input name="payMonth" type="month" label="Pay with payroll of" initial={data.month}/>
     <Input name="reason" label="Note (optional)" optional/>
    </Entry></div>}
   </>}
  </Card>}
  <Card title="Requests" subtitle="Approved in-service requests are paid with payroll and show as applied; full and final rows are paid in the settlement.">
   {!data.rows.length?<EmptyState title="No encashment requests"/>:<div className="space-y-3">{data.rows.map(r=><div key={r.id} className="rounded-lg border border-slate-200 p-3 text-sm">
    <div className="flex flex-wrap items-center justify-between gap-2">
     <p><b>{r.employee.employeeCode} · {r.employee.firstName} {r.employee.lastName}</b> · {r.leaveType.name} · {Number(r.days)} day(s) × {fmtMoney(r.ratePerDay)} = <b>{fmtMoney(r.amount)}</b></p>
     <div className="flex gap-2"><Badge tone="slate">{r.context==='FNF'?'Full & final':'In service'}</Badge><Badge tone={r.status==='APPLIED'?'blue':statusTone(r.status)}>{r.status}</Badge></div>
    </div>
    <p className="mt-1 text-xs text-slate-500">Requested {fmtDate(r.createdAt)}{r.basisJson.payMonth&&r.context!=='FNF'&&<> · pay month {r.basisJson.payMonth}</>}{r.basisJson.reason&&<> · {r.basisJson.reason}</>}</p>
    {r.basisJson.formula&&<p className="text-xs text-slate-500">{r.basisJson.formula}</p>}
    {r.status==='PENDING'&&r.context==='IN_SERVICE'&&(r.requestedById===data.viewerSub||data.admin)&&<div className="mt-2"><Entry compact label="Cancel request" submit={v=>save(()=>patch('/api/leave/encashments',{id:r.id,action:'cancel',reason:v.reason}))}><Input name="reason" label="Reason for cancelling"/></Entry></div>}
   </div>)}</div>}
  </Card>
 </fieldset>}</div>
}
