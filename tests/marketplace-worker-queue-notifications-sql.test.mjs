import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

test('queue signals are scoped, transactional and emitted only when work becomes due', async () => {
  assert.ok(process.env.PGLITE_MODULE, 'Run with scripts/smart-test-runner.mjs');
  const { PGlite } = await import(pathToFileURL(process.env.PGLITE_MODULE).href);
  const db = new PGlite();
  const signals = [];
  const incoming = 'marketplace_worker_incoming';
  const outgoing = 'marketplace_worker_outgoing';

  try {
    await db.exec(`
      create role producer;
      create table marketplace_activities (status text, next_attempt_at timestamptz, note text);
      create table outgoing_marketplace_activities (like marketplace_activities);
      grant insert, select, update on marketplace_activities, outgoing_marketplace_activities to producer;
    `);
    await db.exec(readFileSync('supabase/migrations/20261218030142_marketplace_worker_queue_notifications.sql', 'utf8'));
    for (const channel of [incoming, outgoing]) {
      await db.listen(channel, (payload) => signals.push([channel, payload]));
    }
    await db.exec('set role producer');

    async function expectSignals(sql, expected) {
      signals.length = 0;
      await db.exec(sql);
      assert.deepEqual(signals, expected.map((channel) => [channel, '']));
    }
    await expectSignals(`
      begin;
      insert into marketplace_activities values ('queued', now()), ('queued', now());
      insert into outgoing_marketplace_activities values ('retry', now());
      commit;
    `, [incoming, outgoing]);
    await expectSignals("begin; insert into marketplace_activities values ('queued', now()); rollback;", []);
    await expectSignals(`
      update marketplace_activities set note = 'metadata';
      update marketplace_activities set status = 'queued';
      update marketplace_activities set status = 'processing';
      update marketplace_activities set status = 'retry', next_attempt_at = now() + interval '1 minute';
      update outgoing_marketplace_activities set status = 'completed';
    `, []);
    await expectSignals('update marketplace_activities set next_attempt_at = now();', [incoming]);
    await expectSignals("update outgoing_marketplace_activities set status = 'retry', next_attempt_at = now();", [outgoing]);
  } finally {
    await db.close();
  }
});
test('future queue deadlines signal once and are recovered without exposing records',async()=>{
 const {PGlite}=await import(pathToFileURL(process.env.PGLITE_MODULE).href);
 const db=new PGlite(),signals=[];
 try{
  await db.exec(`create role anon;create role authenticated;create role service_role;create role producer;
    create table marketplace_activities(id uuid primary key default gen_random_uuid(),status text,next_attempt_at timestamptz,note text,event_type text,raw_payload jsonb,received_at timestamptz default now(),processed_at timestamptz);
    create table outgoing_marketplace_activities(like marketplace_activities including defaults);
    create table marketplace_activity_history(activity_id uuid,stage text,details jsonb,created_at timestamptz default now());
    grant select,insert,update on marketplace_activities,outgoing_marketplace_activities to producer;
    grant select on marketplace_activities,outgoing_marketplace_activities,marketplace_activity_history to service_role;`);
  await db.exec(readFileSync('supabase/migrations/20261218030142_marketplace_worker_queue_notifications.sql','utf8'));
  await db.exec(readFileSync('supabase/migrations/20261228163124_marketplace_worker_retry_deadlines.sql','utf8'));
  await db.exec(readFileSync('supabase/migrations/20261228173513_finance_status_index_recovery.sql','utf8'));
  const incoming='marketplace_worker_incoming',outgoing='marketplace_worker_outgoing';
  for(const channel of [incoming,outgoing])await db.listen(channel,payload=>signals.push([channel,payload]));
  const exec=async(sql,expected)=>{signals.length=0;await db.exec(sql);assert.deepEqual(signals,expected.map(c=>[c,'']));};
  await db.exec('set role producer');
  await exec("insert into marketplace_activities(status,next_attempt_at,event_type,raw_payload) values('retry',now()+interval '5 minutes','financial_refresh','{\"accounts\":[\"ML-ED\"]}')",[incoming]);
  await exec("insert into outgoing_marketplace_activities(status,next_attempt_at) values('queued',now()+interval '3 minutes')",[outgoing]);
  await exec("update marketplace_activities set note='a';update marketplace_activities set status='retry';update marketplace_activities set next_attempt_at=next_attempt_at;",[]);
  await exec("update marketplace_activities set next_attempt_at=now()+interval '1 minute'",[incoming]);
  await exec("begin;update outgoing_marketplace_activities set next_attempt_at=now();rollback;",[]);
  await assert.rejects(db.query("select marketplace_queue_next_delay_ms('incoming')"));
  await db.exec('reset role;set role service_role');
  const delay=async queue=>(await db.query('select marketplace_queue_next_delay_ms($1) as ms',[queue])).rows[0].ms;
  assert.ok(Number(await delay('incoming'))>50_000&&Number(await delay('incoming'))<=60_000);
  assert.ok(Number(await delay('outgoing'))>170_000&&Number(await delay('outgoing'))<=180_000);
  await assert.rejects(delay('unknown'));
  const status=(await db.query('select finance_refresh_status(null) as s')).rows[0].s;
  assert.equal(status.status,'retry');assert.ok(Date.parse(status.nextAttemptAt)>Date.parse(status.checkedAt));assert.deepEqual(status.accounts,['ML-ED']);
  // The predicates and ordering used by the compact status query can use the
  // partial indexes without scanning unrelated webhook/history records.
  await db.exec('set enable_seqscan=off');
  const activityPlan=await db.query("explain (format json) select id from marketplace_activities where event_type='financial_refresh' order by (status in ('queued','retry','processing')) desc,received_at desc,id desc limit 1");
  assert.match(JSON.stringify(activityPlan.rows),/idx_marketplace_financial_refresh_status/);
  const historyPlan=await db.query("explain (format json) select details from marketplace_activity_history where activity_id=$1 and stage='financial_refresh_chunk'",[status.id]);
  assert.match(JSON.stringify(historyPlan.rows),/idx_marketplace_financial_refresh_history/);
  await db.exec('reset enable_seqscan');
  await db.exec('reset role;set role producer');
  await exec("update marketplace_activities set next_attempt_at=now()-interval '1 second'",[incoming]);
  await exec("update outgoing_marketplace_activities set status='completed'",[]);
  await db.exec('reset role;set role service_role');
  assert.equal(Number(await delay('incoming')),0);assert.equal(await delay('outgoing'),null);
  await db.exec('reset role');
  const grants=(await db.query("select has_function_privilege('anon','marketplace_queue_next_delay_ms(text)','execute') anon,has_function_privilege('authenticated','finance_refresh_status(uuid)','execute') auth,has_function_privilege('service_role','marketplace_queue_next_delay_ms(text)','execute') svc")).rows[0];
  assert.deepEqual(grants,{anon:false,auth:false,svc:true});
 }finally{await db.close();}
});
