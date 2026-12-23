'use client';
import {useCallback,useEffect,useState,type ReactNode} from 'react';
import {Badge,Card,EmptyState,Spinner} from '@/components/ui';
import {Input,Entry} from '@/components/operations';
import {api,post,patch,del} from '@/lib/client';
import {fmtDate,fmtMoney} from '@/lib/utils';

type Policy={minServiceMonths:number;belowMinService:string;atOrAboveMinService:string;conditionFactors:Record<string,number>;maxRecoveryPercentOfBookValue:number;maxRecoveryAmount:number|null;wdvResidualPercent:number};
type Asset={id:string;name:string;category:string;assetTag:string|null;serialNumber:string|null;purchaseDate:string|null;purchaseCost:number|null;depreciationMethod:string;usefulLifeMonths:number|null;salvageValue:number|null;status:string;statusLabel:string;condition:string|null;locationId:string|null;location:string|null;bookValue:number;bookValueWorking:string;
 current:{id:string;assignedAt:string;dueBackOn:string|null;conditionAtIssue:string|null;acknowledgedAt:string|null;employee:{id:string;employeeCode:string;name:string}}|null};
type Register={assets:Asset[];locations:{id:string;name:string}[];canManage:boolean;policy:Policy;policySource:string};
type Mine={assignments:{id:string;asset:{name:string;category:string;assetTag:string|null;serialNumber:string|null};assignedAt:string;dueBackOn:string|null;conditionAtIssue:string|null;acknowledgedAt:string|null;returnedAt:string|null;conditionAtReturn:string|null}[];
 recoveries:{id:string;asset:{name:string;assetTag:string|null}|null;reason:string;status:string;statusLabel:string;proposedAmount:number;approvedAmount:number|null;lines:string[]}[]};
type Recovery={id:string;asset:{name:string;assetTag:string|null}|null;employee:{employeeCode:string;name:string;status:string};reason:string;status:string;statusLabel:string;serviceMonths:number;bookValue:number;conditionFactor:number;proposedAmount:number;approvedAmount:number|null;cap:number|null;condition:string|null;lowered:boolean;lines:string[];note:string|null;exitCaseId:string|null;mine:boolean};
type Recoveries={recoveries:Recovery[];admin:boolean};
type Working={cap:number;eligible:boolean;lines:string[]};

const TONE:Record<string,'slate'|'green'|'red'|'amber'|'blue'>={IN_STOCK:'green',ASSIGNED:'blue',IN_REPAIR:'amber',LOST:'red',DISPOSED:'slate',PENDING:'amber',APPROVED:'blue',RECOVERED:'green',REJECTED:'slate',WAIVED:'slate',CANCELLED:'slate'};
const RULES:Record<string,string>={BOOK_VALUE:'book value x condition factor',LOSS_ONLY:'only damage or loss (no charge for wear)',NONE:'no recovery'};
const num=(v:string|undefined)=>v===undefined||v.trim()===''?undefined:Number(v);
const opt=(v:string|undefined)=>v?.trim()?v.trim():undefined;

/**
 * Asset register (issue, return, lost, repair, dispose), my assets with
 * acknowledgement, and asset recoveries with their working. A recovery is
 * book value after depreciation x condition factor, capped, and approved
 * through the approval engine before the F&F deducts it.
 */
export default function AssetsPage(){
 const [chosen,setTab]=useState<'register'|'mine'|'recoveries'|null>(null);
 const [reg,setReg]=useState<Register|null>(null),[mine,setMine]=useState<Mine|null>(null),[recs,setRecs]=useState<Recoveries|null>(null);
 const [error,setError]=useState(''),[message,setMessage]=useState(''),[busy,setBusy]=useState(false),[version,setVersion]=useState(0);
 const [q,setQ]=useState('');
 useEffect(()=>{
  api<Register>('/api/assets').then(setReg).catch(()=>setReg(null));
  api<Mine>('/api/assets/mine').then(setMine).catch(e=>setError(e.message));
 },[version]);
 const tab=chosen??(reg?.canManage?'register':'mine');
 useEffect(()=>{if(reg?.canManage)api<Recoveries>('/api/assets/recoveries').then(setRecs).catch(e=>setError(e.message))},[reg?.canManage,version]);
 const run=useCallback(async(fn:()=>Promise<unknown>,done='Saved successfully')=>{
  if(busy)return false;setBusy(true);setError('');setMessage('');
  try{const r=await fn();setMessage(typeof r==='string'?r:done);setVersion(v=>v+1);return true}
  catch(e){setError(e instanceof Error?e.message:'Request failed');return false}
  finally{setBusy(false)}
 },[busy]);
 type Tab='register'|'mine'|'recoveries';
 const tabs:[Tab,string][]=[...(reg?.canManage?[['register','Register'] as [Tab,string]]:[]),['mine','My assets'],...(reg?.canManage?[['recoveries','Recoveries'] as [Tab,string]]:[])];
 const shown=(reg?.assets??[]).filter(a=>!q.trim()||`${a.name} ${a.assetTag??''} ${a.serialNumber??''} ${a.category} ${a.current?.employee.employeeCode??''} ${a.current?.employee.name??''}`.toLowerCase().includes(q.trim().toLowerCase()));
 return <div className="space-y-4">
  <h1 className="text-xl font-bold">Assets</h1>
  {error&&<div role="alert" className="sticky top-1 z-20 rounded-lg bg-red-50 p-3 text-sm text-red-800">{error}</div>}
  {!error&&message&&<p role="status" className="text-sm text-emerald-700">{message}</p>}
  <div className="flex flex-wrap gap-2" role="tablist">{tabs.map(([k,l])=><button key={k} role="tab" aria-selected={tab===k} className={tab===k?'btn-primary':'btn-secondary'} onClick={()=>setTab(k)}>{l}</button>)}</div>
  <fieldset disabled={busy} className="min-w-0 space-y-4">
  {tab==='register'&&reg&&<>
   <PolicyCard policy={reg.policy} source={reg.policySource}/>
   <Card title="Register an asset" subtitle="Cost, depreciation and salvage drive the book value used for any recovery. SLM and WDV need the cost and useful life.">
    <details><summary className="cursor-pointer text-sm font-medium">New asset</summary><div className="mt-3">
    <Entry label="Add to register" submit={v=>run(()=>post('/api/assets',{name:v.name,category:v.category,assetTag:opt(v.assetTag),serialNumber:opt(v.serialNumber),purchaseDate:opt(v.purchaseDate),purchaseCost:num(v.purchaseCost),depreciationMethod:v.depreciationMethod||'NONE',usefulLifeMonths:num(v.usefulLifeMonths),salvageValue:num(v.salvageValue),locationId:opt(v.locationId),condition:opt(v.condition)}),'Asset registered')}>
     <Input name="name" label="Name"/><Input name="category" label="Category (laptop, tool, PPE...)"/><Input name="assetTag" label="Asset tag" optional/><Input name="serialNumber" label="Serial number" optional/>
     <Input name="purchaseDate" type="date" label="Purchase date" optional/><Input name="purchaseCost" type="number" label="Purchase cost (₹)" optional/>
     <Input name="depreciationMethod" label="Depreciation" initial="NONE" options={[{value:'NONE',label:'None (cost)'},{value:'SLM',label:'Straight line (SLM)'},{value:'WDV',label:'Written-down value (WDV)'}]}/>
     <Input name="usefulLifeMonths" type="number" label="Useful life (months)" optional/><Input name="salvageValue" type="number" label="Salvage value (₹)" optional/>
     <Input name="locationId" label="Plant" optional options={reg.locations.map(l=>({value:l.id,label:l.name}))}/>
     <Input name="condition" label="Condition" optional initial="NEW" options={['NEW','GOOD','FAIR','DAMAGED']}/>
    </Entry></div></details>
   </Card>
   <Card title={`Asset register (${reg.assets.length})`} action={<input className="input w-56" placeholder="Search name, tag, holder" value={q} onChange={e=>setQ(e.target.value)} aria-label="Search assets"/>}>
    {!shown.length&&<EmptyState title="No assets"/>}
    <ul className="divide-y divide-slate-100">{shown.map(a=><li key={a.id} className="py-3"><AssetRow asset={a} run={run}/></li>)}</ul>
   </Card>
  </>}
  {tab==='register'&&!reg&&<Spinner/>}
  {tab==='mine'&&(mine?<MyAssets mine={mine} run={run}/>:<Spinner/>)}
  {tab==='recoveries'&&(recs?<RecoveryList data={recs} run={run}/>:<Spinner/>)}
  </fieldset>
 </div>
}

type Run=(fn:()=>Promise<unknown>,done?:string)=>Promise<boolean>;

function PolicyCard({policy,source}:{policy:Policy;source:string}){
 const f=policy.conditionFactors;
 return <Card title="Asset recovery policy" subtitle={`From ${source}. Configured in company settings (assetPolicyJson).`}>
  <ul className="space-y-1 text-xs text-slate-600">
   <li>Minimum service <b>{policy.minServiceMonths} month(s)</b>: below it, {RULES[policy.belowMinService]}; at or above it, {RULES[policy.atOrAboveMinService]}.</li>
   <li>Condition factors (share of book value): good {f.GOOD}, fair {f.FAIR}, damaged {f.DAMAGED}, lost {f.LOST}, not returned {f.NOT_RETURNED}.</li>
   <li>Cap: {policy.maxRecoveryPercentOfBookValue}% of book value{policy.maxRecoveryAmount!=null&&<> and {fmtMoney(policy.maxRecoveryAmount)}</>}. Never a full-value automatic deduction: every recovery is approved before the F&F deducts it.</li>
  </ul>
 </Card>
}

function AssetRow({asset:a,run}:{asset:Asset;run:Run}){
 const [working,setWorking]=useState<Working|null>(null),[previewError,setPreviewError]=useState('');
 async function preview(condition:string){
  if(!a.current)return;setPreviewError('');
  try{setWorking((await api<{working:Working}>(`/api/assets/recoveries?preview=${a.current.id}&condition=${condition}`)).working)}catch(e){setWorking(null);setPreviewError(e instanceof Error?e.message:'Could not compute')}
 }
 const act=(body:object,done:string)=>run(()=>post(`/api/assets/${a.id}`,body).then((r:unknown)=>{const x=r as {recovery?:{proposedAmount:number}|null;working?:Working};return x.recovery?`${done}. Recovery of ${fmtMoney(x.recovery.proposedAmount)} sent for approval`:x.working?`${done}. Nothing is recoverable under the asset policy`:done}),done);
 return <div className="space-y-2 text-sm">
  <div className="flex flex-wrap items-start justify-between gap-2">
   <div><p className="font-medium">{a.name}{a.assetTag&&<span className="text-slate-500"> · {a.assetTag}</span>}</p>
    <p className="text-xs text-slate-500">{a.category}{a.serialNumber&&<> · S/N {a.serialNumber}</>}{a.location&&<> · {a.location}</>}{a.purchaseCost!=null&&<> · cost {fmtMoney(a.purchaseCost)}</>} · book value <b title={a.bookValueWorking}>{fmtMoney(a.bookValue)}</b> ({a.depreciationMethod}){a.condition&&<> · {a.condition.toLowerCase()}</>}</p>
    {a.current&&<p className="text-xs">Issued to <b>{a.current.employee.employeeCode} {a.current.employee.name}</b> on {fmtDate(a.current.assignedAt)} ({a.current.conditionAtIssue?.toLowerCase()}){a.current.dueBackOn&&<> · due back {fmtDate(a.current.dueBackOn)}</>} · {a.current.acknowledgedAt?<span className="text-emerald-700">acknowledged</span>:<span className="text-amber-700">not acknowledged yet</span>}</p>}
   </div>
   <Badge tone={TONE[a.status]??'slate'}>{a.statusLabel}</Badge>
  </div>
  {a.status!=='DISPOSED'&&<details><summary className="cursor-pointer text-xs font-medium text-brand-700">Actions</summary><div className="mt-2 space-y-3 rounded-lg bg-slate-50 p-3">
   {a.status==='IN_STOCK'&&<Entry compact label="Issue" submit={v=>act({action:'issue',employeeCode:v.employeeCode,condition:v.condition,dueBackOn:opt(v.dueBackOn),note:opt(v.note)},'Asset issued')}>
    <Input name="employeeCode" label="Employee code"/><Input name="condition" label="Condition at issue" initial={a.condition==='FAIR'?'FAIR':a.condition==='NEW'?'NEW':'GOOD'} options={['NEW','GOOD','FAIR']}/><Input name="dueBackOn" type="date" label="Due back" optional/><Input name="note" label="Note" optional/>
   </Entry>}
   {a.status==='ASSIGNED'&&a.current&&<>
    <Entry compact label="Accept return" submit={v=>act({action:'return',condition:v.condition,note:opt(v.note),proposedAmount:num(v.proposedAmount),recoveryNote:opt(v.recoveryNote),...(v.condition==='FAIR'&&v.raiseRecovery==='yes'?{raiseRecovery:true}:{})},'Return recorded')}>
     <Input name="condition" label="Condition at return" options={['GOOD','FAIR','DAMAGED']}/><Input name="note" label="Note" optional/>
     <Input name="raiseRecovery" label="Fair: raise a recovery for wear?" optional options={[{value:'yes',label:'Yes (if the policy allows)'},{value:'no',label:'No'}]}/>
     <Input name="proposedAmount" type="number" label="Recovery (₹, blank = computed)" optional/><Input name="recoveryNote" label="Why lower than computed" optional/>
    </Entry>
    <Entry compact label="Mark lost / not returned" submit={v=>act({action:'lost',condition:v.condition,reason:v.reason,proposedAmount:num(v.proposedAmount),recoveryNote:opt(v.recoveryNote)},'Asset written off as lost')}>
     <Input name="condition" label="What happened" options={[{value:'LOST',label:'Lost'},{value:'NOT_RETURNED',label:'Not returned'}]}/><Input name="reason" label="Reason"/>
     <Input name="proposedAmount" type="number" label="Recovery (₹, blank = computed)" optional/><Input name="recoveryNote" label="Why lower than computed" optional/>
    </Entry>
    <div className="flex flex-wrap items-center gap-2 text-xs"><span>Check the recovery cap first:</span>{['FAIR','DAMAGED','LOST','NOT_RETURNED'].map(c=><button key={c} type="button" className="btn-secondary" onClick={()=>preview(c)}>{c.toLowerCase().replace('_',' ')}</button>)}</div>
    {previewError&&<p className="text-xs text-red-700">{previewError}</p>}
    {working&&<WorkingLines lines={working.lines} footer={working.eligible?<>At most <b>{fmtMoney(working.cap)}</b> can be proposed; less needs a note.</>:<>Nothing is recoverable under the policy.</>}/>}
   </>}
   {a.status==='IN_STOCK'&&<Entry compact label="Send for repair" submit={v=>act({action:'repair',note:opt(v.note)},'Sent for repair')}><Input name="note" label="Note" optional/></Entry>}
   {(a.status==='IN_REPAIR'||a.status==='LOST')&&<Entry compact label={a.status==='LOST'?'Found: back to stock':'Repaired: back to stock'} submit={v=>act({action:'restock',condition:v.condition},'Back in stock')}><Input name="condition" label="Condition" options={['NEW','GOOD','FAIR','DAMAGED']}/></Entry>}
   {a.status!=='ASSIGNED'&&<Entry compact label="Dispose" submit={v=>act({action:'dispose',reason:v.reason},'Asset disposed')}><Input name="reason" label="Disposal reason"/></Entry>}
   {a.status!=='ASSIGNED'&&<EditAsset asset={a} run={run}/>}
  </div></details>}
 </div>
}

function EditAsset({asset:a,run}:{asset:Asset;run:Run}){
 return <details><summary className="cursor-pointer text-xs font-medium">Edit details or delete</summary><div className="mt-2 space-y-2">
  <Entry label="Save changes" submit={v=>run(()=>patch(`/api/assets/${a.id}`,{name:v.name,category:v.category,assetTag:opt(v.assetTag)??null,serialNumber:opt(v.serialNumber)??null,purchaseDate:opt(v.purchaseDate)??null,purchaseCost:num(v.purchaseCost)??null,depreciationMethod:v.depreciationMethod,usefulLifeMonths:num(v.usefulLifeMonths)??null,salvageValue:num(v.salvageValue)??null}),'Asset updated')}>
   <Input name="name" label="Name" initial={a.name}/><Input name="category" label="Category" initial={a.category}/><Input name="assetTag" label="Asset tag" optional initial={a.assetTag??''}/><Input name="serialNumber" label="Serial number" optional initial={a.serialNumber??''}/>
   <Input name="purchaseDate" type="date" label="Purchase date" optional initial={a.purchaseDate??''}/><Input name="purchaseCost" type="number" label="Purchase cost (₹)" optional initial={a.purchaseCost!=null?String(a.purchaseCost):''}/>
   <Input name="depreciationMethod" label="Depreciation" initial={a.depreciationMethod} options={['NONE','SLM','WDV']}/><Input name="usefulLifeMonths" type="number" label="Useful life (months)" optional initial={a.usefulLifeMonths!=null?String(a.usefulLifeMonths):''}/><Input name="salvageValue" type="number" label="Salvage value (₹)" optional initial={a.salvageValue!=null?String(a.salvageValue):''}/>
  </Entry>
  <button type="button" className="btn-secondary text-red-700" onClick={()=>{if(window.confirm('Delete this asset from the register? Only possible if it was never issued.'))void run(()=>del(`/api/assets/${a.id}`),'Asset deleted')}}>Delete</button>
 </div></details>
}

function WorkingLines({lines,footer}:{lines:string[];footer?:ReactNode}){
 return <div className="rounded border border-slate-200 bg-white p-2 text-xs text-slate-600"><ol className="list-decimal space-y-0.5 pl-4">{lines.map((l,i)=><li key={i}>{l}</li>)}</ol>{footer&&<p className="mt-1">{footer}</p>}</div>
}

function MyAssets({mine,run}:{mine:Mine;run:Run}){
 const open=mine.assignments.filter(a=>!a.returnedAt),past=mine.assignments.filter(a=>a.returnedAt);
 return <>
  <Card title="Assets issued to me" subtitle="Acknowledge each asset you have received. Return assets to HR before your last working day.">
   {!open.length&&<EmptyState title="No assets issued to you"/>}
   <ul className="divide-y divide-slate-100">{open.map(a=><li key={a.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
    <div><p className="font-medium">{a.asset.name}{a.asset.assetTag&&<span className="text-slate-500"> · {a.asset.assetTag}</span>}</p><p className="text-xs text-slate-500">{a.asset.category}{a.asset.serialNumber&&<> · S/N {a.asset.serialNumber}</>} · issued {fmtDate(a.assignedAt)} ({a.conditionAtIssue?.toLowerCase()}){a.dueBackOn&&<> · due back {fmtDate(a.dueBackOn)}</>}</p></div>
    {a.acknowledgedAt?<Badge tone="green">Acknowledged {fmtDate(a.acknowledgedAt)}</Badge>:<button className="btn-primary" onClick={()=>run(()=>post('/api/assets/mine',{action:'acknowledge',assignmentId:a.id}),'Receipt acknowledged')}>Acknowledge receipt</button>}
   </li>)}</ul>
  </Card>
  {past.length>0&&<Card title="Returned"><ul className="space-y-1 text-xs text-slate-600">{past.map(a=><li key={a.id}>{a.asset.name}{a.asset.assetTag&&<> · {a.asset.assetTag}</>} · {fmtDate(a.assignedAt)} to {fmtDate(a.returnedAt)} · {a.conditionAtReturn?.toLowerCase().replace('_',' ')}</li>)}</ul></Card>}
  {mine.recoveries.length>0&&<Card title="Asset recoveries" subtitle="Approved recoveries are deducted in your full and final settlement.">
   <ul className="space-y-3">{mine.recoveries.map(r=><li key={r.id} className="text-sm"><div className="flex flex-wrap justify-between gap-2"><span>{r.asset?.name??'Asset'} · {r.reason} · {fmtMoney(r.approvedAmount??r.proposedAmount)}</span><Badge tone={TONE[r.status]??'slate'}>{r.statusLabel}</Badge></div><WorkingLines lines={r.lines}/></li>)}</ul>
  </Card>}
 </>
}

function RecoveryList({data,run}:{data:Recoveries;run:Run}){
 const [filter,setFilter]=useState('open');
 const rows=data.recoveries.filter(r=>filter==='all'||(filter==='open'?['PENDING','APPROVED'].includes(r.status):r.status===filter));
 return <Card title="Asset recoveries" subtitle="Book value after depreciation x condition factor, capped by policy. Pending ones are decided in Approvals; approved ones are deducted in the F&F." action={<select className="input w-44" value={filter} onChange={e=>setFilter(e.target.value)} aria-label="Filter recoveries"><option value="open">Open</option><option value="all">All</option>{['PENDING','APPROVED','RECOVERED','WAIVED','REJECTED','CANCELLED'].map(s=><option key={s} value={s}>{s.toLowerCase()}</option>)}</select>}>
  {!rows.length&&<EmptyState title="No recoveries"/>}
  <ul className="divide-y divide-slate-100">{rows.map(r=><li key={r.id} className="space-y-2 py-3 text-sm">
   <div className="flex flex-wrap items-start justify-between gap-2">
    <div><p className="font-medium">{r.employee.employeeCode} {r.employee.name} · {r.asset?.name??'Asset'}{r.asset?.assetTag&&<> ({r.asset.assetTag})</>}</p>
     <p className="text-xs text-slate-500">{r.reason} · service {r.serviceMonths} month(s) · book value {fmtMoney(r.bookValue)} x {r.conditionFactor} · proposed <b>{fmtMoney(r.proposedAmount)}</b>{r.cap!=null&&r.lowered&&<> (cap {fmtMoney(r.cap)})</>}{r.approvedAmount!=null&&<> · approved <b>{fmtMoney(r.approvedAmount)}</b></>}{r.exitCaseId&&<> · in a settlement</>}</p>
     {r.note&&<p className="text-xs text-slate-600">Note: {r.note}</p>}
    </div>
    <Badge tone={TONE[r.status]??'slate'}>{r.statusLabel}</Badge>
   </div>
   <WorkingLines lines={r.lines}/>
   {r.status==='PENDING'&&(r.mine||data.admin)&&<Entry compact label="Cancel recovery" submit={v=>run(()=>post(`/api/assets/recoveries/${r.id}`,{action:'cancel',reason:v.reason}),'Recovery cancelled')}><Input name="reason" label="Reason for cancelling"/></Entry>}
   {r.status==='APPROVED'&&!r.exitCaseId&&<Entry compact label="Waive" submit={v=>run(()=>post(`/api/assets/recoveries/${r.id}`,{action:'waive',reason:v.reason}),'Recovery waived')}><Input name="reason" label="Reason for waiving"/></Entry>}
  </li>)}</ul>
 </Card>
}
