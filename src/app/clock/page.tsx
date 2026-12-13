import {getFreshSession} from '@/lib/auth';
import Clock from './station';
/**
 * `/clock` is the office kiosk. It works signed in *or* signed out: the shared
 * phone is activated once with a device key and then serves every employee,
 * including colleagues who have no login and no smartphone.
 * `/clock?mode=self` opens a signed-in employee's own punch screen directly.
 */
export default async function Station({searchParams}:{searchParams:Promise<{mode?:string|string[]}>}){
 const session=await getFreshSession();
 const {mode}=await searchParams;
 return <Clock name={session?.name} role={session?.role} initialMode={session&&mode==='self'?'self':'kiosk'}/>;
}
