'use client';
import {useState} from 'react';
import {Card,EmptyState,Badge} from '@/components/ui';
import {api} from '@/lib/client';
import {useRegister,Input,Entry} from '@/components/operations';
import {fmtDate,fmtMoney,todayISO} from '@/lib/utils';
const amounts={salary:'Unpaid salary (last month)',arrears:'Additional salary arrears',leave:'Leave encashment',overtime:'Unpaid OT',bonus:'Bonus',gratuity:'Verified gratuity payable',noticePay:'Notice pay in lieu (to employee)',other:'Other payables',notice:'Notice recovery',deductions:'Other deductions'};
// Figures the system computes; a different amount needs a reason (gratuity's is the calculation reference).
const COMPUTED=['salary','leave','notice','noticePay','gratuity'] as const;
type ComputedKey=typeof COMPUTED[number];
type Field={amount:number|null;working:string};
type Tax={fy:string;regime:string;gross:number;exempt:{gratuity:number;leave:number;basis:string|null};taxable:number;tds:number|null;source:string;working:string;deducted?:number};
type Lines={amount:number;working:string};
type Bonus={eligible:boolean|null;minimum:number|null;maximum:number|null;working:string;notes:string[]};
type Computed={lastDay:string;wageError?:string;fields:Record<ComputedKey,Field>;inServiceEncashments:{id:string;days:number;amount:number;status:string}[];inServicePayable?:Lines;recoveries?:{canteen:Lines;fines:Lines&{warnings:string[]};benefits:Lines};fineRefunds?:Lines;bonus?:Bonus;tax?:Tax;heldSalaries:{rows:{id:string;month:string;reason:string;status:string;netPay:number|null}[];total:number;working:string};advance:{amount:number;count:number;working:string};assets?:Assets;proposedNet:number};
// Unreturned assets and approved asset recoveries (deducted as assetRecovery; a different figure needs a reason).
type Assets={unreturned:{assignmentId:string;name:string;assetTag:string|null;assignedAt:string;dueBackOn:string|null}[];recoveries:{id:string;name:string;assetTag:string|null;reason:string;amount:number;workingLines:string[]}[];pending:{id:string;name:string;assetTag:string|null;reason:string;proposedAmount:number}[];amount:number;working:string};
type Preview={employee:{code:string;name:string};eligible:boolean;amount:number;gross:number;ceiling:number;capped:boolean;completedYears:number;basis:string;reason?:string;basicMonthly:number;computed:Computed;blocker?:string|null};
type Case={id:string;employee:{employeeCode:string;firstName:string;lastName:string};lastDay:string;status:string;preparedBy:string;net:string;paymentRef?:string;note?:string;breakdown:Record<string,string|number>&{computed?:Partial<Record<ComputedKey,number|null>>;overrideReasons?:Partial<Record<ComputedKey|'assetRecovery'|'tds',string>>;tax?:Tax}};
// Fields of the prepare form that are not plain amounts.
const EXTRA=['tds','exemptGratuity','exemptLeave','exemptBasis','assetRecovery'];
export default function Settlements(){
 const {data,feedback,busy,save}=useRegister<{admin:boolean;sub:string;rows:Case[]}>('/api/settlements');
 const [preview,setPreview]=useState<Preview|null>(null);
 const c=preview?.computed;
 return <div className="space-y-4"><h1 className="text-xl font-bold">Exit & settlement</h1>{feedback}
 {data&&<fieldset disabled={busy} className="min-w-0 space-y-4"><Card title="Final clearance" subtitle="After the exit month payroll is paid, enter only additional amounts. Compute the F&F first: the computed figures fill the form, and changing one needs a reason. Outstanding unscheduled payroll recoveries are deducted automatically.">
 <details><summary className="cursor-pointer text-sm font-medium">Prepare handover and settlement</summary>
 <div className="my-3"><SeparationPrefill/></div>
 <div className="mb-3"><FnfPreview onResult={setPreview}/></div>
 <Entry key={preview?.employee.code??'blank'} label="Submit for independent approval" submit={v=>{
  const reasons=Object.fromEntries([...COMPUTED.filter(k=>k!=='gratuity'),'assetRecovery','tds'].filter(k=>v[`reason_${k}`]?.trim()).map(k=>[k,v[`reason_${k}`].trim()]));
  const rest=Object.fromEntries(Object.entries(v).filter(([k])=>!k.startsWith('reason_')&&!EXTRA.includes(k)));
  const exemptions={gratuity:Number(v.exemptGratuity||0),leave:Number(v.exemptLeave||0),...(v.exemptBasis?.trim()?{basis:v.exemptBasis.trim()}:{})};
  return save({...rest,action:'prepare',...Object.fromEntries(Object.keys(amounts).map(k=>[k,Number(v[k])])),...(v.assetRecovery!==undefined&&v.assetRecovery!==''?{assetRecovery:Number(v.assetRecovery)}:{}),...(v.tds!==undefined&&v.tds!==''?{tds:Number(v.tds)}:{}),exemptions,...(Object.keys(reasons).length?{reasons}:{})});
 }}>
 <Input label="Exited employee code" name="code" initial={preview?.employee.code}/><Input label="Receiving employee code" name="receiver"/><Input label="Pending work and tasks" name="pendingWork"/><Input label="Assets, ID and document return" name="assets"/><Input label="Access revoked / transferred (no passwords)" name="access"/><Input label="Department and HR clearance references" name="clearance"/>
 {Object.entries(amounts).map(([k,v])=>{
  const f=c?.fields[k as ComputedKey];
  return <div key={k}><Input type="number" initial={f?.amount!=null?String(f.amount):'0'} name={k} label={`${v} (₹)`}/>{f&&<p className="mt-1 text-[11px] text-slate-500">{f.amount!=null?<>Computed <b>{fmtMoney(f.amount)}</b>: </>:null}{f.working}</p>}</div>;
 })}
 {c?.assets&&(c.assets.amount>0||c.assets.recoveries.length>0)&&<div><Input type="number" initial={String(c.assets.amount)} name="assetRecovery" label="Approved asset recovery (₹)"/><p className="mt-1 text-[11px] text-slate-500">Approved <b>{fmtMoney(c.assets.amount)}</b>: {c.assets.working}. Never more than approved.</p></div>}
 <Input name="gratuityBasis" label="Eligibility and verified calculation reference (also the reason if gratuity differs)"/>
 <div><Input type="number" initial="0" name="exemptGratuity" label="Exempt part of gratuity u/s 10(10) (₹, optional)"/><p className="mt-1 text-[11px] text-slate-500">Gratuity and leave encashment are taxed in full unless you enter the exempt amount and its basis.</p></div>
 <Input type="number" initial="0" name="exemptLeave" label="Exempt part of leave encashment u/s 10(10AA) (₹, optional)"/>
 <Input name="exemptBasis" optional label="Basis of the exempt amounts (section and how the limit was worked out)"/>
 <div><Input type="number" initial={c?.tax?.tds!=null?String(c.tax.tds):'0'} name="tds" label="Income tax (TDS) to deduct (₹)"/>{c?.tax&&<p className="mt-1 text-[11px] text-slate-500">{c.tax.tds!=null?<>Computed on the computed figures <b>{fmtMoney(c.tax.tds)}</b>: </>:null}{c.tax.working}. On submit the TDS is recomputed from the figures entered and exemptions; a different figure needs a reason.</p>}</div>
 {c&&COMPUTED.filter(k=>k!=='gratuity'&&c.fields[k].amount!=null).map(k=><Input key={`reason_${k}`} name={`reason_${k}`} optional label={`Reason if ${amounts[k].toLowerCase()} differs from computed`}/>)}
 {c?.assets&&(c.assets.amount>0||c.assets.recoveries.length>0)&&<Input name="reason_assetRecovery" optional label="Reason if the asset recovery differs from approved"/>}
 <Input name="reason_tds" optional label="Reason if the TDS differs from the computed TDS"/>
 </Entry></details></Card>
 {!data.rows.length&&<EmptyState title="No settlements"/>}
 {data.rows.map(r=><Card key={r.id} title={`${r.employee.employeeCode} · ${r.employee.firstName} ${r.employee.lastName} · ${Number(r.net)<0?`Recoverable from employee ${fmtMoney(-Number(r.net))}`:fmtMoney(r.net)}`} subtitle={`Last day ${fmtDate(r.lastDay)} · Advance recovery ${fmtMoney(r.breakdown.advance)}`} action={<Badge>{r.status}</Badge>}>
 <CaseFigures b={r.breakdown}/>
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
 * Read-only F&F preview: the statutory gratuity (the route refuses more than
 * this figure, so nobody recomputes the Act by hand) plus every computed
 * figure with its working. Loading it fills the prepare form.
 */
function FnfPreview({onResult}:{onResult:(p:Preview|null)=>void}){
 const [code,setCode]=useState(''),[result,setResult]=useState<Preview|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
 async function check(){
  setBusy(true);setError('');
  try{const r=await api<Preview>('/api/settlements/preview?code='+encodeURIComponent(code.trim()));setResult(r);onResult(r)}
  catch(e){setError(e instanceof Error?e.message:'Could not compute the settlement');setResult(null);onResult(null)}
  finally{setBusy(false)}
 }
 const c=result?.computed;
 return <div className="rounded-lg bg-slate-50 p-3 text-sm">
  <div className="flex flex-wrap items-end gap-2">
   <label className="flex-1">Exited employee code<input className="input mt-1" value={code} onChange={e=>setCode(e.target.value)}/></label>
   <button type="button" className="btn-secondary" disabled={busy||code.trim().length<1} onClick={check}>{busy?'Computing…':'Compute F&F and gratuity'}</button>
  </div>
  {error&&<p role="alert" className="mt-2 text-red-700">{error}</p>}
  {result&&<div className="mt-2 space-y-1" role="status">
   <p><b>{result.eligible?'Eligible':'Not eligible'}</b> · {result.completedYears} completed year(s) · basic ₹{result.basicMonthly.toLocaleString('en-IN')}</p>
   <p>Statutory payable <b>₹{result.amount.toLocaleString('en-IN')}</b>{result.capped&&<> (gross ₹{result.gross.toLocaleString('en-IN')} capped at ₹{result.ceiling.toLocaleString('en-IN')})</>}</p>
   <p className="text-xs text-slate-500">{result.basis}</p>
   {result.reason&&<p className="text-xs text-amber-700">{result.reason}</p>}
   {result.blocker&&<p className="rounded bg-amber-50 px-2 py-1 text-xs font-medium text-amber-800">Not ready to submit: {result.blocker}</p>}
  </div>}
  {c&&<div className="mt-3 space-y-1 border-t border-slate-200 pt-2">
   <p className="font-medium">Computed for last working day {fmtDate(c.lastDay)} · proposed net <b>{c.proposedNet<0?`recoverable ${fmtMoney(-c.proposedNet)}`:fmtMoney(c.proposedNet)}</b></p>
   {c.wageError&&<p className="text-xs text-amber-700">{c.wageError}</p>}
   <ul className="space-y-1 text-xs text-slate-600">{COMPUTED.map(k=><li key={k}><b>{amounts[k]}</b>: {c.fields[k].amount!=null?fmtMoney(c.fields[k].amount!):'not computed'} · {c.fields[k].working}</li>)}
    <li><b>Advance recovery</b>: {fmtMoney(c.advance.amount)} · {c.advance.working}</li>
    <li><b>Held salary</b>: {c.heldSalaries.working}{c.heldSalaries.rows.map(h=><span key={h.id} className="block pl-3">{h.month} · {h.status.toLowerCase().replace('_',' ')}{h.netPay!=null&&<> · {fmtMoney(h.netPay)}</>} · {h.reason}</span>)}</li>
    {c.assets&&<AssetItems a={c.assets}/>}
    {c.inServicePayable&&c.inServicePayable.amount>0&&<li><b>Approved in-service encashment (paid here)</b>: {fmtMoney(c.inServicePayable.amount)} · {c.inServicePayable.working}</li>}
    {c.inServiceEncashments.some(e=>e.status==='PENDING')&&<li className="text-amber-700"><b>In-service encashment</b>: {c.inServiceEncashments.filter(e=>e.status==='PENDING').length} request(s) still pending; decide or cancel them (they are not part of this settlement).</li>}
    {c.recoveries&&<>
     <li><b>Canteen recovery</b>: {fmtMoney(c.recoveries.canteen.amount)} · {c.recoveries.canteen.working}</li>
     <li><b>Fine recovery</b>: {fmtMoney(c.recoveries.fines.amount)} · {c.recoveries.fines.working}</li>
     <li><b>Benefit premium recovery</b>: {fmtMoney(c.recoveries.benefits.amount)} · {c.recoveries.benefits.working}</li>
    </>}
    {c.fineRefunds&&c.fineRefunds.amount>0&&<li><b>Fine refund (paid here)</b>: {fmtMoney(c.fineRefunds.amount)} · {c.fineRefunds.working}</li>}
    {c.tax&&<li><b>Income tax (TDS)</b>: {c.tax.tds!=null?fmtMoney(c.tax.tds):'not computed'} · {c.tax.working}</li>}
    {c.bonus&&<li><b>Statutory bonus (suggestion only, not added)</b>: {c.bonus.minimum!=null?<>{fmtMoney(c.bonus.minimum)} to {fmtMoney(c.bonus.maximum??c.bonus.minimum)} · </>:null}{c.bonus.working}{c.bonus.notes.length>0&&<span className="block pl-3 text-slate-500">{c.bonus.notes.join(' ')}</span>}</li>}
   </ul>
  </div>}
 </div>
}

/** Entered figures next to what was computed, with the reason for each change. */
function CaseFigures({b}:{b:Case['breakdown']}){
 const computed=b.computed;
 if(!computed)return null;
 return <div className="mb-3 overflow-x-auto"><table className="w-full text-xs"><thead><tr className="text-left text-slate-500"><th className="py-1 pr-3">Figure</th><th className="pr-3">Settled</th><th className="pr-3">Computed</th><th>Reason for change</th></tr></thead>
  <tbody>{COMPUTED.map(k=><tr key={k} className="border-t border-slate-100"><td className="py-1 pr-3">{amounts[k]}</td><td className="pr-3">{fmtMoney(Number(b[k]??0))}</td><td className="pr-3">{computed[k]!=null?fmtMoney(computed[k]!):'not computed'}</td><td>{b.overrideReasons?.[k]??(k==='gratuity'&&computed.gratuity!=null&&Number(b.gratuity??0)!==computed.gratuity?String(b.gratuityBasis??''):'')}</td></tr>)}</tbody></table>
  {b.assetRecovery!=null&&<p className="mt-1">Asset recovery {fmtMoney(Number(b.assetRecovery))} (approved {fmtMoney(Number(b.assetRecoveryApproved??0))}){b.overrideReasons?.assetRecovery&&<> · {b.overrideReasons.assetRecovery}</>}{b.assetRecoveryItems&&<span className="block text-slate-500">{String(b.assetRecoveryItems)}</span>}</p>}
  {b.tax&&<p className="mt-1">Income tax (TDS) {fmtMoney(b.tax.deducted??0)} on taxable {fmtMoney(b.tax.taxable)} (FY {b.tax.fy}, {b.tax.regime} regime{b.tax.tds!=null?`, computed ${fmtMoney(b.tax.tds)}`:', not computed'}){b.overrideReasons?.tds&&<> · {b.overrideReasons.tds}</>}{(b.tax.exempt.gratuity>0||b.tax.exempt.leave>0)&&<span className="block text-slate-500">Exempt: gratuity {fmtMoney(b.tax.exempt.gratuity)}, leave {fmtMoney(b.tax.exempt.leave)} · {b.tax.exempt.basis}</span>}</p>}
  {b.heldSalaryToRelease!=null&&<p className="mt-1 text-amber-700">Held salary {fmtMoney(b.heldSalaryToRelease)} ({String(b.heldSalaryMonths??'')}) to be released via approval; not part of this settlement.</p>}
 </div>
}

/** Assets in the computed F&F: unreturned issues block clearance; approved recoveries are deducted; pending ones must be decided first. */
function AssetItems({a}:{a:Assets}){
 return <li><b>Asset recovery</b>: {fmtMoney(a.amount)} · {a.working}
  {a.recoveries.map(r=><span key={r.id} className="block pl-3">{r.assetTag??r.name} · {r.reason} · {fmtMoney(r.amount)}{r.workingLines.length>0&&<span className="block pl-3 text-slate-500">{r.workingLines.join(' · ')}</span>}</span>)}
  {a.pending.map(r=><span key={r.id} className="block pl-3 text-amber-700">{r.assetTag??r.name} · {r.reason} · {fmtMoney(r.proposedAmount)} awaiting approval</span>)}
  {a.unreturned.map(u=><span key={u.assignmentId} className="block pl-3 text-red-700">Not returned: {u.assetTag??u.name} (issued {fmtDate(u.assignedAt)}{u.dueBackOn&&<>, due {fmtDate(u.dueBackOn)}</>}); return it or mark it lost on the Assets page</span>)}
 </li>
}
