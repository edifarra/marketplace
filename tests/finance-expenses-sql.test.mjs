import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
const sql=await readFile(new URL('../supabase/migrations/20261228140000_finance_expenses.sql',import.meta.url),'utf8');
test('atomic expense operations, snapshot membership, role restrictions',async()=>{
 if(!process.env.PGLITE_MODULE)return;
 const {PGlite}=await import(pathToFileURL(process.env.PGLITE_MODULE).href);const db=new PGlite();
 try{
 await db.exec(`create role anon;create role authenticated;create role service_role;
 create table financial_import_runs(id uuid primary key,period_start timestamptz,period_end timestamptz,finished_at timestamptz,status text,summary jsonb);
 create table financial_statement_entries(id uuid primary key,account_id uuid,account_name text,source text,semantic text,external_id text,occurred_at timestamptz,signed_amount numeric,transaction_type text,original_payload jsonb,collected_at timestamptz);
 create table venda(id uuid primary key,order_id text,marketplace text,raw_data jsonb);
 create table marketplace_payment_finance(account_id uuid,payment_id text,sale_id uuid,order_id_official text,net_received_amount numeric,observed_at timestamptz,currency text,status text,current_snapshot jsonb,effective_release_at timestamptz,predicted_release_at timestamptz,transaction_amount_refunded numeric);`);
 await db.exec(sql);
 const cat=(await db.query("insert into finance_expense_categories(name) values('Embalagens') returning id")).rows[0].id;
 const saved=(await db.query("select save_finance_expense(null,$1,'',10001,3,true,'2027-01-31',null) id",[cat])).rows[0].id;
 const rows=(await db.query('select amount_cents,due_date::text from finance_expense_entries order by installment')).rows;
 assert.deepEqual(rows.map(r=>Number(r.amount_cents)),[3334,3334,3333]);assert.deepEqual(rows.map(r=>r.due_date),['2027-01-31','2027-02-28','2027-03-31']);
 const version=(await db.query('select updated_at::text from finance_expenses where id=$1',[saved])).rows[0].updated_at;
 await db.query('select delete_finance_expense($1,2,$2)',[saved,version]);assert.equal((await db.query('select count(*) n from finance_expense_entries')).rows[0].n,2);
 await assert.rejects(db.query('select delete_finance_expense($1,null,$2)',[saved,version]));
 const next=(await db.query('select updated_at::text from finance_expenses where id=$1',[saved])).rows[0].updated_at;
 await db.query('select save_finance_expense($1,$2,\'\',100,12,false,\'2027-01-01\',$3)',[saved,cat,next]);assert.equal(Number((await db.query('select sum(amount_cents) n from finance_expense_entries')).rows[0].n),1200);
 const account='00000000-0000-0000-0000-000000000001',old='00000000-0000-0000-0000-000000000002',fresh='00000000-0000-0000-0000-000000000003';
 await db.query("insert into venda values(gen_random_uuid(),'123','mercado_livre',jsonb_build_object('marketplace_account_id',$1::text))",[account]);
 for(const [id,amount] of [[old,10],[fresh,20]])await db.query("insert into financial_statement_entries values($1,$2,'ML-ED','mp_settlement_report','account_transaction','x','2026-12-08T12:00:00Z',$3,'SETTLEMENT','{\"ORDER_ID\":\"123\"}','2026-12-09T12:00:00Z')",[id,account,amount]);
 for(const [id,dated] of [[old,'2026-12-10'],[fresh,'2026-12-11']])await db.query("insert into financial_import_runs values(gen_random_uuid(),'2026-12-01','2026-12-10',$1,'complete',$2)",[dated,JSON.stringify({accounts:[{account:'ML-ED',sources:[{source:'mp_settlement_report',status:'complete',selectedEntryIds:[id],selectedReport:{date_created:dated}}]}]})]);
 const statement=(await db.query("select * from finance_statement('2026-12-01','2026-12-31')")).rows;assert.equal(statement.length,1);assert.equal(statement[0].id,fresh);assert.equal(statement[0].sale_code,'123');
 await db.exec('set role authenticated');await assert.rejects(db.query('select * from finance_expenses'));await assert.rejects(db.query("select * from finance_statement('2026-12-01','2026-12-31')"));
 }finally{await db.close();}
});
