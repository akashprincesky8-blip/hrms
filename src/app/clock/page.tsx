import {getFreshSession} from '@/lib/auth';
import Clock from './station';
/**
 * `/clock` is the office kiosk. It works signed in *or* signed out: the shared
 * phone is activated once with a device key and then serves every employee,
 * including colleagues who have no login and no smartphone.
 */
export default async function Station(){
 const session=await getFreshSession();
 return <Clock name={session?.name} role={session?.role}/>;
}
