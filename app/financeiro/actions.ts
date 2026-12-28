'use server';
import {requireMaster} from '@/lib/auth';
import {supabaseAdmin} from '@/lib/supabase-admin';
import {revalidatePath} from 'next/cache';
import {financialWindow,installmentPlan,monthWindow} from '@/lib/finance-screen';
import {randomUUID} from 'node:crypto';

async function database(){if(!await requireMaster())throw new Error('Acesso financeiro restrito.');return supabaseAdmin();}
export async function createExpenseCategory(name:string,description:string){
 const db=await database();name=name.trim();description=description.trim();if(!name||name.length>120||description.length>1000)throw new Error('Categoria inválida.');
 const {data,error}=await db.from('finance_expense_categories').insert({name,description}).select('id,name,description').single();
 if(error)throw new Error(error.code==='23505'?'Categoria já cadastrada.':'Não foi possível cadastrar a categoria.');revalidatePath('/financeiro');return data;
}
export async function saveExpense(input:{id:string|null;category:string;description:string;amount:number;count:number;divide:boolean;due:string;version:string|null}){
 const db=await database();installmentPlan(input.amount,input.count,input.divide,input.due);
 if(input.description.length>1000)throw new Error('Descrição muito longa.');
 const {error}=await db.rpc('save_finance_expense',{p_id:input.id,p_category:input.category,p_description:input.description,p_amount:input.amount,p_installments:input.count,p_divide:input.divide,p_first_due:input.due,p_version:input.version});
 if(error)throw new Error('Não foi possível salvar. Confira os dados ou recarregue a tela.');revalidatePath('/financeiro');
}
export async function deleteExpense(id:string,installment:number|null,version:string){
 const db=await database();const {error}=await db.rpc('delete_finance_expense',{p_id:id,p_installment:installment,p_version:version});if(error)throw new Error('Não foi possível excluir. Recarregue a tela.');revalidatePath('/financeiro');
}
async function statement(start:string,end:string){const db=await database();const rows=[];for(let offset=0;;offset+=500){const {data,error}=await db.rpc('finance_statement',{p_start:start,p_end:end}).range(offset,offset+499);if(error)throw new Error('Extrato indisponível.');rows.push(...(data??[]));if((data??[]).length<500)break;}return rows;}
export async function loadStatement(month:string){const {start,end}=monthWindow(month);return statement(start,end);}
export async function reconcileStatement(period:string){const db=await database();const {start,end}=financialWindow(period);const rows=await statement(start,end);const linked=rows.filter(r=>r.sale_code).length;
 const {data,error}=await db.rpc('request_financial_refresh',{p_request_id:randomUUID(),p_accounts:['ML-ED','ML-GI','ML-MEI'],p_start:start,p_end:end});
 return {rows,linked,total:rows.length,queued:!error,requestId:!error?data?.[0]?.id:null};
}
