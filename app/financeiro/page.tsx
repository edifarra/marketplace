import {redirect} from 'next/navigation';
import {getCurrentUser} from '@/lib/auth';
import {Sidebar} from '@/app/components/sidebar';
import {FinanceClient} from './screen';
import {localDay,type RefreshStatus} from '@/lib/finance-screen';
import {loadRefreshStatus} from './actions';
export const dynamic='force-dynamic';
export default async function FinancePage(){
 const user=await getCurrentUser();if(!user)redirect('/login?next=%2Ffinanceiro');if(!user.isMaster)redirect('/acesso-negado');
 let status:RefreshStatus|null=null,statusUnavailable=false;
 try{status=await loadRefreshStatus();}
 catch{statusUnavailable=true;}
 return <main className="shell"><Sidebar/><section className="main"><FinanceClient initialMonth={localDay().slice(0,7)} initialStatus={status} initialDay={localDay()} initialStatusUnavailable={statusUnavailable}/></section></main>;
}
