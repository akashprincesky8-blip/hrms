'use client';
import {useState} from 'react';
import {Card,EmptyState,Badge} from '@/components/ui';
import {Entry,Input,useRegister} from '@/components/operations';
import {currentMonth} from '@/lib/utils';
import type {Terms} from '@/lib/compensation';
const fields={minimum:'Minimum monthly basic (₹)',pfWageCeiling:'PF ceiling (₹)',pfEmployeeRate:'Employee PF (%)',pfEmployerRate:'Employer PF (%)',esiGrossCeiling:'ESI ceiling (₹)',esiEmployeeRate:'Employee ESI (%)',esiEmployerRate:'Employer ESI (%)',insurance:'Insurance',mediclaim:'Mediclaim',transport:'Transport',food:'Food',gratuityProvision:'Gratuity provision',welfareEmployee:'Employee welfare fund',welfareEmployer:'Employer welfare fund'};
type Row={id:string;employeeId:string;date:string;expires:string;employee:{employeeCode:string;firstName:string;lastName:string};terms:Terms;status:string;proposedBy:string;note:string};
export default function Policies(){
 const {data,busy,save,feedback}=useRegister<{rows:Row[];sub:string;employeeId?:string|null;canReview:boolean;isAdmin?:boolean}>('/api/compensation');
 const [slabs,setSlabs]=useState(2);
 return <div className="space-y-4"><h1 className="text-xl font-bold">Pay policies & benefits</h1>{feedback}
 {data&&!data.canReview&&data.isAdmin&&<p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">You are not a designated compliance reviewer, so you cannot approve schedules. An administrator chooses the reviewers in <a className="font-medium underline" href="/settings/permissions#compliance-reviewers">Settings → Permissions</a>.</p>}
 {data&&<fieldset disabled={busy} className="min-w-0 space-y-4">
 <Card title="Indian compensation schedule" subtitle="For covered employees only. Verify notification dates, eligibility, wage basis, ceilings and rates before submission. No automatic legal verification.">
 <details><summary className="cursor-pointer text-sm font-medium">Propose a monthly policy</summary>
 <Entry label="Request compliance review" submit={v=>save({action:'propose',code:v.code,start:v.start,end:v.end,terms:{state:v.state,category:v.category,source:v.source,eligibility:v.eligibility,...Object.fromEntries(Object.keys(fields).map(k=>[k,Number(v[k])])),ptAnnualSlabs:Array.from({length:slabs},(_,i)=>({from:i?Number(v[`to${i-1}`]):0,to:Number(v[`to${i}`]),monthly:Number(v[`pt${i}`])}))}})}>
 <Input name="code" label="Employee code"/><Input name="start" type="month" label="First salary month" initial={currentMonth()}/><Input name="end" type="month" label="Last salary month"/>
 <Input label="State" name="state"/><Input label="Wage category and zone" name="category"/><Input label="Official notification references" name="source"/><Input label="Coverage and eligibility basis" name="eligibility"/>
 {Object.entries(fields).map(([k,v])=><Input key={k} name={k} label={v} type="number"/>)}
 <div className="col-span-full flex flex-wrap items-center gap-2 text-sm">Monthly PT slabs starting at ₹0<button type="button" className="btn-secondary" disabled={slabs>=30} onClick={()=>setSlabs(slabs+1)}>Add slab</button><button type="button" className="btn-secondary" disabled={slabs===1} onClick={()=>setSlabs(slabs-1)}>Remove last</button></div>
 {Array.from({length:slabs},(_,i)=><div className="grid grid-cols-2 gap-2" key={i}><Input name={`to${i}`} label={`Slab ${i+1} up to ₹`} type="number"/><Input name={`pt${i}`} label="Tax ₹" type="number"/></div>)}
 </Entry></details>
 <p className="mt-3 text-xs text-slate-500">Benefits are monthly amounts in rupees. Only an independently designated administrator may approve. Monthly policies cannot be edited after review. Professional tax and labour welfare fund follow the published PT and LWF rules of the state of the employee plant; the PT slabs here apply only to employees whose plant has no state, and the welfare fund amounts are not deducted without a published LWF rule.</p>
 </Card>
 {!data.rows.length&&<EmptyState title="No policy proposals"/>}
 {data.rows.map(r=><Card key={r.id} title={`${r.employee.employeeCode} · ${r.employee.firstName} ${r.employee.lastName}`} subtitle={`${r.date.slice(0,7)} – ${r.expires.slice(0,7)} · ${r.terms.state} · ${r.terms.category}`} action={<Badge>{r.status}</Badge>}>
 <p className="break-words text-sm">{r.terms.source} · {r.terms.eligibility}</p>
 <details className="my-2 text-sm"><summary>Rates and employer benefits</summary><div className="grid gap-2 py-2 sm:grid-cols-2 lg:grid-cols-3">{Object.entries(fields).map(([k,v])=><span key={k}>{v}: {r.terms[k as keyof typeof fields]}</span>)}</div>{r.terms.ptAnnualSlabs.map(s=><p key={s.to}>PT above {s.from} through {s.to}: ₹{s.monthly}</p>)}</details>
 {r.note&&<p className="text-sm">Review: {r.note}</p>}
 {data.canReview&&r.status==='PENDING'&&(r.proposedBy===data.sub||(!!data.employeeId&&r.employeeId===data.employeeId))&&<p className="text-xs text-slate-500">{r.proposedBy===data.sub?'You proposed this schedule':'This is your own schedule'}: another compliance reviewer decides it.</p>}
 {data.canReview&&r.status==='PENDING'&&r.proposedBy!==data.sub&&!(data.employeeId&&r.employeeId===data.employeeId)&&<Entry compact label="Record decision" submit={v=>save({id:r.id,action:'review',approve:v.result==='Approve',note:v.note})}><Input name="result" label="Decision" options={['Approve','Reject']}/><Input name="note" label="Verification details"/></Entry>}
 </Card>)}
 </fieldset>}</div>
}
