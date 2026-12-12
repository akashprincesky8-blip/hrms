'use client';
import {useRegister,Input,Entry} from '@/components/operations';
import {Card,Field,EmptyState,Badge} from '@/components/ui';
import {fmtDate} from '@/lib/utils';
import {patch} from '@/lib/client';

type Doc={id:string;employee:{employeeCode:string};category:string;uploadedAt:string;expiryDate?:string;status:string;remarks?:string;verifiedAt?:string;verifiedBy?:string};
export default function Documents(){
 const {data,feedback,busy,save}=useRegister<{admin:boolean;configured:boolean;rows:Doc[]}>('/api/documents');
 return <div className="space-y-4"><h1 className="text-xl font-bold">Private documents</h1>{feedback}
 {data&&<fieldset disabled={busy} className="min-w-0 space-y-4"><Card title="Upload for verification" subtitle="PDF, JPEG or PNG · up to 3 MB. Use only masked Aadhaar and never upload passwords.">
 {data.configured?<Entry label="Encrypt and upload" submit={(_,body)=>save(async()=>{const res=await fetch('/api/documents',{method:'POST',body});if(!res.ok)throw Error((await res.json()).error)})}>
 {data.admin&&<Input name="code" label="Employee code (blank for self)" optional/>}
 <Input name="category" label="Document" options={['Masked Aadhaar','PAN','Bank details','Cancelled cheque','Police verification','Interview','Resume','Education','Appointment letter','Joining documents','Photograph','Medical','Expense bill','Outdoor proof','Work order','Other']}/>
 <Input name="expiry" label="Expiry, if applicable" type="date" optional/>
 <Field label="File"><input type="file" className="input" accept="application/pdf,image/jpeg,image/png" required name="file"/></Field></Entry>:<p className="text-sm text-amber-800">Uploads disabled until the operator configures the document encryption key.</p>}
 </Card>
 {!data.rows.length&&<EmptyState title="No uploads yet"/>}
 {data.rows.map(r=><Card key={r.id} title={`${r.employee.employeeCode} · ${r.category}`} subtitle={`Uploaded ${fmtDate(r.uploadedAt)}${r.expiryDate?' · Expires '+fmtDate(r.expiryDate):''}`} action={<Badge>{r.status==='APPROVED'?'Verified':r.status}</Badge>}>
 <a className="text-sm text-brand-700 underline" href={`/api/documents?id=${r.id}`} download>Download securely</a>
 {r.verifiedAt&&<p className="text-sm">Reviewed {fmtDate(r.verifiedAt)} {r.verifiedBy} · {r.remarks}</p>}
 {data.admin&&r.status==='PENDING'&&<Entry compact label="Save verification" submit={v=>save(()=>patch('/api/documents',{...v,id:r.id}))}><Input label="Decision" name="status" options={[{label:'Verify',value:'APPROVED'},{label:'Reject',value:'REJECTED'}]}/><Input name="remarks" label="Verification remarks"/></Entry>}
 </Card>)}</fieldset>}</div>
}
