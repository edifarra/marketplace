import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { readFileSync,readdirSync } from 'node:fs';
import { resolve,dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const fixture=n=>readFileSync(resolve(root,'docs','retention-fixtures',n),'utf8');
const dir=resolve(root,'supabase','migrations');
const migration=n=>readFileSync(resolve(dir,n),'utf8');
const hash=x=>createHash('sha256').update(x,'utf8').digest('hex');
const url=process.env.RETENTION_TEST_DATABASE_URL;
const account='11111111-1111-4111-8111-111111111111';

test('real production table definitions and original message policy: coexistence, finance and archive confirmation',async()=>{
  assert.ok(url,'missing isolated local database URL');
  const u=new URL(url);
  assert.equal(u.hostname,'127.0.0.1');
  assert.equal(u.port,'55432');
  assert.equal(u.pathname,'/marketplace_retention_test');
  assert.equal(u.username,'gmud_test');
  assert.equal(u.search,'');
  const db=new pg.Client({connectionString:url,connectionTimeoutMillis:5000});
  await db.connect();
  const q=async(s,p=[]) => (await db.query(s,p)).rows;
  const v=async(s,p=[]) => Object.values((await q(s,p))[0])[0];
  try {
    await db.query('SELECT pg_advisory_lock(31764,11029)');
    assert.equal(await v('SELECT current_database()'),'marketplace_retention_test');
    assert.equal(await v('SELECT current_user'),'gmud_test');
    assert.equal(Math.floor(Number(await v("SELECT current_setting('server_version_num')"))/10000),17);
    assert.equal(await v("SELECT count(*)::int FROM pg_tables WHERE schemaname='public'"),0);
    assert.equal(await v("SELECT count(*)::int FROM pg_namespace WHERE nspname IN ('private','cron')"),0);
    assert.equal(await v("SELECT count(*)::int FROM pg_roles WHERE rolname IN ('marketplace_retention_archive','anon','authenticated','service_role')"),0);
    await db.query('BEGIN');
    await db.query(fixture('retention-real-schema.sql'));
    await db.query(migration('20261221212244_marketplace_operational_retention_7d.sql'));
    await db.query(migration('20261222145351_retention_archive_vps.sql'));
    await db.query(fixture('retention-real-message-policy.sql'));
    await db.query(`
      INSERT INTO public.config_marketplace_accounts VALUES ('${account}');
      INSERT INTO public.venda(marketplace,order_id,data_venda,valor_produtos,valor_liquido,inventory_reserved,physical_stock_deducted)
      VALUES ('mercado_livre','TEST-OLD',now()-interval '40 days',100,83,false,true),
             ('mercado_livre','TEST-RECENT',now()-interval '5 days',88,70,true,false);
      INSERT INTO public.venda_item(venda_id,order_id,sku) SELECT id,order_id,'TEST-SKU' FROM public.venda;
      INSERT INTO public.venda_financeiro_identificadores(venda_id,marketplace_account_id,identifier_type,identifier_value,source)
        SELECT id,'${account}','ORDER_ID',order_id,'fixture' FROM public.venda;

      INSERT INTO public.marketplace_conversations(marketplace,marketplace_account_id,external_conversation_id,conversation_type,external_status,status,requires_response,unread,order_id,last_incoming_at,last_outgoing_at,last_message_at,created_at)
      VALUES
        ('mercado_livre','${account}','claim:eligible','claim','closed','closed',false,false,'TEST-OLD',now()-interval '42 days',now()-interval '40 days',now()-interval '40 days',now()-interval '45 days'),
        ('mercado_livre','${account}','pending','question','UNANSWERED','pending',true,true,NULL,now()-interval '12 days',NULL,now()-interval '12 days',now()-interval '12 days'),
        ('mercado_livre','${account}','linked-recent','post_sale','active','answered',false,false,'TEST-RECENT',now()-interval '12 days',now()-interval '11 days',now()-interval '11 days',now()-interval '12 days'),
        ('shopee','${account}','read-old','chat','normal','pending',true,false,NULL,now()-interval '9 days',NULL,now()-interval '9 days',now()-interval '9 days');
      INSERT INTO public.marketplace_conversation_messages(conversation_id,external_message_id,direction,sent_at,status)
        SELECT id,'100','incoming',last_incoming_at,'received' FROM public.marketplace_conversations;
      INSERT INTO public.marketplace_conversation_messages(conversation_id,external_message_id,direction,sent_at,status)
        SELECT id,'101','outgoing',last_outgoing_at,'sent' FROM public.marketplace_conversations WHERE last_outgoing_at IS NOT NULL;

      INSERT INTO public.marketplace_cases(marketplace,marketplace_account_id,case_type,external_case_id,conversation_id,venda_id,order_id,status,needs_action,official_updated_at,created_at,updated_at,snapshot_order_at,content,reverse_logistics)
        SELECT 'mercado_livre','${account}','claim',k,
          CASE WHEN k='eligible' THEN (SELECT id FROM public.marketplace_conversations WHERE external_conversation_id='claim:eligible') END,
          CASE WHEN k='eligible' THEN (SELECT id FROM public.venda WHERE order_id='TEST-OLD') END,
          CASE WHEN k='eligible' THEN 'TEST-OLD' END,
          status,needs,
          CASE WHEN k='no-date' THEN NULL ELSE now()-interval '35 days' END,
          now()-interval '45 days',
          CASE WHEN k='recent-case' THEN now()-interval '1 day' ELSE now()-interval '35 days' END,
          now()-interval '35 days','{"refund_amount":17.25}','{"return_cost":3.25}'
        FROM (VALUES('eligible','closed',false),('open','opened',false),('needs','closed',true),
          ('no-date','closed',false),('recent-case','closed',false),('lease','closed',false),
          ('pending-action','closed',false),('evidence','closed',false)) v(k,status,needs);
      INSERT INTO public.marketplace_case_observations(case_id,source_key,source,observed_at,order_at,state,snapshot)
        SELECT c.id,c.external_case_id||':'||t.label,'ml:claim_detail',now()-t.age,now()-t.age,'{"status":"closed"}',
          '{"current_actions":[{"code":"example"}],"refund_amount":17.25,"return_milestones":[{"kind":"return"}],"return_cost":3.25}'
        FROM public.marketplace_cases c CROSS JOIN (VALUES ('old',interval '45 days'),('latest',interval '35 days')) t(label,age);
      INSERT INTO public.marketplace_case_actions(case_id,observation_id,ordinal,action_code,observed_at,capabilities)
        SELECT case_id,id,0,'example',observed_at,'{"test":true}' FROM public.marketplace_case_observations;
      INSERT INTO public.marketplace_case_deadlines(case_id,observation_id,ordinal,purpose,responsible,value,precision,source,validity,metadata)
        SELECT case_id,id,0,'reply','seller','2026-01-01','date','example','valid','{}' FROM public.marketplace_case_observations;
      INSERT INTO public.marketplace_case_evidence(case_id,observation_id,ordinal,media_type,reference)
        SELECT case_id,id,0,'attachment','TEST-FILE' FROM public.marketplace_case_observations WHERE source_key='evidence:old';
      UPDATE public.marketplace_case_sync_control SET lease_until=now()+interval '1 day' WHERE case_id=(SELECT id FROM public.marketplace_cases WHERE external_case_id='lease');
      INSERT INTO public.outgoing_marketplace_activities(destination,activity_type,sku,queue_position,status,remote_execution_state,source_type,source_id)
       SELECT 'mercado_livre','claim_action','TEST-SKU',1,'processing','uncertain','marketplace_case',id::text FROM public.marketplace_cases WHERE external_case_id='pending-action';

      INSERT INTO public.marketplace_activities(marketplace,event_type,external_event_id,venda_id,status,raw_payload,received_at,processed_at,locked_at,processing_error)
      SELECT mp,topic,k,CASE WHEN sale THEN (SELECT id FROM public.venda WHERE order_id='TEST-OLD') END,status,'{"test":"complete original"}',
        now()-interval '10 days',now()-interval '9 days',
        CASE WHEN k='normal' THEN NULL WHEN k='later-lock' THEN now()-interval '8 days' ELSE now()-interval '10 days' END,
        CASE WHEN k='error' THEN 'error' END
      FROM (VALUES('mercado_livre','items','normal',false,'processed'),('mercado_livre','orders_v2','ml-stale',true,'processed'),
        ('shopee','3','sp-stale',true,'processed'),('mercado_livre','payments','payment',true,'processed'),
        ('mercado_livre','orders_v2','no-sale',false,'processed'),('mercado_livre','shipments','later-lock',true,'processed'),
        ('shopee','4','pending',true,'processing'),('shopee','3','recent-history',true,'processed'),('mercado_livre','orders_v2','error',true,'processed')) v(mp,topic,k,sale,status);
      INSERT INTO public.marketplace_activity_history(activity_id,stage,status,created_at)
        SELECT id,'example','success',CASE WHEN external_event_id='recent-history' THEN now()-interval '1 day' ELSE now()-interval '8 days' END FROM public.marketplace_activities;
    `);
    // No hash replacement: verify exactly the production view and function guards.
    await db.query('SET LOCAL search_path=pg_catalog');
    assert.equal(await v("SELECT md5(pg_get_viewdef('private.retention_incoming_7d'::regclass,true))"),'7d8a5f423d4524aa3927b6160bc42c86');
    assert.equal(await v("SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid='private.run_operational_retention_7d_before_archive(integer)'::regprocedure"),'dab08162aed6841ddcfb59aaabb9d9c8');
    const names=readdirSync(dir).filter(n=>n.endsWith('_retention_operational_case_history_30d.sql'));
    assert.equal(names.length,1);
    await db.query(migration(names[0]).split('-- GMUD_ACTIVATION_AFTER_HOMOLOGATION')[0]);
    assert.equal(await v('SELECT count(*)::int FROM private.retention_case_history_30d'),1);
    assert.equal(await v('SELECT count(*)::int FROM private.retention_incoming_7d'),1);
    assert.equal(await v('SELECT count(*)::int FROM private.retention_message_candidates WHERE eligible'),2);
    await db.query(fixture('retention-operational-case-history-activation.sql'));
    const saleBefore=await v("SELECT jsonb_agg(to_jsonb(v) ORDER BY id) FROM public.venda v");
    const itemsBefore=await v("SELECT jsonb_agg(to_jsonb(v) ORDER BY id) FROM public.venda_item v");
    const financeBefore=await v("SELECT jsonb_agg(to_jsonb(v) ORDER BY id) FROM public.venda_financeiro_identificadores v");
    const run=async(key)=>{
      await db.query("SET LOCAL ROLE marketplace_retention_archive");
      const meta=await v("SELECT private.retention_archive_run($1,100)",[key]);
      const captured=await q("SELECT * FROM private.retention_archive_rows() ORDER BY seq");
      assert.equal(captured.length,meta.rows);
      for(const r of captured)assert.equal(hash(r.payload_json),r.payload_sha256);
      const computed=hash(captured.map(r=>`${r.seq}:${r.source_schema}.${r.source_table}:${r.key_column}:${r.source_key}:${r.operation}:${r.payload_sha256}`).join('\n'));
      assert.equal(computed,meta.manifest_sha256);
      await db.query('SAVEPOINT reject_ack');
      await assert.rejects(db.query('SELECT private.retention_archive_ack($1,$2,$3)',[meta.batch_id,meta.rows,'0'.repeat(64)]),/manifest mismatch/);
      await db.query('ROLLBACK TO SAVEPOINT reject_ack');
      await db.query('RESET ROLE');
      await db.query('SAVEPOINT require_ack');
      await assert.rejects(db.query('SET CONSTRAINTS ALL IMMEDIATE'),/not acknowledged/);
      await db.query('ROLLBACK TO SAVEPOINT require_ack');
      await db.query('SET LOCAL ROLE marketplace_retention_archive');
      assert.equal((await v('SELECT private.retention_archive_ack($1,$2,$3)',[meta.batch_id,meta.rows,meta.manifest_sha256])).acknowledged,true);
      await db.query('RESET ROLE');
      await db.query('SET CONSTRAINTS ALL IMMEDIATE');
      await db.query('SET CONSTRAINTS ALL DEFERRED');
      await db.query('DROP TABLE pg_temp.marketplace_retention_capture');
      return {meta,captured};
    };
    const op=await run('operational_7d');
    assert.equal(op.meta.result.incoming_receipts,3);
    assert.equal(op.meta.result.incoming_stale_locks_cleared,2);
    assert.equal(await v("SELECT count(*)::int FROM public.marketplace_activities WHERE retention_compacted_at IS NOT NULL AND locked_at IS NULL"),3);
    assert.equal(await v("SELECT count(*)::int FROM public.marketplace_activities WHERE retention_compacted_at IS NULL"),6);

    // Existing message batch takes priority and captures FK SET NULL before case
    // history starts. The next batch must use the unmodified actual policy.
    const messages=await run('retention_messages_7_30d');
    assert.equal(messages.meta.result.conversations,2);
    assert.equal(messages.meta.result.messages,3);
    assert.equal(messages.meta.result.case_links_archived,1);
    assert.equal(messages.meta.result.case_history_observations,undefined);
    assert.equal(await v("SELECT count(*)::int FROM public.marketplace_conversations WHERE external_conversation_id IN ('pending','linked-recent')"),2);
    assert.equal(await v("SELECT count(*)::int FROM public.marketplace_cases WHERE external_case_id='eligible' AND conversation_id IS NULL"),1);
    assert.equal(await v("SELECT count(*)::int FROM public.marketplace_case_observations WHERE retention_compacted_at IS NOT NULL"),0);
    const history=await run('retention_messages_7_30d');
    assert.equal(history.meta.result.conversations,0);
    assert.equal(history.meta.result.case_history_observations,1);
    assert.equal(history.meta.result.case_history_actions,1);
    assert.equal(history.meta.result.case_history_deadlines,1);
    assert.equal(history.captured.length,3);
    const old=JSON.parse(history.captured.find(r=>r.source_table==='marketplace_case_observations').payload_json);
    assert.equal(old.source_key,'eligible:old'); assert.ok(old.snapshot.current_actions);
    const current=await v("SELECT snapshot FROM public.marketplace_case_observations WHERE source_key='eligible:old'");
    assert.equal(current.current_actions,undefined);
    assert.equal(current.refund_amount,old.snapshot.refund_amount);
    assert.deepEqual(current.return_milestones,old.snapshot.return_milestones);
    assert.equal(await v("SELECT count(*)::int FROM public.marketplace_case_observations WHERE retention_compacted_at IS NOT NULL"),1);
    assert.equal(await v("SELECT count(*)::int FROM public.marketplace_case_actions"),15);
    assert.equal(await v("SELECT count(*)::int FROM public.marketplace_case_deadlines"),15);
    assert.equal(await v("SELECT count(*)::int FROM public.marketplace_cases WHERE content->>'refund_amount'='17.25' AND reverse_logistics->>'return_cost'='3.25'"),8);
    assert.equal((await run('retention_messages_7_30d')).meta.rows,0);
    assert.equal((await run('operational_7d')).meta.rows,0);
    assert.deepEqual(await v("SELECT jsonb_agg(to_jsonb(v) ORDER BY id) FROM public.venda v"),saleBefore);
    assert.deepEqual(await v("SELECT jsonb_agg(to_jsonb(v) ORDER BY id) FROM public.venda_item v"),itemsBefore);
    assert.deepEqual(await v("SELECT jsonb_agg(to_jsonb(v) ORDER BY id) FROM public.venda_financeiro_identificadores v"),financeBefore);
    console.log('REAL_SCHEMA_OK: exact baseline hashes, real message policy, real archive role, FK cascade, protected cases, untouched sales and financial identifiers');
  } finally {
    await db.query('ROLLBACK').catch(()=>{});
    await db.end();
  }
});
