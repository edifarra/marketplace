import {redirect} from 'next/navigation';
import {getCurrentUser} from '@/lib/auth';
import {Sidebar} from '@/app/components/sidebar';
import {FinanceClient} from './screen';
import {localDay} from '@/lib/finance-screen';
import {loadRefreshStatus} from './actions';
export const dynamic='force-dynamic';
export default async function FinancePage(){
 const user=await getCurrentUser();if(!user)redirect('/login?next=%2Ffinanceiro');if(!user.isMaster)redirect('/acesso-negado');
 try{
  const status=await loadRefreshStatus();
  return <main className="shell"><Sidebar/><section className="main"><FinanceClient initialMonth={localDay().slice(0,7)} initialStatus={status} initialDay={localDay()}/></section></main>;
 }catch{return <main className="shell"><Sidebar/><section className="main"><h1>Módulo Financeiro</h1><p className="form-error">Não foi possível verificar o status financeiro. Tente novamente.</p></section></main>;}
}
