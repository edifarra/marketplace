'use server';
import {requireMaster} from '@/lib/auth';
import {supabaseAdmin} from '@/lib/supabase-admin';

import {financialWindow,installmentPlan,monthWindow,statementWindow,localDay,shiftMonth,type RefreshStatus} from '@/lib/finance-screen';
import {randomUUID} from 'node:crypto';

async function database(){if(!await requireMaster())throw new Error('Acesso financeiro restrito.');return supabaseAdmin();}
export async function createExpenseCategory(name:string,description:string){
 const db=await database();name=name.trim();description=description.trim();if(!name||name.length>120||description.length>1000)throw new Error('Categoria inválida.');
 const {data,error}=await db.from('finance_expense_categories').insert({name,description}).select('id,name,description').single();
 if(error)throw new Error(error.code==='23505'?'Categoria já cadastrada.':'Não foi possível cadastrar a categoria.');return data;
}
export async function saveExpense(input:{id:string|null;category:string;description:string;amount:number;count:number;divide:boolean;due:string;version:string|null}){
 const db=await database();installmentPlan(input.amount,input.count,input.divide,input.due);
 if(input.description.length>1000)throw new Error('Descrição muito longa.');
 const {error}=await db.rpc('save_finance_expense',{p_id:input.id,p_category:input.category,p_description:input.description,p_amount:input.amount,p_installments:input.count,p_divide:input.divide,p_first_due:input.due,p_version:input.version});
 if(error)throw new Error('Não foi possível salvar. Confira os dados ou recarregue a tela.');
}
export async function deleteExpense(id:string,installment:number|null,version:string){
 const db=await database();const {error}=await db.rpc('delete_finance_expense',{p_id:id,p_installment:installment,p_version:version});if(error)throw new Error('Não foi possível excluir. Recarregue a tela.');
}

async function paged(build:(offset:number)=>any){
 const rows:any[]=[];for(let offset=0;;offset+=500){const {data,error}=await build(offset);if(error)throw new Error('Dados financeiros indisponíveis.');rows.push(...(data??[]));if((data??[]).length<500)return rows;}
}
async function rpc(db:Awaited<ReturnType<typeof database>>,name:string,args:Record<string,unknown>={}){
 const {data,error}=await db.rpc(name,args);if(error)throw new Error('Dados financeiros indisponíveis.');return data??[];
}
export async function loadGeneral(month:string){
 const db=await database(),{start,end}=monthWindow(month);
 const [groups,expenses]=await Promise.all([rpc(db,'finance_month_groups',{p_start:start,p_end:end}),rpc(db,'finance_expense_groups',{p_start:start.slice(0,10),p_end:end.slice(0,10)})]);
 return {groups,expenses};
}
export async function loadExpenseSummary(){
 const db=await database();
 const [months,categories]=await Promise.all([paged(o=>db.rpc('finance_expense_months').range(o,o+499)),paged(o=>db.from('finance_expense_categories').select('id,name,description').order('name').range(o,o+499))]);
 return {months,categories};
}
export async function loadExpenseMonth(month:string){
 const db=await database(),{start,end}=monthWindow(month);
 const rows=await paged(o=>db.from('finance_expense_entries').select('expense_id,installment,due_date,amount_cents,expense:finance_expenses(id,category_id,description,amount_cents,installments,divide_total,first_due,updated_at)').gte('due_date',start.slice(0,10)).lt('due_date',end.slice(0,10)).order('due_date').order('expense_id').order('installment').range(o,o+499));
 return {entries:rows.map(({expense,...entry})=>entry),expenses:[...new Map(rows.map(r=>[r.expense_id,r.expense])).values()]};
}
export async function loadStatementSummary(month:string){
 const db=await database(),{start,end}=monthWindow(month),current=localDay().slice(0,7);
 const [accounts,totals,forecast]=await Promise.all([
 paged(o=>db.from('config_marketplace_accounts').select('id,name,marketplace').in('name',['ML-ED','ML-GI','ML MEI','ML-MEI','SP-ED','SP-GI']).order('name').range(o,o+499)),
 rpc(db,'finance_account_totals',{p_start:start,p_end:end}),
 rpc(db,'finance_pending_ml',{p_start:monthWindow(current).start,p_end:shiftMonth(current,2)+'-01T03:00:00.000Z'})]);
 return {accounts,totals,forecast};
}
export async function loadStatement(month:string,offset=0,anchor=localDay()){
 if(!/^\d{4}-\d{2}-\d{2}$/.test(anchor)||!Number.isFinite(Date.parse(anchor))||new Date(anchor).toISOString().slice(0,10)!==anchor||anchor>localDay())throw new Error("Data de referência inválida.");
 const db=await database(),{start,end,hasMore}=statementWindow(month,offset,new Date(anchor+"T12:00:00Z"));
 const rows=start===end?[]:await paged(o=>db.rpc('finance_statement',{p_start:start,p_end:end}).range(o,o+499));
 return {rows,hasMore};
}
export async function loadRefreshStatus(id:string|null=null):Promise<RefreshStatus|null>{
 const db=await database(),{data,error}=await db.rpc('finance_refresh_status',{p_id:id});
 if(error)throw new Error('Status financeiro indisponível.');return data as RefreshStatus|null;
}
export async function reconcileStatement(period:string){
 const db=await database();const {start,end}=financialWindow(period);
 const {data,error}=await db.rpc('request_financial_refresh',{p_request_id:randomUUID(),p_accounts:['ML-ED','ML-GI','ML-MEI','SP-ED','SP-GI'],p_start:start,p_end:end});
 if(error){const active=await loadRefreshStatus();if(active&&['queued','retry','processing'].includes(active.status))return active;throw new Error('Não foi possível solicitar a atualização financeira.');}
 if(!data?.[0]?.id)throw new Error('Solicitação não confirmada.');
 return {id:data[0].id,status:data[0].status,result:null,accounts:['ML-ED','ML-GI','ML-MEI','SP-ED','SP-GI'],processedAt:null,work:[]} satisfies RefreshStatus;
}
