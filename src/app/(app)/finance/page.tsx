'use client';
import {useState} from 'react';
import {Card,Badge,EmptyState,Field} from '@/components/ui';
import {useRegister,Entry,Input} from '@/components/operations';
import {currentMonth,fmtMoney,fmtDate,todayISO} from '@/lib/utils';
import {downloadCsv,post} from '@/lib/client';

type Item={id:string;type:string;date:string;category?:string;amount:string;status:string;canReview:boolean;canPay?:boolean;reason:string;note:string|null;receipt?:string|null;voucher?:string;employee?:{employeeCode:string;firstName:string;lastName:string};paidAt?:string;outstanding?:number;dues?:{date:string;amount:string;settlement?:{paidAt:string};run?:{paidAt:string}}[]};
type Register={admin:boolean;review?:boolean;payments:boolean;expenses:Item[];advances:Item[];cash:Item[];balance:number};
/** Upload the receipt (encrypted documents API), then send the claim with its document id. Needs a connection. */
async function sendWithReceipt(body:Record<string,unknown>,file:File){
 const upload=new FormData();upload.set('file',file);upload.set('category','Expense receipt');
 const res=await fetch('/api/documents',{method:'POST',body:upload});
 const data=await res.json().catch(()=>({})) as {id?:string;error?:string};
 if(!res.ok||!data.id)throw new Error(data.error||'The receipt could not be uploaded');
 await post('/api/finance',{...body,documentId:data.id});
}
export default function Finance(){
 const {data,busy,save,feedback}=useRegister<Register>('/api/finance');
 const [tab,setTab]=useState<'expenses'|'advances'|'cash'>('expenses'),[filter,setFilter]=useState('');
 const rows=(data?.[tab]??[]).filter(r=>!filter||r.date.startsWith(filter));
 const action=tab==='expenses'?'expense':tab==='cash'?'cash':'advance';
 return <div className="space-y-4"><h1 className="text-xl font-bold">Expenses & advances</h1>{feedback}
 {data&&<fieldset disabled={busy} className="min-w-0 space-y-4">
 <div className="flex flex-wrap gap-2">{(['expenses','advances','cash'] as const).filter(t=>data.admin||t!=='cash').map(t=><button key={t} onClick={()=>{setTab(t);setFilter('')}} className={tab===t?'btn-primary':'btn-secondary'}>{t==='cash'?'Petty cash':t==='expenses'?'Expense claims':'Salary advances'}</button>)}</div>
 <Card title={action==='cash'?`Separate cash ledger · balance ${fmtMoney(data.balance)}`:action==='expense'?'Submit reimbursement':'Request salary advance'}>
 <p className="mb-3 text-xs text-slate-500">{action==='cash'?'Vouchers are reviewed by HR or an administrator other than the person who entered them.':'Expense claims and salary advances are reviewed by HR or an administrator, not by your reporting manager; an administrator records the payment.'}</p>
 <Entry key={tab} label={action==='cash'?'Submit voucher':'Send for approval'} submit={(v,form)=>{
  const fields:Record<string,unknown>={...v,action,amount:Number(v.amount)};delete fields.receipt;
  const file=form.get('receipt');
  if(action==='expense'&&file instanceof File&&file.size>0){
   if(!navigator.onLine)return save(async()=>{throw new Error('Attaching a receipt needs a connection. Send the claim once you are back online.')});
   return save(()=>sendWithReceipt(fields,file));
  }
  return save(fields,action==='cash'?'Petty cash voucher':action==='advance'?'Advance request':'Expense claim');
 }}>
 {action==='cash'&&<><Input label="Voucher number" name="voucher"/><Input label="Cash movement" name="direction" options={[{value:'IN',label:'Received'},{value:'OUT',label:'Spent'}]}/></>}
 {action!=='advance'&&<><Input label="Date" type="date" name="date" initial={todayISO()}/><Input label="Category" name="category"/></>}
 <Input label="Amount (₹)" type="number" name="amount"/><Input label="Purpose" name="reason"/>
 {action==='expense'&&<Field label="Receipt (optional)" hint="PDF, JPEG or PNG, up to 3 MB"><input type="file" name="receipt" className="input" accept="application/pdf,image/jpeg,image/png"/></Field>}</Entry></Card>
 <div className="flex flex-wrap items-center gap-2"><input type="month" className="input w-44" aria-label="Filter month" value={filter} onChange={e=>setFilter(e.target.value)}/><button className="btn-secondary" onClick={()=>setFilter('')}>All months</button>
 <button className="btn-secondary" disabled={!rows.length} onClick={()=>downloadCsv(`${tab}.csv`,rows.map(r=>({date:r.date?new Date(r.date).toLocaleDateString('en-CA'):'',employee:r.employee?.employeeCode,voucher:r.voucher,category:r.category,reason:r.reason,amount:r.amount,status:r.paidAt?'PAID':r.status,outstanding:r.outstanding})))}>Export CSV</button></div>
 {!rows.length&&<EmptyState title="No entries for this period"/>}
 {rows.map(r=><Card key={r.id} title={`${r.employee?.employeeCode??r.voucher} · ${fmtMoney(r.amount)} · ${fmtDate(r.date)}`} action={<Badge>{r.paidAt?'Paid':r.status}</Badge>}>
 <p className="mb-2 text-sm">{r.category} {r.reason}</p>{r.receipt&&<p className="mb-2 text-sm"><a className="text-brand-700 underline" href={r.receipt} target="_blank" rel="noreferrer">View receipt</a></p>}{r.note&&<p className="text-xs text-slate-500">Review: {r.note}</p>}
 {r.dues?.length?<details className="text-sm"><summary>Outstanding {fmtMoney(r.outstanding??0)} · {r.dues.length} instalments</summary>{r.dues.map(d=><p key={d.date}>{d.date.slice(0,7)} · {fmtMoney(d.amount)} · {d.run?.paidAt||d.settlement?.paidAt?'Recovered':d.run?'In payroll':'Scheduled'}</p>)}</details>:null}
 {r.canReview&&r.status==='PENDING'&&<Entry compact label="Record decision" submit={v=>save({action:'review',id:r.id,type:r.type,note:v.note,approve:v.decision==='Approve'})}><Input label="Decision" name="decision" options={['Approve','Reject']}/><Input label="Reason for decision" name="note"/></Entry>}
 {data.payments&&r.canPay&&r.type!=='cash'&&r.status==='APPROVED'&&!r.paidAt&&<Entry compact label="Record completed payment" submit={v=>save({action:'pay',id:r.id,type:r.type,reference:v.reference,month:v.month,count:v.count?Number(v.count):undefined})}><Input name="reference" label="Payment mode & reference"/>{r.type==='advance'&&<><Input name="month" type="month" label="First deduction" initial={currentMonth()}/><Input name="count" type="number" label="Instalments"/></>}</Entry>}
 </Card>)}
 </fieldset>}</div>
}
