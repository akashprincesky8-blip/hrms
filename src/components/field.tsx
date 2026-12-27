'use client';
import {useState} from 'react';
import {Card,EmptyState,Badge} from './ui';
import {useRegister,Input,Entry} from './operations';
import {post,downloadCsv} from '@/lib/client';
import {currentMonth,todayISO,fmtDate,fmtMinutes} from '@/lib/utils';

type Named={id:string;name:string};
type Person={employeeCode:string;firstName:string;lastName:string;department?:{name:string}};
type Point={lat:number;lng:number;accuracy:number};
type Assignment={id:string;date:string;purpose:string;supervisor:string;employee:Person;site:{name:string;client:{name:string};address:string};shift:{name:string;startTime:string;endTime:string};attendance?:{checkInAt:string;checkOutAt:string;workedMinutes:number;otMinutes:number;status:string;isRegularized:boolean;inDistance:number;outDistance:number;inAccuracy:number;outAccuracy:number;checkInGeoLat:number;checkInGeoLng:number;checkOutGeoLat:number;checkOutGeoLng:number}};
type Pass={id:string;own:boolean;kind:string;destination:string;employee:Person;status:string;expectedAt:string;reason:string;exitAt:string;returnAt:string;minutes:number;exitPoint?:Point;returnPoint?:Point;note?:string;paid?:boolean};
type Data={admin:boolean;canReview?:boolean;canRequest?:boolean;clients:Named[];sites:(Named&{client:{name:string}})[];shifts:Named[];assignments:Assignment[];passes:Pass[]};
function point(){return new Promise<Point>((resolve,reject)=>{
 if(!navigator.geolocation)return reject(new Error('Location is unavailable'));
 navigator.geolocation.getCurrentPosition(p=>resolve({lat:p.coords.latitude,lng:p.coords.longitude,accuracy:p.coords.accuracy}),()=>reject(new Error('Location permission required to record exit or return')),{maximumAge:0,enableHighAccuracy:true,timeout:12000});
})}
const options=(rows:Named[])=>rows.map(r=>({value:r.id,label:r.name}));
const time=(value:string)=>value?new Date(value).toLocaleString('en-IN'):'—';
export default function FieldWork({self=false}:{self?:boolean}){
 const [month,setMonth]=useState(currentMonth()),[search,setSearch]=useState('');
 const {data,busy,feedback,save}=useRegister<Data>(`/api/field?month=${month}&self=${self?'1':'0'}`);
 const assignments=(data?.assignments??[]).filter(a=>[a.employee.employeeCode,a.employee.firstName,a.employee.lastName,a.employee.department?.name,a.site.client.name,a.site.name,a.shift.name,a.date.slice(0,10)].join(' ').toLowerCase().includes(search.toLowerCase()));
 return <div className="space-y-4"><div className="flex flex-wrap items-center justify-between gap-2"><h1 className="text-xl font-bold">Client sites & gate passes</h1><input aria-label="Month" className="input w-44" type="month" value={month} onChange={e=>{if(e.target.value)setMonth(e.target.value)}}/></div>{feedback}
 {data&&<fieldset disabled={busy} className="min-w-0 space-y-4">
 {data.admin&&<Card title="Site management" subtitle="Dates are shift start dates. Assignments are authorized directly by HR or Admin.">
 <details className="mb-3 text-sm"><summary className="cursor-pointer font-medium">Add location</summary>{!data.clients.length?<p>Add a client in Invoices & Tally first.</p>:<Entry label="Save site" submit={v=>save({...v,action:'site',lat:Number(v.lat),lng:Number(v.lng),radius:Number(v.radius)})}><Input name="clientId" label="Client" options={options(data.clients)}/><Input name="name" label="Location name"/><Input name="address" label="Address"/><Input type="number" name="lat" label="Latitude"/><Input type="number" name="lng" label="Longitude"/><Input type="number" name="radius" label="Radius in metres"/></Entry>}</details>
 {data.sites.length>0&&<details className="mb-3 text-sm"><summary className="cursor-pointer font-medium">Active sites ({data.sites.length})</summary><div className="divide-y">{data.sites.map(s=><div key={s.id} className="flex flex-wrap items-center justify-between gap-2 py-2"><span>{s.client.name} · {s.name}</span><button type="button" className="btn-secondary" onClick={()=>{if(window.confirm(`Deactivate ${s.name}? It will no longer be offered for new assignments.`))void save({id:s.id,action:'deactivate-site'})}}>Deactivate</button></div>)}</div></details>}
 <details className="text-sm"><summary className="cursor-pointer font-medium">Assign employee to site</summary>{data.sites.length&&data.shifts.length?<Entry label="Authorize assignment" submit={v=>save({...v,action:'assign'})}><Input label="Site" name="siteId" options={data.sites.map(s=>({value:s.id,label:`${s.client.name} · ${s.name}`}))}/><Input name="code" label="Employee code"/><Input label="Shift" name="shiftId" options={options(data.shifts)}/><Input name="start" type="date" label="Start" initial={todayISO()}/><Input name="end" type="date" label="End" initial={todayISO()}/><Input label="Supervisor" name="supervisor"/><Input label="Work purpose" name="purpose"/></Entry>:<p>Create a site and shift first.</p>}</details></Card>}
 <Card title={`Site duty · ${assignments.filter(a=>a.attendance?.checkInAt&&!a.attendance.checkOutAt).length} currently in`} subtitle="Use Attendance to punch. Assigned site and shift are detected automatically.">
 <div className="mb-2 flex flex-wrap gap-2"><input type="search" className="input min-w-0 flex-1" placeholder="Find employee, client, department, shift or date" value={search} onChange={e=>setSearch(e.target.value)}/>
 {data.admin&&<button className="btn-secondary" disabled={!assignments.length} onClick={()=>downloadCsv(`site-${month}.csv`,assignments.map(a=>({date:a.date.slice(0,10),code:a.employee.employeeCode,name:`${a.employee.firstName} ${a.employee.lastName}`,department:a.employee.department?.name,client:a.site.client.name,site:a.site.name,shift:a.shift.name,checkIn:a.attendance?.checkInAt,checkOut:a.attendance?.checkOutAt,inLat:a.attendance?.checkInGeoLat,inLng:a.attendance?.checkInGeoLng,outLat:a.attendance?.checkOutGeoLat,outLng:a.attendance?.checkOutGeoLng,inMetres:a.attendance?.inDistance,outMetres:a.attendance?.outDistance,worked:a.attendance?.workedMinutes,ot:a.attendance?.otMinutes,status:a.attendance?.status,verification:a.attendance?.isRegularized?'Manual':a.attendance?'GPS':'Pending'})))}>Export CSV</button>}</div>
 {!assignments.length&&<EmptyState title="No site assignments"/>}
 <div className="max-h-96 divide-y overflow-auto">{assignments.map(a=><div key={a.id} className="py-3 text-sm"><b>{fmtDate(a.date)} · {a.employee.employeeCode} · {a.site.client.name} / {a.site.name}</b><p>{a.site.address} · {a.shift.name} {a.shift.startTime}–{a.shift.endTime}</p><p>{a.purpose} · {a.supervisor}</p>{data.admin&&!a.attendance&&a.date.slice(0,10)>=todayISO()&&<button type="button" className="mt-1 text-xs text-red-600 underline" onClick={()=>{if(window.confirm('Remove this site duty? The employee falls back to the regular roster for that day.'))void save({id:a.id,action:'unassign'})}}>Remove assignment</button>}{a.attendance&&<p className="text-xs text-slate-600">{a.attendance.isRegularized?'Manual correction':'GPS'} · {time(a.attendance.checkInAt)} → {time(a.attendance.checkOutAt)} · {a.attendance.inDistance??'—'} / {a.attendance.outDistance??'—'} m · {fmtMinutes(a.attendance.workedMinutes)} worked · {fmtMinutes(a.attendance.otMinutes)} OT</p>}</div>)}</div>
 </Card>
 <Card title="Gate passes" subtitle="Check in first. GPS is requested only when you press Exit or Return. Times are shown in your device timezone.">
 {data.canRequest!==false&&<details className="mb-3 text-sm"><summary className="cursor-pointer font-medium">Request a pass</summary><Entry label="Send request" submit={v=>save({...v,expected:new Date(v.expected).toISOString(),action:'request'})}><Input name="kind" label="Pass type" options={['Personal','Official','Medical','Outdoor duty','Company work','Other']}/><Input name="destination" label="Destination"/><Input name="reason" label="Reason"/><Input name="expected" label="Expected return" type="datetime-local"/></Entry></details>}
 {!data.passes.length&&<EmptyState title="No gate passes"/>}
 {data.passes.map(p=><div key={p.id} className="space-y-2 border-t py-3 text-sm"><div className="flex flex-wrap justify-between gap-2"><b>#{p.id.slice(-8)} · {p.employee.employeeCode} · {p.kind}</b><Badge>{p.returnAt?'Returned':p.exitAt?'Outside':p.status}</Badge></div>
 <p>{p.destination} · {p.reason} · Expected {time(p.expectedAt)}</p>
 {p.exitAt&&<p>{time(p.exitAt)} → {time(p.returnAt)} {p.returnAt&&fmtMinutes(p.minutes)}</p>}
 {data.admin&&<>{p.note&&<p>{p.note} {p.status==='APPROVED'&&(p.paid?'· Paid':'· Unpaid')}</p>}{[p.exitPoint,p.returnPoint].map((pt,i)=>pt&&<p key={i} className="text-xs">{i?'Return':'Exit'}: {pt.lat}, {pt.lng} ± {Math.round(pt.accuracy)} m</p>)}</>}
 {p.own&&p.status==='APPROVED'&&!p.returnAt&&<button className="btn-primary" onClick={()=>save(async()=>post('/api/field',{id:p.id,action:p.exitAt?'return':'exit',...await point()}))}>{p.exitAt?'Return':'Exit'} with GPS</button>}
 {p.own&&!p.exitAt&&['APPROVED','PENDING'].includes(p.status)&&<button className="btn-secondary" onClick={()=>{if(window.confirm('Cancel this gate pass? You will need a new pass to leave the premises.'))void save({id:p.id,action:'cancel'})}}>Cancel pass</button>}
 {(data.canReview??data.admin)&&!p.own&&p.status==='PENDING'&&<Entry compact label="Review pass" submit={v=>save({...v,id:p.id,action:'review'})}><Input name="decision" label="Decision" options={['PAID',...(['Personal','Medical','Other'].includes(p.kind)?['UNPAID']:[]),'REJECT']}/><Input name="note" label="Internal note"/></Entry>}
 </div>)}
 </Card></fieldset>}
 </div>
}
