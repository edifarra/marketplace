import {redirect} from 'next/navigation';
import {getCurrentUser} from '@/lib/auth';
import {supabaseAdmin} from '@/lib/supabase-admin';
import {Sidebar} from '@/app/components/sidebar';
import {FinanceClient} from './screen';
import {localDay,monthWindow,shiftMonth} from '@/lib/finance-screen';
export const dynamic='force-dynamic';
export default async function FinancePage(){
 const user=await getCurrentUser();if(!user)redirect('/login?next=%2Ffinanceiro');if(!user.isMaster)redirect('/acesso-negado');
 const db=supabaseAdmin(),month=localDay().slice(0,7),{start,end}=monthWindow(month);
 async function pages(table:string,fields:string,order:string){const rows=[];for(let offset=0;;offset+=500){const {data,error}=await db.from(table).select(fields).order(order).range(offset,offset+499);if(error)throw error;rows.push(...(data??[]));if((data??[]).length<500)return rows;}}
 try{
 const [categories,expenses,entries,accounts]=await Promise.all([pages('finance_expense_categories','id,name,description','name'),pages('finance_expenses','id,category_id,description,amount_cents,installments,divide_total,first_due,updated_at','id'),pages('finance_expense_entries','expense_id,installment,due_date,amount_cents','expense_id'),pages('config_marketplace_accounts','id,name,marketplace','id')]);
 const movements=[];let statementError=false;for(let offset=0;;offset+=500){const {data,error}=await db.rpc('finance_statement',{p_start:start,p_end:end}).range(offset,offset+499);if(error){statementError=true;break;}movements.push(...(data??[]));if((data??[]).length<500)break;}
 const forecast=await db.rpc('finance_pending_ml',{p_start:start,p_end:shiftMonth(month,2)+'-01T03:00:00.000Z'});
 return <main className="shell"><Sidebar/><section className="main"><FinanceClient initialMonth={month} categories={categories as any} expenses={expenses as any} entries={entries as any} accounts={accounts as any} initialMovements={movements} statementError={statementError} forecast={forecast.error?[]:forecast.data??[]}/></section></main>;
 }catch{return <main className="shell"><Sidebar/><section className="main"><h1>Financeiro</h1><p className="form-error">Não foi possível carregar os dados financeiros. Tente novamente.</p></section></main>;}
}
