'use client';
import {useState} from 'react';
import {Card,EmptyState,Badge} from '@/components/ui';
import {api} from '@/lib/client';
import {useRegister,Input,Entry} from '@/components/operations';
import {fmtDate,fmtMoney,todayISO} from '@/lib/utils';
const amounts={arrears:'Additional salary arrears',leave:'Leave encashment',overtime:'Unpaid OT',bonus:'Bonus',gratuity:'Verified gratuity payable',other:'Other payables',notice:'Notice recovery',deductions:'Other deductions'};
type Case={id:string;employee:{employeeCode:string;firstName:string;lastName:string};lastDay:string;status:string;preparedBy:string;net:string;paymentRef?:string;note?:string;breakdown:Record<string,string|number>};
export default function Settlements(){
 const {data,feedback,busy,save}=useRegister<{admin:boolean;sub:string;rows:Case[]}>('/api/settlements');
 return <div className="space-y-4"><h1 className="text-xl font-bold">Exit & settlement</h1>{feedback}
 {data&&<fieldset disabled={busy} className="min-w-0 space-y-4"><Card title="Final clearance" subtitle="After the exit month payroll is paid, enter only additional amounts. Outstanding unscheduled payroll recoveries are deducted automatically.">
 <details><summary className="cursor-pointer text-sm font-medium">Prepare handover and settlement</summary>
 <div className="my-3"><SeparationPrefill/></div>
 <Entry label="Submit for independent approval" submit={v=>save({...v,action:'prepare',...Object.fromEntries(Object.keys(amounts).map(k=>[k,Number(v[k])]))})}>
 <Input label="Exited employee code" name="code"/><Input label="Receiving employee code" name="receiver"/><Input label="Pending work and tasks" name="pendingWork"/><Input label="Assets, ID and document return" name="assets"/><Input label="Access revoked / transferred (no passwords)" name="access"/><Input label="Department and HR clearance references" name="clearance"/>
 {Object.entries(amounts).map(([k,v])=><Input key={k} type="number" initial="0" name={k} label={`${v} (₹)`}/>)}<Input name="gratuityBasis" label="Eligibility and verified calculation reference"/>
 <div className="sm:col-span-2 lg:col-span-3"><GratuityPreview/></div>
 </Entry></details></Card>
 {!data.rows.length&&<EmptyState title="No settlements"/>}
 {data.rows.map(r=><Card key={r.id} title={`${r.employee.employeeCode} · ${r.employee.firstName} ${r.employee.lastName} · ${Number(r.net)<0?`Recoverable from employee ${fmtMoney(-Number(r.net))}`:fmtMoney(r.net)}`} subtitle={`Last day ${fmtDate(r.lastDay)} · Advance recovery ${fmtMoney(r.breakdown.advance)}`} action={<Badge>{r.status}</Badge>}>
 <div className="mb-3 flex flex-wrap gap-3 text-sm">{['handover','settlement'].map(type=><a key={type} className="btn-secondary" href={`/api/settlements?id=${r.id}&type=${type}`} download>Download {type} PDF</a>)}{r.note} {r.paymentRef}</div>
 {data.admin&&r.preparedBy!==data.sub&&r.status==='PENDING'&&<Entry compact label="Review" submit={v=>save({action:'review',id:r.id,note:v.note,approve:v.decision==='Approve'})}><Input name="decision" label="Decision" options={['Approve','Reject']}/><Input name="note" label="Approval or rejection reason"/></Entry>}
 {data.admin&&r.status==='APPROVED'&&Number(r.net)>=0&&<Entry compact label="Record payment and close" submit={v=>save({...v,action:'pay',id:r.id})}><Input name="paidOn" type="date" label="Paid on" initial={todayISO()}/><Input name="reference" label="Completed payment reference"/></Entry>}
 {data.admin&&r.status==='APPROVED'&&Number(r.net)<0&&<Entry compact label="Record repayment received and close" submit={v=>save({...v,action:'recover',id:r.id})}><Input name="paidOn" type="date" label="Received on" initial={todayISO()}/><Input name="reference" label="Repayment receipt reference"/></Entry>}
 </Card>)}</fieldset>}</div>
}

/**
 * Last day, notice and waiver from the employee's relieved separation, so the
 * notice recovery is entered against the real shortfall. Read-only: the
 * settlement still uses the recorded leaving date.
 */
type Prefill={employee:{employeeCode:string;firstName:string;lastName:string;status:string};lastDay:string|null;separation:{typeLabel:string;stage:string;lastDay:string|null;expectedLastDay:string|null;noticeDays:number;noticeWaivedDays:number;noticeShortfallDays:number}|null};
function SeparationPrefill(){
 const [code,setCode]=useState(''),[result,setResult]=useState<Prefill|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 async function load(){
  setBusy(true);setError('');
  try{setResult(await api<Prefill>('/api/settlements?prefill='+encodeURIComponent(code.trim())))}
  catch(e){setError(e instanceof Error?e.message:'Could not load the separation');setResult(null)}
  finally{setBusy(false)}
 }
 const s=result?.separation;
 return <div className="rounded-lg bg-slate-50 p-3 text-sm">
  <div className="flex flex-wrap items-end gap-2">
   <label className="flex-1">Exited employee code<input className="input mt-1" value={code} onChange={e=>setCode(e.target.value)}/></label>
   <button type="button" className="btn-secondary" disabled={busy||!code.trim()} onClick={load}>{busy?'Loading…':'Load last day and notice'}</button>
  </div>
  {error&&<p role="alert" className="mt-2 text-red-700">{error}</p>}
  {result&&<div className="mt-2 space-y-1" role="status">
   <p><b>{result.employee.firstName} {result.employee.lastName}</b> · {result.employee.status} · last working day <b>{fmtDate(result.lastDay)}</b></p>
   {s?<p>{s.typeLabel} ({s.stage.toLowerCase()}) · notice {s.noticeDays} days · waived <b>{s.noticeWaivedDays}</b> · shortfall <b className={s.noticeShortfallDays?'text-red-700':''}>{s.noticeShortfallDays} days</b>{s.expectedLastDay&&<> · expected last day {fmtDate(s.expectedLastDay)}</>}</p>
    :<p className="text-xs text-slate-500">No relieved separation on record (exited directly); enter the notice recovery from the contract.</p>}
   {s&&s.lastDay&&result.lastDay&&s.lastDay!==result.lastDay&&<p className="text-xs text-amber-700">The leaving date was changed after relieving; the settlement uses {fmtDate(result.lastDay)}.</p>}
  </div>}
 </div>
}

/**
 * Read-only statutory gratuity preview. The reviewer still enters the amount,
 * but the route refuses more than this figure, so nobody has to recompute the
 * Act by hand and no one can pay above the ceiling.
 */
function GratuityPreview(){
 const [code,setCode]=useState(''),[result,setResult]=useState<{eligible:boolean;amount:number;gross:number;ceiling:number;capped:boolean;completedYears:number;basis:string;reason?:string;basicMonthly:number}|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 async function check(){
  setBusy(true);setError('');
  try{setResult(await api('/api/settlements/preview?code='+encodeURIComponent(code)))}
  catch(e){setError(e instanceof Error?e.message:'Could not compute gratuity');setResult(null)}
  finally{setBusy(false)}
 }
 return <div className="rounded-lg bg-slate-50 p-3 text-sm">
  <div className="flex flex-wrap items-end gap-2">
   <label className="flex-1">Exited employee code<input className="input mt-1" value={code} onChange={e=>setCode(e.target.value)}/></label>
   <button type="button" className="btn-secondary" disabled={busy||code.trim().length<1} onClick={check}>{busy?'Computing…':'Compute statutory gratuity'}</button>
  </div>
  {error&&<p role="alert" className="mt-2 text-red-700">{error}</p>}
  {result&&<div className="mt-2 space-y-1">
   <p><b>{result.eligible?'Eligible':'Not eligible'}</b> · {result.completedYears} completed year(s) · basic ₹{result.basicMonthly.toLocaleString('en-IN')}</p>
   <p>Statutory payable <b>₹{result.amount.toLocaleString('en-IN')}</b>{result.capped&&<> (gross ₹{result.gross.toLocaleString('en-IN')} capped at ₹{result.ceiling.toLocaleString('en-IN')})</>}</p>
   <p className="text-xs text-slate-500">{result.basis}</p>
   {result.reason&&<p className="text-xs text-amber-700">{result.reason}</p>}
  </div>}
 </div>
}
