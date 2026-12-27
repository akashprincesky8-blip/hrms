import {z} from 'zod';
import {db} from '@/lib/db';
import {writeAudit} from '@/lib/audit';
import {ApiError,handle,jsonError,requireAuth} from '@/lib/api';
import {todayISO} from '@/lib/utils';
import {dateOnlySchema} from '@/lib/validation';
import {getCompanySettings} from '@/lib/attendance';
import {approvalPeople} from '@/lib/approvals';

const text=z.string().trim().min(1).max(500);
const change=z.discriminatedUnion('action',[
 z.object({action:z.literal('create'),title:text,due:dateOnlySchema,priority:z.enum(['Normal','High','Urgent']),assignedTo:text}),
 z.object({action:z.literal('comment'),id:text,body:text}),
 z.object({action:z.literal('submit'),id:text,body:text}),
 z.object({action:z.literal('review'),id:text,body:text,approve:z.boolean()}),
 z.object({action:z.literal('reassign'),id:text,assignedTo:text,body:text}),
 z.object({action:z.literal('remind'),id:text,by:z.string().datetime().optional()}),
]);
export const GET=handle(async()=>{
 const {companyId,sub,role}=await requireAuth(['ADMIN','HR']);
 const hr=await db.user.findMany({where:{companyId,isActive:true,role:'HR'},select:{id:true,email:true}});

 const tasks=await db.hRTask.findMany({where:{companyId,...(role==='HR'?{assignedTo:sub}:{})},orderBy:{updatedAt:'desc'},include:{comments:{orderBy:{createdAt:'asc'}}}});
 
 const today=todayISO(new Date(),(await getCompanySettings(companyId)).timezone);
 const overdue=tasks.filter(t=>t.status!=='DONE'&&t.due<new Date(`${today}T00:00:00Z`)).length;
 // Show people by name (employee name, else email) rather than raw emails.
 const named=await approvalPeople(companyId,[...hr.map(u=>u.id),...tasks.flatMap(t=>[t.assignedTo,t.createdBy,...t.comments.map(c=>c.author)])]);
 const people=Object.fromEntries(Object.entries(named).map(([id,p])=>[id,p.name]));
 const users=hr.map(u=>({id:u.id,email:u.email,name:people[u.id]??u.email}));
 return Response.json({users,people,tasks,admin:role==='ADMIN',sub,overdue,today});
});
export const POST=handle(async req=>{
 const parsed=change.safeParse(await req.json().catch(()=>null));if(!parsed.success)return jsonError('Check task details and message');
 const d=parsed.data;
 const {companyId,sub,role}=await requireAuth(d.action==='comment'?['ADMIN','HR']:d.action==='submit'?['HR']:['ADMIN']);
 if(d.action==='create'&&d.due<todayISO(new Date(),(await getCompanySettings(companyId)).timezone))return jsonError('Due date cannot be in the past');
 await db.$transaction(async tx=>{
 if(d.action==='remind'){
 const task=await tx.hRTask.findFirst({where:{companyId,id:d.id,status:{in:['OPEN','SUBMITTED']}}});
 if(!task)throw new ApiError(409,'Only open or submitted work can be reminded');
 await tx.hRTask.update({where:{id:d.id},data:{reminderAt:d.by?new Date(d.by):null}});
 await tx.auditLog.create({data:{companyId,userId:sub,action:'TASK_REMINDER',entity:'HRTask',entityId:d.id,metaJson:{by:d.by??null}}});
 return;
 }
 if('assignedTo' in d&&!await tx.user.count({where:{id:d.assignedTo,role:'HR',isActive:true,companyId}}))throw new ApiError(400,'Select an active HR user');
 const task=d.action==='create'?await tx.hRTask.create({data:{companyId,createdBy:sub,due:new Date(d.due),title:d.title,assignedTo:d.assignedTo,priority:d.priority}}):await tx.hRTask.findFirst({where:{companyId,id:d.id,...(role==='HR'?{assignedTo:sub}:{})}});
 if(!task)throw new ApiError(404,'Task not found');
 if(task.status==='DONE'||(d.action==='submit'&&task.status!=='OPEN')||(d.action==='review'&&task.status!=='SUBMITTED'))throw new ApiError(409,'Task changed; reload');
 if(d.action!=='create'){
 await tx.taskComment.create({data:{author:sub,taskId:task.id,body:d.body}});
 await tx.hRTask.update({where:{id:task.id},data:{status:d.action==='submit'?'SUBMITTED':d.action==='review'?(d.approve?'DONE':'OPEN'):d.action==='reassign'?'OPEN':task.status,...(d.action==='reassign'?{assignedTo:d.assignedTo}:{})}});
 }
 const userId=role==='HR'?task.createdBy:'assignedTo' in d?d.assignedTo:task.assignedTo;
 if(await tx.user.count({where:{id:userId,companyId,isActive:true,role:{in:['ADMIN','HR']}}}))await tx.notification.create({data:{userId,title:'Internal task updated',link:'/tasks',type:'TASK'}});
 await writeAudit({companyId,userId:sub,entity:'HRTask',action:`TASK_${d.action.toUpperCase()}`,entityId:task.id},tx);
 },{isolationLevel:'Serializable'});return Response.json({ok:true});
});
