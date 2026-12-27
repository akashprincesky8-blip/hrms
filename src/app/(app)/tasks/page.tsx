'use client';
import {useRegister,Input,Entry} from '@/components/operations';
import {api,FILES} from '@/lib/client';
import {Card,EmptyState,Badge} from '@/components/ui';
import {fmtDate} from '@/lib/utils';
import {useState} from 'react';

type Task={id:string;title:string;due:string;priority:string;assignedTo:string;status:string;reminderAt:string|null;comments:{id:string;body:string;author:string;createdAt:string}[]};
type FileRow={id:string;filename:string;size:number};
export default function Tasks(){
 const {data,busy,feedback,save}=useRegister<{users:{email:string;id:string;name?:string}[];people?:Record<string,string>;admin:boolean;sub:string;tasks:Task[];overdue:number;today?:string}>('/api/tasks');
 const [closed,setClosed]=useState(false);
 const [files,setFiles]=useState<Record<string,FileRow[]>>({});
 async function loadFiles(id:string){try{const r=await api<{rows:FileRow[]}>(`/api/tasks/files?taskId=${id}`);setFiles(f=>({...f,[id]:r.rows}))}catch{setFiles(f=>({...f,[id]:[]}))}}
 // Encode in chunks: spreading a large file into fromCharCode overflows the call stack.
 const b64=(buffer:ArrayBuffer)=>{const bytes=new Uint8Array(buffer);let out='';for(let i=0;i<bytes.length;i+=0x8000)out+=String.fromCharCode(...bytes.subarray(i,i+0x8000));return btoa(out)};
 const users=data?.users.map(u=>({value:u.id,label:u.name??u.email}))??[];
 const who=(id:string,fallback:string)=>data?.people?.[id]??users.find(u=>u.value===id)?.label??fallback;
 const today=data?.today??new Date().toISOString().slice(0,10);
 const rows=data?.tasks.filter(t=>(t.status==='DONE')===closed)??[];
 return <div className="space-y-4"><h1 className="text-xl font-bold">HR & Admin tasks</h1>{feedback}
 {data&&<fieldset disabled={busy} className="min-w-0 space-y-4">
 {data.admin&&<Card title="Assign internal work">{users.length?<Entry label="Assign task" submit={v=>save({...v,action:'create'})}><Input label="Instructions" name="title"/><Input name="assignedTo" label="HR owner" options={users}/><Input label="Due date (today or later)" type="date" name="due"/><Input name="priority" label="Priority" options={['Normal','High','Urgent']}/></Entry>:<EmptyState title="Activate an HR account to assign work"/>}</Card>}
 <div className="flex gap-2">{[false,true].map(flag=><button key={String(flag)} className={closed===flag?'btn-primary':'btn-secondary'} onClick={()=>setClosed(flag)}>{flag?'Completed':'Pending'} · {data.tasks.filter(t=>(t.status==='DONE')===flag).length}</button>)}</div>
 {!rows.length&&<EmptyState title="No tasks in this view"/>}
 {rows.map(t=><Card key={t.id} title={t.title} subtitle={`${t.priority} · due ${fmtDate(t.due)}${t.status!=='DONE'&&t.due.slice(0,10)<today?' · OVERDUE':''} · ${who(t.assignedTo,'HR')}`} action={<Badge>{t.status}</Badge>}>
 {t.comments.map(c=><p key={c.id} className="mb-2 break-words rounded-lg bg-slate-50 p-3 text-sm"><b>{c.author===data.sub?'You':who(c.author,'Admin')}</b> · {fmtDate(c.createdAt)}<br/>{c.body}</p>)}
 {(data.admin||t.assignedTo===data.sub)&&<details className="mt-3 text-sm" open={!!files[t.id]?.length}><summary onClick={()=>{if(!files[t.id])void loadFiles(t.id)}}>Private attachments {files[t.id]?.length??''}</summary>
 {files[t.id]?.map(f=><p key={f.id} className="mt-2 flex items-center justify-between gap-2"><span className="truncate">{f.filename} · {(f.size/1024).toFixed(0)} KB</span><a className="btn-secondary" href={`/api/tasks/files?taskId=${t.id}&id=${f.id}`} download>Open</a></p>)}
{data.admin&&<input type="file" accept="application/pdf,image/jpeg,image/png" className="mt-2" onChange={async e=>{const file=e.currentTarget.files?.[0];if(!file)return;if(file.size>2*1024*1024){alert('Attach up to 2 MB');return}
 try{await FILES(`/api/tasks/files`,{taskId:t.id,file:{name:file.name,type:file.type,data:b64(await file.arrayBuffer())}});await loadFiles(t.id)}catch(err){alert(err instanceof Error?err.message:'Upload failed')}}}/>}{!data.admin&&files[t.id]&&!files[t.id].length&&<p className="mt-2 text-slate-500">No attachments.</p>}</details>}
 {data.admin&&!closed&&<Entry compact label="Set reminder" submit={v=>save({action:'remind',id:t.id,by:v.by?new Date(v.by).toISOString():undefined})}><Input name="by" type="datetime-local" optional label="Reminder (blank clears)"/></Entry>}
 {!closed&&<Entry compact label="Send" submit={v=>save({id:t.id,body:v.body,action:['Approve','Return'].includes(v.operation)?'review':v.operation==='Submit'?'submit':'comment',approve:v.operation==='Approve'})}><Input name="body" label="Message or review note"/><Input name="operation" label="Action" options={['Comment',...(data.admin&&t.status==='SUBMITTED'?['Approve','Return']:!data.admin&&t.status==='OPEN'?['Submit']:[])]}/></Entry>}
 {data.admin&&!closed&&<details className="mt-3 text-sm"><summary>Reassign</summary><Entry compact label="Reassign" submit={v=>save({...v,id:t.id,action:'reassign'})}><Input name="assignedTo" label="HR owner" options={users}/><Input name="body" label="Reason"/></Entry></details>}
 </Card>)}
 </fieldset>}</div>
}
