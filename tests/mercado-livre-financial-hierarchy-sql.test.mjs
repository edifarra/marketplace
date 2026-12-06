import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import test from "node:test";

const account = "11111111-1111-4111-8111-111111111111";
const otherAccount = "22222222-2222-4222-8222-222222222222";
const sale = "33333333-3333-4333-8333-333333333333";
const otherSale = "44444444-4444-4444-8444-444444444444";
const now = "2026-11-23T12:00:00Z";
const ids = (...entries) => entries.map(([identifierType, identifierValue]) => ({ identifierType, identifierValue }));

async function setup() {
  const { PGlite } = await import(pathToFileURL(process.env.PGLITE_MODULE).href);
  const db = new PGlite();
  await db.exec(`create role anon; create role authenticated; create role service_role;
    create table config_marketplace_accounts(id uuid primary key, marketplace text not null, seller_id text, account_id text);
    create table marketplace_activities(
      id uuid primary key default gen_random_uuid(), marketplace text not null, event_type text,
      raw_payload jsonb not null default '{}', status text not null, processing_error text,
      processed_at timestamptz, processing_started_at timestamptz, locked_at timestamptz,
      attempt_count integer not null default 0, next_attempt_at timestamptz not null default now(),
      received_at timestamptz not null default now()
    );
    create table venda(id uuid primary key, marketplace text not null, order_id text not null, raw_data jsonb not null default '{}',
      valor_liquido numeric(12,2) not null default 0, data_pagamento timestamptz, data_liberacao timestamptz, updated_at timestamptz);
    create table financial_statement_entries(id uuid primary key, account_id uuid, source text, semantic text, external_id text,
      payload_sha256 text, occurred_at timestamptz, unique(account_id,source,semantic,external_id,payload_sha256));
    insert into config_marketplace_accounts values
      ('${account}','mercado_livre','seller-ed','seller-ed'),('${otherAccount}','mercado_livre','seller-gi','seller-gi');
    insert into venda(id,marketplace,order_id,raw_data,valor_liquido,data_pagamento,data_liberacao) values
      ('${sale}','mercado_livre','order-1','{"marketplace_account_id":"${account}"}',14.43,'2026-11-20T12:00:00Z',null),
      ('${otherSale}','mercado_livre','order-2','{"marketplace_account_id":"${account}"}',15.79,null,null);`);
  await db.exec(readFileSync("supabase/migrations/20261123170000_create_sale_financial_identifiers.sql", "utf8"));
  await db.exec(readFileSync("supabase/migrations/20261123190000_separate_sale_and_payment_finance.sql", "utf8"));
  await db.exec(readFileSync("supabase/migrations/20261201100000_reconcile_unlinked_mercado_livre_payments.sql", "utf8"));
  await db.exec(readFileSync("supabase/migrations/20261206220629_financial_identifier_hierarchy.sql", "utf8"));
  return db;
}

const observation = (id, overrides = {}) => ({
  id, status: "approved", currency_id: "BRL", observed_at: now, api_updated_at: now,
  date_approved: "2026-11-20T12:00:00Z", money_release_status: "pending",
  money_release_date: "2026-11-30T12:00:00Z", transaction_amount: 20,
  transaction_amount_refunded: 0, net_received_amount: 14.43, shipping_amount: 3.5,
  source_id: `source-${id}`, operation_id: `operation-${id}`, ...overrides
});
const capture = (orderId = "order-1", identifiers = ids(["ORDER_ID", orderId])) => ({
  official_order: { id: orderId, currency_id: "BRL", seller_id: "seller-ed" },
  order_identifiers: identifiers,
  original_references: { resource: `/collections/payment-${orderId}`, notification_payment_id: `payment-${orderId}` }
});
async function persist(db, { orderId = "order-1", accountId = account, seller = "seller-ed", payments = [observation(`payment-${orderId}`)], identifiers = ids(["ORDER_ID", orderId]), expected = payments.map(p => p.id), refs } = {}) {
  const result = await db.query(`select public.persist_mercado_livre_payment_finance(
    $1::uuid,$2::text,$3::text,$4::jsonb,$5::jsonb,$6::jsonb,$7::boolean,$8::text) as result`, [
    accountId, seller, orderId, JSON.stringify(expected), JSON.stringify(payments),
    JSON.stringify({ ...capture(orderId, identifiers), ...(refs ? { original_references: refs } : {}) }), true, "activity"
  ]);
  return result.rows[0].result;
}

const shared = ids(["PACK_ID","pack-shared"],["SHIPPING_ID","shipping-shared"]);
const associate = (db, id, identifiers) => db.query("select persist_sale_financial_identifiers($1,$2,$3,$4)", [id, account, "orders", JSON.stringify(identifiers)]);
const readPending = async (db, orderId) => (await db.query("select read_pending_mercado_livre_payment_reconciliation($1,$2) as result", [account,orderId])).rows[0].result;
const claim = async (db, orderId, owner) => (await db.query("select claim_mercado_livre_payment_reconciliation($1,$2,$3) as result", [account,orderId,owner])).rows[0].result;
const finish = async (db, orderId, owner) => (await db.query("select finish_mercado_livre_payment_reconciliation($1,$2,$3,true,null) as result", [account,orderId,owner])).rows[0].result;
test("three orders sharing pack and shipping are linked only to their exact individual sale", async () => {
  const db=await setup();
  const third="88888888-8888-4888-8888-888888888888";
  try {
    await db.query("insert into venda(id,marketplace,order_id,raw_data,valor_liquido) values($1,'mercado_livre','order-3',$2::jsonb,9.99)", [third,JSON.stringify({marketplace_account_id:account})]);
    const rows=[[sale,"order-1","p1"],[otherSale,"order-2","p2"],[third,"order-3","p3"]];
    for(const [id,order,pay] of rows) await associate(db,id,[...ids(["ORDER_ID",order],["PAYMENT_ID",pay]),...shared]);
    const before=(await db.query("select * from venda order by id")).rows;
    for(const [id,order,pay] of rows){
      const result=await persist(db,{orderId:order,payments:[observation(pay)],identifiers:[...ids(["ORDER_ID",order],["PAYMENT_ID",pay]),...shared]});
      assert.equal(result.sale_id,id);
      assert.equal((await persist(db,{orderId:order,payments:[observation(pay)],identifiers:[...ids(["ORDER_ID",order],["PAYMENT_ID",pay]),...shared]})).sale_id,id);
    }
    assert.deepEqual((await db.query("select * from venda order by id")).rows,before);
    assert.equal((await db.query("select count(*)::int n from marketplace_payment_finance")).rows[0].n,3);
    assert.equal((await db.query("select count(*)::int n from marketplace_payment_finance_history")).rows[0].n,3);
    assert.equal((await db.query("select count(*)::int n from venda_financeiro_identificadores where identifier_type='PAYMENT_ID'")).rows[0].n,3);
  } finally {await db.close();}
});
test("strong conflict blocks link despite an exact order; auxiliary identifiers alone never link", async()=>{
 const db=await setup();try{
   await associate(db,otherSale,[...ids(["PAYMENT_ID","conflict"]),...shared]);
   assert.equal((await persist(db,{payments:[observation("conflict")],identifiers:ids(["ORDER_ID","order-1"],["PAYMENT_ID","conflict"])})).sale_id,null);
   assert.equal((await persist(db,{orderId:"missing-order",payments:[observation("missing-payment")],identifiers:[...ids(["ORDER_ID","missing-order"]),...shared]})).sale_id,null);
   await associate(db,otherSale,ids(["ORDER_ID","wrong-alias"],["PAYMENT_ID","wrong-alias-pay"]));
   assert.equal((await persist(db,{orderId:"wrong-alias",payments:[observation("wrong-alias-pay")]})).sale_id,null);
   assert.equal((await db.query("select count(*)::int n from venda_financeiro_identificadores where venda_id=$1 and identifier_value='conflict'",[sale])).rows[0].n,0);
 }finally{await db.close();}
});
test("unexpected payment identifiers and duplicate observations roll back atomically",async()=>{
 const db=await setup();try{
   await assert.rejects(persist(db,{payments:[observation("p1")],identifiers:ids(["ORDER_ID","order-1"],["PAYMENT_ID","p2"])}));
   await assert.rejects(persist(db,{payments:[observation("p1"),observation("p1")],expected:["p1"]}));
   assert.equal((await db.query("select count(*)::int n from marketplace_payment_finance")).rows[0].n,0);
 }finally{await db.close();}
});
test("an existing payment cannot be moved to a different order or sale",async()=>{
 const db=await setup();try{
   await persist(db,{payments:[observation("p1")]});
   await assert.rejects(persist(db,{orderId:"order-2",payments:[observation("p1")]}));
   const row=(await db.query("select sale_id,order_id_official from marketplace_payment_finance where payment_id='p1'")).rows[0];
   assert.deepEqual(row,{sale_id:sale,order_id_official:"order-1"});
 }finally{await db.close();}
});
test("missing sale remains pending; claim is not completed until the exact sale is linked",async()=>{
 const db=await setup();try{
   const order="late-order",pay="late-pay",late="99999999-9999-4999-8999-999999999999";
   assert.deepEqual(await readPending(db,order),[]);
   await persist(db,{orderId:order,payments:[observation(pay)]});
   assert.equal((await readPending(db,order)).length,1);
   assert.equal((await claim(db,order,"a")).claimed,true);
   assert.equal((await finish(db,order,"a")).status,"failed");
   await db.query("insert into venda(id,marketplace,order_id,raw_data,valor_liquido) values($1,'mercado_livre',$2,$3::jsonb,0)",[late,order,JSON.stringify({marketplace_account_id:account})]);
   assert.equal((await claim(db,order,"b")).claimed,true);
   assert.equal((await persist(db,{orderId:order,payments:[observation(pay)]})).sale_id,late);
   assert.deepEqual(await readPending(db,order),[]);
   assert.equal((await finish(db,order,"b")).status,"completed");
   assert.equal((await claim(db,order,"c")).claimed,false);
 }finally{await db.close();}
});
test("a formerly completed order may be reclaimed only when a new pending payment exists",async()=>{
 const db=await setup();try{
   const order="old-completed";
   assert.equal((await claim(db,order,"a")).claimed,true);
   assert.equal((await finish(db,order,"a")).status,"completed");
   assert.equal((await claim(db,order,"b")).claimed,false);
   await persist(db,{orderId:order,payments:[observation("new-pending")]});
   assert.equal((await claim(db,order,"c")).claimed,true);
   assert.equal((await claim(db,order,"d")).claimed,false);
 }finally{await db.close();}
});
test("cancelled and fully refunded orphan orders never create a commercial sale",async()=>{
 const db=await setup();try{
   const before=(await db.query("select count(*)::int n from venda")).rows[0].n;
   const cancelled=await persist(db,{orderId:"cancelled-orphan",payments:[observation("cancelled-payment",{status:"cancelled",transaction_amount_refunded:20})]});
   const refunded=await persist(db,{orderId:"refunded-orphan",payments:[observation("refunded-payment",{status:"refunded",transaction_amount_refunded:20})]});
   assert.equal(cancelled.sale_id,null);
   assert.equal(refunded.sale_id,null);
   assert.equal((await db.query("select count(*)::int n from venda")).rows[0].n,before);
   assert.equal((await db.query("select count(*)::int n from marketplace_payment_finance where sale_id is null and status in ('cancelled','refunded')")).rows[0].n,2);
 }finally{await db.close();}
});
test("pending read RPC is restricted to the service role",async()=>{
 const db=await setup();try{
   for(const role of ["anon","authenticated","service_role"]){
     const allowed=(await db.query("select has_function_privilege($1,'read_pending_mercado_livre_payment_reconciliation(uuid,text)','execute') allowed",[role])).rows[0].allowed;
     assert.equal(allowed,role==="service_role");
   }
 }finally{await db.close();}
});
