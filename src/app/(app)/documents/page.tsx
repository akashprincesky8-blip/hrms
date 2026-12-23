'use client';
import {useRegister,Input,Entry} from '@/components/operations';
import {Card,Field,EmptyState,Badge} from '@/components/ui';
import {fmtDate} from '@/lib/utils';
import {patch} from '@/lib/client';
import {DOCUMENT_TYPES,DOCUMENT_TYPE_LABELS,EXPIRY_WARNING_DAYS,type ExpiryStatus} from '@/lib/documents';

type Doc={id:string;employee:{employeeCode:string};category:string;type?:keyof typeof DOCUMENT_TYPE_LABELS;uploadedAt:string;expiryDate?:string;expiryStatus?:ExpiryStatus;status:string;remarks?:string;verifiedAt?:string;verifiedBy?:string};
const typeOptions=DOCUMENT_TYPES.map(value=>({value,label:DOCUMENT_TYPE_LABELS[value]}));
function ExpiryBadge({status}:{status?:ExpiryStatus}){
 if(status==='EXPIRED')return <Badge tone="red">Expired</Badge>;
 if(status==='EXPIRING')return <Badge tone="amber">Expires within {EXPIRY_WARNING_DAYS} days</Badge>;
 return null;
}
export default function Documents(){
 const {data,feedback,busy,save}=useRegister<{admin:boolean;configured:boolean;rows:Doc[];expiring?:number;expired?:number}>('/api/documents');
 return <div className="space-y-4"><h1 className="text-xl font-bold">Private documents</h1>{feedback}
 {data&&<fieldset disabled={busy} className="min-w-0 space-y-4">
 {data.admin&&(!!data.expired||!!data.expiring)&&<p role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">{[data.expired?`${data.expired} expired`:'',data.expiring?`${data.expiring} expiring within ${EXPIRY_WARNING_DAYS} days`:''].filter(Boolean).join(' · ')} — ask the employees for renewed copies.</p>}
 <Card title="Upload for verification" subtitle="PDF, JPEG or PNG · up to 3 MB. Use only masked Aadhaar and never upload passwords.">
 {data.configured?<Entry label="Encrypt and upload" submit={(_,body)=>save(async()=>{const res=await fetch('/api/documents',{method:'POST',body});if(!res.ok)throw Error((await res.json()).error)})}>
 {data.admin&&<Input name="code" label="Employee code (blank for self)" optional/>}
 <Input name="type" label="Document type" options={typeOptions} initial="OTHER"/>
 <Input name="category" label="Document" options={['Masked Aadhaar','PAN','Bank details','Cancelled cheque','Police verification','Interview','Resume','Education','Appointment letter','Joining documents','Photograph','Medical','Expense bill','Outdoor proof','Work order','Other']}/>
 <Input name="expiry" label="Expiry, if applicable" type="date" optional/>
 <Field label="File"><input type="file" className="input" accept="application/pdf,image/jpeg,image/png" required name="file"/></Field></Entry>:<p className="text-sm text-amber-800">Uploads disabled until the operator configures the document encryption key.</p>}
 </Card>
 {!data.rows.length&&<EmptyState title="No uploads yet"/>}
 {data.rows.map(r=><Card key={r.id} title={`${r.employee.employeeCode} · ${r.category}`} subtitle={`${r.type&&r.type!=='OTHER'?DOCUMENT_TYPE_LABELS[r.type]+' · ':''}Uploaded ${fmtDate(r.uploadedAt)}${r.expiryDate?' · Expires '+fmtDate(r.expiryDate):''}`} action={<span className="flex flex-wrap justify-end gap-1"><ExpiryBadge status={r.expiryStatus}/><Badge>{r.status==='APPROVED'?'Verified':r.status}</Badge></span>}>
 <a className="text-sm text-brand-700 underline" href={`/api/documents?id=${r.id}`} download>Download securely</a>
 {r.verifiedAt&&<p className="text-sm">Reviewed {fmtDate(r.verifiedAt)} {r.verifiedBy} · {r.remarks}</p>}
 {data.admin&&r.status==='PENDING'&&<Entry compact label="Save verification" submit={v=>save(()=>patch('/api/documents',{...v,id:r.id}))}><Input label="Decision" name="status" options={[{label:'Verify',value:'APPROVED'},{label:'Reject',value:'REJECTED'}]}/><Input name="remarks" label="Verification remarks"/></Entry>}
 </Card>)}</fieldset>}</div>
}
