'use client';
import {useEffect,useState} from 'react';
import {Clock3,LogOut,ScanFace,Smartphone} from 'lucide-react';
import FieldWork from '@/components/field';
import AttendanceRegister from '@/components/attendance-register';
import KioskScreen from './kiosk';
import {post} from '@/lib/client';

/**
 * `/clock` has two modes:
 *  - **Kiosk** (default): the shared office phone/tablet at the door. Employees
 *    check in and out by face on this one screen; no login needed.
 *  - **My punch**: the signed-in employee's own phone, with the full register,
 *    sites and gate passes.
 */
export default function Clock({name,role,initialMode='kiosk'}:{name?:string;role?:string;initialMode?:'kiosk'|'self'}){
 const [mode,setMode]=useState<'kiosk'|'self'>(initialMode);
 const [sites,setSites]=useState(false),[error,setError]=useState('');
 useEffect(()=>{if('serviceWorker' in navigator)navigator.serviceWorker.register('/clock/sw.js',{scope:'/clock'}).catch(()=>setError('Offline fallback unavailable.'))},[]);
 if(mode==='kiosk')return <div className="min-h-dvh bg-slate-50">
   {name&&<div className="mx-auto max-w-md px-4 pt-3 text-right"><button className="text-xs text-slate-400 underline" onClick={()=>setMode('self')}><Smartphone size={12} className="mr-1 inline"/>My own punch</button></div>}
   <KioskScreen/>
 </div>;
 return <main className="min-h-dvh overflow-y-auto overscroll-contain pb-[env(safe-area-inset-bottom)] mx-auto max-w-3xl space-y-4 px-4 pb-12 pt-4"><header className="flex items-center gap-3 rounded-xl bg-indigo-950 p-4 text-white"><Clock3/><div className="flex-1"><b>Nypun Punch</b><p className="text-xs text-indigo-200">{name} · {role}</p></div><button aria-label="Sign out" onClick={async()=>{try{await post('/api/auth/logout',{});location.replace('/login?next=/clock')}catch{setError('Sign-out failed, please retry')}}}><LogOut/></button></header>
 {error&&<p role="alert">{error}</p>}
 <nav className="flex gap-2"><button onClick={()=>setSites(false)} className={sites?'btn-secondary':'btn-primary'}>Attendance</button><button onClick={()=>setSites(true)} className={sites?'btn-primary':'btn-secondary'}>Sites & passes</button><button onClick={()=>setMode('kiosk')} className="btn-secondary"><ScanFace size={15}/>Kiosk</button></nav>
 {sites?<FieldWork self/>:<AttendanceRegister self/>}</main>
}
