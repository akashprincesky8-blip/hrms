import {z} from 'zod';
import {db} from '@/lib/db';
import {writeAudit} from '@/lib/audit';
import {notifyEmployee,notifyRequestApprovers} from '@/lib/notify';
import {ApiError,handle,jsonError,requireAuth} from '@/lib/api';
import {dateOnlySchema, monthSchema} from '@/lib/validation';
import {monthStart,currentMonth,dateOnlyInTimeZone} from '@/lib/utils';
import {getCompanySettings} from '@/lib/attendance';

const text=z.string().trim().min(1).max(250);
const amount=z.number().positive().max(99999999).multipleOf(0.01);
const action=z.discriminatedUnion('action',[
 z.object({action:z.literal('expense'),category:text,reason:text,amount,date:dateOnlySchema}),
 z.object({action:z.literal('advance'),reason:text,amount}),
 z.object({action:z.literal('cash'),category:text,reason:text,amount,date:dateOnlySchema,voucher:text,direction:z.enum(['IN','OUT'])}),
 z.object({action:z.literal('review'),type:z.enum(['expense','advance','cash']),id:text,note:text,approve:z.boolean()}),
 z.object({action:z.literal('pay'),type:z.enum(['expense','advance']),id:text,reference:text,month:monthSchema.optional(),count:z.number().int().min(1).max(120).optional()}),
]);
const employee={select:{employeeCode:true,firstName:true,lastName:true}};
export const GET=handle(async()=>{
 const {sub,companyId,employeeId,role}=await requireAuth();
 const admin=['ADMIN','HR'].includes(role);
 const where={employee:{companyId},...(admin?{}:{employeeId:employeeId??''})};
 const [claims,advances,cash]=await Promise.all([
  db.expenseClaim.findMany({where,include:{employee},orderBy:{createdAt:'desc'}}),
  db.salaryAdvance.findMany({where,include:{employee,dues:{select:{date:true,amount:true,settlement:{select:{paidAt:true}},run:{select:{paidAt:true}}},orderBy:{date:'asc'}}},orderBy:{createdAt:'desc'}}),
  admin?db.cashEntry.findMany({where:{companyId},orderBy:{date:'desc'}}):[],
 ]);
 const expenses=claims.map(c=>({id:c.id,type:'expense',category:c.category,reason:c.title,amount:c.amount,date:c.expenseDate,status:c.status,employee:c.employee,canReview:admin&&employeeId!==c.employeeId,paidAt:c.paidAt,note:c.reviewNote}));
 const loans=advances.map(a=>({id:a.id,type:'advance',reason:a.reason,amount:a.amount,date:a.createdAt,status:a.status,employee:a.employee,canReview:admin&&employeeId!==a.employeeId,paidAt:a.paidAt,note:a.note,...(admin?{dues:a.dues,outstanding:a.dues.reduce((s,r)=>s+(r.run?.paidAt||r.settlement?.paidAt?0:Math.round(Number(r.amount)*100)),0)/100}:{})}));
 return Response.json({admin,payments:role==='ADMIN',expenses,advances:loans,cash:cash.map(c=>({...c,type:'cash',reason:c.purpose,canReview:c.createdBy!==sub})),balance:cash.reduce((s,c)=>s+(c.status==='APPROVED'?Math.round(Number(c.amount)*100):0),0)/100});
});
export const POST=handle(async req=>{
 const parsed=action.safeParse(await req.json().catch(()=>null));if(!parsed.success)return jsonError('Check the amount, date and required fields');
 const d=parsed.data;
 const {companyId,employeeId,sub,name}=await requireAuth(d.action==='pay'?['ADMIN']:['cash','review'].includes(d.action)?['ADMIN','HR']:undefined);
 const now=new Date(),{timezone}=await getCompanySettings(companyId);
 await db.$transaction(async tx=>{
  let id:string;
  const type='type' in d?d.type:d.action;
  if('date' in d && new Date(d.date)>dateOnlyInTimeZone(now,timezone))throw new ApiError(400,'Future transactions are not permitted');
  if(d.action==='expense'||d.action==='advance'){
   if(!employeeId)throw new ApiError(403,'Employee profile required');
   id=d.action==='expense'?(await tx.expenseClaim.create({data:{employeeId,category:d.category,amount:d.amount,expenseDate:new Date(d.date),title:d.reason}})).id:
    (await tx.salaryAdvance.create({data:{employeeId,amount:d.amount,reason:d.reason}})).id;
   // Finance is reviewed by HR/administrators only; amounts stay out of alerts.
   await notifyRequestApprovers(tx,companyId,employeeId,{title:`${name} submitted ${d.action==='expense'?'an expense claim':'a salary advance request'}`,body:d.action==='expense'?d.category:null,link:'/finance',type:'APPROVAL'},{managers:false});
  }else if(d.action==='cash'){
   id=(await tx.cashEntry.create({data:{companyId,category:d.category,purpose:d.reason,amount:d.direction==='IN'?d.amount:-d.amount,createdBy:sub,date:new Date(d.date),voucher:d.voucher}})).id;
  }else if(d.action==='review'){
   id=d.id;
   const status=d.approve?'APPROVED' as const:'REJECTED' as const;
   const where={id,employee:{companyId},status:'PENDING' as const,employeeId:{not:employeeId??''}};
   let count:number;
   if(d.type==='cash'){
    const entry=await tx.cashEntry.findFirst({where:{companyId,id,createdBy:{not:sub},status:'PENDING'}});
    if(!entry)throw new ApiError(409,'Another reviewer is required or voucher already reviewed');
    const balance=await tx.cashEntry.aggregate({where:{companyId,status:'APPROVED'},_sum:{amount:true}});
    if(d.approve&&entry.amount.plus(balance._sum.amount??0).isNegative())throw new ApiError(409,'Insufficient cash balance');
    count=(await tx.cashEntry.updateMany({where:{id,status:'PENDING'},data:{status,reviewer:sub,note:d.note}})).count;
   }else if(d.type==='expense')count=(await tx.expenseClaim.updateMany({where,data:{status,reviewNote:d.note,reviewedAt:now,reviewedById:sub}})).count;
   else count=(await tx.salaryAdvance.updateMany({where,data:{status,reviewer:sub,note:d.note}})).count;
   if(!count)throw new ApiError(409,'Another reviewer required or already reviewed');
   if(d.type!=='cash'){
    const owner=d.type==='expense'?await tx.expenseClaim.findUnique({where:{id},select:{employeeId:true}}):await tx.salaryAdvance.findUnique({where:{id},select:{employeeId:true}});
    if(owner)await notifyEmployee(tx,companyId,owner.employeeId,{title:`Your ${d.type==='expense'?'expense claim':'salary advance'} was ${d.approve?'approved':'rejected'}`,body:d.note,link:'/finance',type:'PAYROLL'});
   }
  }else{
   id=d.id;
   const where={id,employee:{companyId},status:'APPROVED' as const,paidAt:null,employeeId:{not:employeeId??''}};
   const data={paidAt:now,paymentRef:d.reference};
   if(d.type==='expense'){
    if(!(await tx.expenseClaim.updateMany({where,data})).count)throw new ApiError(409,'Check approval, employee and payment status');
    const claim=await tx.expenseClaim.findUnique({where:{id},select:{employeeId:true}});
    if(claim)await notifyEmployee(tx,companyId,claim.employeeId,{title:'Your expense claim was paid',body:`Reference ${d.reference}`,link:'/finance',type:'PAYROLL'});
   }else{
    if(!d.month||!d.count||d.month<currentMonth(now,timezone))throw new ApiError(400,'Choose current or future recovery month and instalments');
    const advance=await tx.salaryAdvance.findFirst({where:{...where,employee:{companyId,status:"ACTIVE"}}});if(!advance)throw new ApiError(409,'Check approval, employee and payment status');
    const paise=Math.round(Number(advance.amount)*100),count=d.count;
    if(paise<count)throw new ApiError(400,'Too many instalments for amount');
    const first=monthStart(d.month);
    await tx.salaryAdvance.update({where:{id},data});
    await tx.advanceDue.createMany({data:Array.from({length:count},(_,i)=>({advanceId:id,employeeId:advance.employeeId,date:new Date(Date.UTC(first.getUTCFullYear(),first.getUTCMonth()+i,1)),amount:(Math.floor(paise/count)+(i<paise%count?1:0))/100}))});
    await notifyEmployee(tx,companyId,advance.employeeId,{title:'Your salary advance was paid',body:`Recovery from ${d.month} in ${count} ${count===1?'instalment':'instalments'}`,link:'/finance',type:'PAYROLL'});
   }
  }
  await writeAudit({companyId,userId:sub,entity:type,entityId:id,action:`FINANCE_${d.action.toUpperCase()}`,meta:{...d}},tx);
 },{isolationLevel:'Serializable'});
 return Response.json({ok:true});
});
