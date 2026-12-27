import {z} from 'zod';
import type {Prisma} from '@prisma/client';
import {db} from '@/lib/db';
import {ApiError,handle,jsonError,requireAuth} from '@/lib/api';
import {writeAudit} from '@/lib/audit';
import {dateOnlySchema,validMonth} from '@/lib/validation';
import {monthStart,monthEnd,addCalendarDays,dateOnlyInTimeZone,minutesBetween} from '@/lib/utils';
import {assignedSite,checkAssignedSite,checkPunchGeoFence,getCompanySettings} from '@/lib/attendance';
import {plantEmployeeFilter,scopedEmployeeWhere} from '@/lib/plant-scope';
import {withTxRetry} from '@/lib/tx-retry';
import {permissionScope,requirePermission,scopeAtLeast} from '@/lib/permissions';

const text=z.string().trim().min(1).max(300);
const location=z.object({lat:z.number({message:'Enter the latitude'}).min(-90,'Latitude must be between -90 and 90').max(90,'Latitude must be between -90 and 90'),lng:z.number({message:'Enter the longitude'}).min(-180,'Longitude must be between -180 and 180').max(180,'Longitude must be between -180 and 180'),accuracy:z.number().nonnegative()});
const event=z.discriminatedUnion('action',[
 location.extend({action:z.literal('site'),clientId:text,name:text,address:text,radius:z.number({message:'Enter the radius in metres'}).int('Radius must be a whole number of metres').min(1,'Radius must be 1 to 10000 metres').max(10000,'Radius must be 1 to 10000 metres')}).omit({accuracy:true}),
 z.object({action:z.literal('assign'),code:text,siteId:text,shiftId:text,start:dateOnlySchema,end:dateOnlySchema,supervisor:text,purpose:text}),
 z.object({action:z.literal('request'),kind:z.enum(['Personal','Official','Medical','Outdoor duty','Company work','Other']),reason:text,destination:text,expected:z.string().datetime()}),
 z.object({action:z.literal('review'),id:text,decision:z.enum(['PAID','UNPAID','REJECT']),note:text}),
 z.object({action:z.literal('cancel'),id:text}),
 z.object({action:z.literal('unassign'),id:text}),z.object({action:z.literal('deactivate-site'),id:text}),
 location.extend({action:z.literal('exit'),id:text}),location.extend({action:z.literal('return'),id:text}),
]);
const person={select:{employeeCode:true,firstName:true,lastName:true,department:{select:{name:true}}}};
// Site duty and gate passes. ADMIN/HR manage sites, assignments and pass
// reviews; a user limited to some plants sees and changes only the people of
// those plants (lists and id lookups alike). Raising a pass needs
// `gate.passes.request` (default: every employee login, for themself) and
// reviewing one `gate.passes.approve` at PLANT or COMPANY scope (default
// ADMIN/HR; the catalogue's TEAM default for managers does not open reviews
// to managers, as before).
export const GET=handle(async req=>{
 const session=await requireAuth();
 const {companyId,employeeId,role}=session;
 const self=new URL(req.url).searchParams.get('self')==='1';
 const admin=['ADMIN','HR'].includes(role) && !self;
 const month=new URL(req.url).searchParams.get('month')??'';
 if(!validMonth(month))return jsonError('Invalid month');
 const [approveScope,requestScope]=await Promise.all([permissionScope(session,'gate.passes.approve'),permissionScope(session,'gate.passes.request')]);
 const canReview=!self&&scopeAtLeast(approveScope,'PLANT');
 const plant=admin?await plantEmployeeFilter(session):{};
 const scope=admin?{}:{employeeId:employeeId??''};
 // A reviewer who is not ADMIN/HR (a company that granted gate.passes.approve
 // to another role) also sees the passes of the people they may review.
 const passScope:Prisma.GatePassWhereInput=admin||!canReview?{...scope,attendance:{companyId,employee:plant}}:{attendance:{companyId},OR:[{employeeId:employeeId??''},{attendance:{employee:await scopedEmployeeWhere(session,approveScope)}}]};
 const date={gte:monthStart(month),lte:monthEnd(month)};
 const [clients,sites,shifts,assignments,passes]=await Promise.all([
 admin?db.client.findMany({where:{companyId,isActive:true},select:{id:true,name:true}}):[],
 admin?db.workSite.findMany({where:{client:{companyId,isActive:true},active:true},select:{id:true,name:true,address:true,client:{select:{name:true}}}}):[],
 admin?db.shiftType.findMany({where:{companyId},select:{id:true,name:true}}):[],
 db.siteAssignment.findMany({where:{...scope,date,employee:{companyId,...plant},site:{client:{companyId}}},orderBy:{date:'desc'},select:{id:true,date:true,supervisor:true,purpose:true,employee:person,site:{select:{name:true,address:true,client:{select:{name:true}}}},shift:{select:{name:true,startTime:true,endTime:true}},attendance:{select:{checkInAt:true,checkOutAt:true,workedMinutes:true,otMinutes:true,status:true,isRegularized:true,inDistance:true,outDistance:true,inAccuracy:true,outAccuracy:true,checkInGeoLat:admin,checkInGeoLng:admin,checkOutGeoLat:admin,checkOutGeoLng:admin}}}}),
 db.gatePass.findMany({where:{AND:[passScope,{OR:[{date},{returnAt:null,status:{in:['PENDING','APPROVED']}}]}]},orderBy:{createdAt:'desc'},include:{attendance:{select:{employee:person}}}})
 ]);
 return Response.json({admin,canReview,canRequest:requestScope!=='NONE',clients,sites,shifts,assignments,passes:passes.map(p=>({id:p.id,own:p.employeeId===employeeId,employee:p.attendance.employee,date:p.date,kind:p.kind,reason:p.reason,destination:p.destination,expectedAt:p.expectedAt,status:p.status,exitAt:p.exitAt,returnAt:p.returnAt,minutes:p.minutes,...(admin?{paid:p.paid,note:p.note,exitPoint:p.exitPoint,returnPoint:p.returnPoint,reviewer:p.reviewer}:{})}))});
});
export const POST=handle(async req=>{
 const raw=await req.json().catch(()=>null);
 // A site form gets the field that is wrong (radius, latitude, longitude); other actions the general message.
 const parsed=event.safeParse(raw);if(!parsed.success){const fields=(raw as {action?:unknown}|null)?.action==='site'?['radius','lat','lng']:['radius'];const specific=parsed.error.issues.find(i=>fields.includes(String(i.path[0])));return jsonError(specific?.message??'Check the site, dates, location and required details')}
 const d=parsed.data;
 const session=await requireAuth(['site','assign','unassign','deactivate-site'].includes(d.action)?['ADMIN','HR']:undefined);
 const {companyId,sub,employeeId}=session;
 const approveScope=d.action==='review'?await requirePermission(session,'gate.passes.approve','PLANT'):null;
 if(d.action==='request')await requirePermission(session,'gate.passes.request','OWN');
 const plant=approveScope?await scopedEmployeeWhere(session,approveScope):['assign','unassign'].includes(d.action)?await plantEmployeeFilter(session):{};
 const now=new Date(); const settings=await getCompanySettings(companyId);
 const today=dateOnlyInTimeZone(now,settings.timezone);
 const result=await withTxRetry(()=>db.$transaction(async tx=>{
 let entity='GatePass',id:string;
 if(d.action==='site'){
  if(!await tx.client.count({where:{id:d.clientId,companyId,isActive:true}}))throw new ApiError(404,'Client unavailable');
  entity='WorkSite';id=(await tx.workSite.create({data:{name:d.name,clientId:d.clientId,address:d.address,lat:d.lat,lng:d.lng,radius:d.radius}})).id;
 }else if(d.action==='assign'){
  const start=new Date(d.start),end=new Date(d.end);
  if(start<today||end<start||end.getTime()-start.getTime()>30*86400000)throw new ApiError(400,'Choose up to 31 days starting today or later');
  const employee=await tx.employee.findFirst({where:{companyId,...plant,employeeCode:d.code.toUpperCase(),status:'ACTIVE',dateOfJoining:{lte:start},OR:[{dateOfLeaving:null},{dateOfLeaving:{gte:end}}]}});
  if(!employee||!await tx.workSite.count({where:{id:d.siteId,client:{companyId,isActive:true},active:true}})||!await tx.shiftType.count({where:{companyId,id:d.shiftId}}))throw new ApiError(404,'Check employee code, site and shift');
  await tx.$queryRaw`SELECT id FROM Employee WHERE id=${employee.id} FOR UPDATE`;
  if(await tx.siteAssignment.count({where:{employeeId:employee.id,date:{gte:start,lte:end}}}))throw new ApiError(409,`${employee.employeeCode} is already assigned to a site on some of those dates; remove that assignment first or choose other dates`);
  if(await tx.attendanceRecord.count({where:{employeeId:employee.id,date:{gte:start,lte:end}}}))throw new ApiError(409,'Existing attendance or leave overlaps these dates');
  const rows=[];for(let date=start;date<=end;date=addCalendarDays(date,1))rows.push({employeeId:employee.id,siteId:d.siteId,shiftId:d.shiftId,date,purpose:d.purpose,supervisor:d.supervisor,assignedBy:sub});
  await tx.siteAssignment.createMany({data:rows});entity='SiteAssignment';id=employee.id;
  if(employee.userId)await tx.notification.create({data:{userId:employee.userId,title:`Site duty: ${d.start} – ${d.end}`,body:d.purpose,link:'/field',type:'ATTENDANCE'}});
 }else if(d.action==='unassign'){
  // Only duty that has not started can be withdrawn; worked days are history.
  const row=await tx.siteAssignment.findFirst({where:{id:d.id,employee:{companyId,...plant},site:{client:{companyId}}},include:{attendance:{select:{id:true}}}});
  if(!row)throw new ApiError(404,'Assignment not found');
  if(row.date<today||row.attendance)throw new ApiError(409,'This site duty has already started and can no longer be removed');
  await tx.siteAssignment.delete({where:{id:row.id}});entity='SiteAssignment';id=row.id;
 }else if(d.action==='deactivate-site'){
  const site=await tx.workSite.findFirst({where:{id:d.id,client:{companyId},active:true}});
  if(!site)throw new ApiError(404,'Site not found');
  if(await tx.siteAssignment.count({where:{siteId:site.id,date:{gte:today}}}))throw new ApiError(409,'Remove the upcoming assignments for this site before deactivating it');
  await tx.workSite.update({where:{id:site.id},data:{active:false}});entity='WorkSite';id=site.id;
 }else if(d.action==='request'){
  if(!employeeId)throw new ApiError(403,'Employee required');
  const row=await tx.attendanceRecord.findFirst({where:{employeeId,companyId,checkInAt:{not:null},checkOutAt:null,date:{gte:addCalendarDays(today,-1)}}});
  if(!row)throw new ApiError(409,'Check in before requesting a pass');
  const expectedAt=new Date(d.expected);if(expectedAt<=now||expectedAt.getTime()-now.getTime()>86400000)throw new ApiError(400,'Expected return must be within the next 24 hours');
  id=(await tx.gatePass.create({data:{employeeId,date:row.date,kind:d.kind,reason:d.reason,destination:d.destination,expectedAt}})).id;
 }else{
  const pass=await tx.gatePass.findFirst({where:{id:d.id,attendance:{companyId,employee:plant},...(d.action==='review'?{}:{employeeId:employeeId??''})},include:{attendance:{select:{checkOutAt:true}}}});
  if(!pass)throw new ApiError(404,'Pass not found');id=pass.id;
  if(pass.returnAt||pass.attendance.checkOutAt||!['PENDING','APPROVED'].includes(pass.status))throw new ApiError(409,'Pass already closed');
  if(d.action==='review'){
   if(pass.employeeId===employeeId)throw new ApiError(403,'A second reviewer is required');
   if(pass.status!=='PENDING')throw new ApiError(409,'Already reviewed');
   if(d.decision==='UNPAID'&&['Official','Outdoor duty','Company work'].includes(pass.kind))throw new ApiError(400,'Official duty stays paid');
   await tx.gatePass.update({where:{id},data:{status:d.decision==='REJECT'?'REJECTED':'APPROVED',note:d.note,paid:d.decision!=='UNPAID',reviewer:sub}});
  }else if(d.action==='cancel'){
   if(pass.exitAt)throw new ApiError(409,'Record return instead');
   await tx.gatePass.update({where:{id},data:{status:'CANCELLED'}});
  }else{
   if(pass.status!=='APPROVED'||(d.action==='exit'?!!pass.exitAt||pass.expectedAt<=now:!pass.exitAt))throw new ApiError(409,'Check pass approval, expiry and exit status');
   const point={lat:d.lat,lng:d.lng,accuracy:d.accuracy};
   const assignment=await assignedSite(companyId,pass.employeeId,pass.date);
   const check=assignment?checkAssignedSite(assignment,companyId,point,true):await checkPunchGeoFence(companyId,pass.employeeId,d.lat,d.lng,(await getCompanySettings(companyId)).enforceGeoFence,d.accuracy);
   if(!check.allowed)throw new ApiError(403,check.error??'Outside the authorized gate');
   await tx.gatePass.update({where:{id},data:d.action==='exit'?{exitAt:now,exitPoint:point}:{returnAt:now,returnPoint:point,minutes:minutesBetween(pass.exitAt!,now)}});
  }
 }
 await writeAudit({companyId,userId:sub,entity,entityId:id,action:`FIELD_${d.action.toUpperCase()}`,meta:d.action==='assign'||d.action==='review'?d:{}},tx);
 return {id};
 },{isolationLevel:'Serializable'}));return Response.json(result);
});
