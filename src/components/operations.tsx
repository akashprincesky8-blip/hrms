'use client';
import {useState,useEffect,type ReactNode} from 'react';
import {api,post} from '@/lib/client';
import {Field,Spinner} from '@/components/ui';

export function useRegister<T>(path:string){
 const [data,setData]=useState<T|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[message,setMessage]=useState(''),[version,refresh]=useState(0);
 useEffect(()=>{
 const controller=new AbortController();setData(null);setError('');
 api<T>(path,{signal:controller.signal}).then(result=>{if(!controller.signal.aborted)setData(result)}).catch(e=>{if(!controller.signal.aborted)setError(e.message)});
 return ()=>controller.abort();
 },[path,version]);
 async function save(payload:object|(()=>Promise<unknown>)){
 if(busy)return;setBusy(true);setError('');setMessage('');
 try{if(typeof payload==='function')await payload();else await post(path,payload);setMessage('Saved successfully');refresh(v=>v+1)}catch(e){setError(e instanceof Error?e.message:'Request failed')}finally{setBusy(false)}
 }
 const feedback=<>{error&&<div role="alert" className="sticky top-1 z-20 rounded-lg bg-red-50 p-3 text-sm text-red-800">{error} <button className="underline" onClick={()=>refresh(v=>v+1)}>Reload</button></div>}{!error&&message&&<p role="status" className="text-sm text-emerald-700">{message}</p>}{!data&&!error&&<Spinner/>}</>;
 return {data,busy,save,feedback};
}
export function Input({name,label,type='text',optional=false,initial,options}:{name:string;label:string;type?:string;optional?:boolean;initial?:string;options?:(string|{value:string;label:string})[]}){
 return <Field label={label}>{options?<select className="input" required={!optional} defaultValue={initial??''} name={name}><option value="">Select…</option>{options.map(o=>typeof o==='string'?<option key={o}>{o}</option>:<option key={o.value} value={o.value}>{o.label}</option>)}</select>:<input className="input" defaultValue={initial} required={!optional} name={name} type={type} step={type==='number'?'any':undefined}/>}</Field>
}
export function Entry({children,submit,label,compact=false}:{children:ReactNode;label:string;compact?:boolean;submit:(values:Record<string,string>,form:FormData)=>void}){
 return <form className={compact?'flex flex-wrap items-end gap-2 text-sm':'grid items-end gap-3 sm:grid-cols-2 lg:grid-cols-3'} onSubmit={e=>{e.preventDefault();const form=new FormData(e.currentTarget);submit(Object.fromEntries(Array.from(form.entries()).map(([k,v])=>[k,String(v)])),form)}}>{children}<button className="btn-primary">{label}</button></form>
}
