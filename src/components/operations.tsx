'use client';
import {useState,useEffect,type ReactNode} from 'react';
import {api,post} from '@/lib/client';
import {Field,Spinner} from '@/components/ui';
import {submitOrQueue,QUEUE_EVENT} from '@/lib/offline';

export function useRegister<T>(path:string){
 const [data,setData]=useState<T|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[message,setMessage]=useState(''),[version,refresh]=useState(0);
 // A new path starts empty; a refresh of the same path keeps the current rows on screen.
 useEffect(()=>{setData(null)},[path]);
 useEffect(()=>{
 const controller=new AbortController();setError('');
 api<T>(path,{signal:controller.signal}).then(result=>{if(!controller.signal.aborted)setData(result)}).catch(e=>{if(!controller.signal.aborted)setError(e.message)});
 return ()=>controller.abort();
 },[path,version]);
 // Queued offline submissions that reach the server should show up here.
 useEffect(()=>{const on=()=>{if(navigator.onLine)refresh(v=>v+1)};window.addEventListener(QUEUE_EVENT,on);return ()=>window.removeEventListener(QUEUE_EVENT,on)},[]);
 /** queueLabel: allow this submission to wait in the offline outbox. Only for
  self-service requests that are safe to send later; approvals and payments stay online-only. */
 async function save(payload:object|(()=>Promise<unknown>),queueLabel?:string){
 if(busy)return false;setBusy(true);setError('');setMessage('');
 try{
 if(typeof payload==='function')await payload();
 else if(queueLabel){const r=await submitOrQueue(path,payload,queueLabel);if(r.queued){setMessage('Saved on this device — it will be sent when you are back online. Not submitted yet.');return true}}
 else await post(path,payload);
 setMessage('Saved successfully');refresh(v=>v+1);return true
 }catch(e){setError(e instanceof Error?e.message:'Request failed');return false}finally{setBusy(false)}
 }
 const feedback=<>{error&&<div role="alert" className="sticky top-1 z-20 rounded-lg bg-red-50 p-3 text-sm text-red-800">{error} <button className="underline" onClick={()=>refresh(v=>v+1)}>Reload</button></div>}{!error&&message&&<p role="status" className="text-sm text-emerald-700">{message}</p>}{!data&&!error&&<Spinner/>}</>;
 return {data,busy,save,feedback};
}
export function Input({name,label,type='text',optional=false,initial,options}:{name:string;label:string;type?:string;optional?:boolean;initial?:string;options?:(string|{value:string;label:string})[]}){
 return <Field label={label}>{options?<select className="input" required={!optional} defaultValue={initial??''} name={name}><option value="">Select…</option>{options.map(o=>typeof o==='string'?<option key={o}>{o}</option>:<option key={o.value} value={o.value}>{o.label}</option>)}</select>:<input className="input" defaultValue={initial} required={!optional} name={name} type={type} step={type==='number'?'any':undefined}/>}</Field>
}
/** Clears its fields once submit resolves to true (saved or queued), so a sent entry can't be sent twice by accident. */
export function Entry({children,submit,label,compact=false}:{children:ReactNode;label:string;compact?:boolean;submit:(values:Record<string,string>,form:FormData)=>unknown}){
 return <form className={compact?'flex flex-wrap items-end gap-2 text-sm':'grid items-end gap-3 sm:grid-cols-2 lg:grid-cols-3'} onSubmit={e=>{e.preventDefault();const el=e.currentTarget,form=new FormData(el);void Promise.resolve(submit(Object.fromEntries(Array.from(form.entries()).map(([k,v])=>[k,String(v)])),form)).then(ok=>{if(ok===true)el.reset()})}}>{children}<button className="btn-primary">{label}</button></form>
}
