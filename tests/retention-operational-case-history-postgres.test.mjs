import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { readFileSync,readdirSync } from "node:fs";
import { resolve,dirname } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const url=process.env.RETENTION_TEST_DATABASE_URL;
const root=resolve(dirname(fileURLToPath(import.meta.url)),"..");
const dir=resolve(root,"supabase","migrations");
const read=(n)=>readFileSync(resolve(dir,n),"utf8");
const preparation=()=>read(readdirSync(dir).filter(n=>n.endsWith("_retention_operational_case_history_30d.sql")).sort().at(-1)).split("-- GMUD_ACTIVATION_AFTER_HOMOLOGATION")[0];
const activation=()=>readFileSync(resolve(root,"docs","retention-fixtures","retention-operational-case-history-activation.sql"),"utf8");
const hash=x=>createHash("sha256").update(x,"utf8").digest("hex");

// Uses real baseline operational+archive migrations, a synthetic message phase
// (that phase is unchanged by the GMUD), and only fictional fixture records.
// All schema/data changes are rolled back. Never connect to production.
test("isolated PostgreSQL 17: bounded stale repair, protected records, case snapshots, archive manifest and rollback guard", {skip:!url},async()=>{
  const u=new URL(url);
  assert.ok(["localhost","127.0.0.1","[::1]"].includes(u.hostname),"local isolated PostgreSQL only");
  assert.equal(u.pathname,"/marketplace_retention_test");
  assert.ok(!u.searchParams.has("host")&&!u.searchParams.has("hostaddr"),"no alternate host");
  const db=new pg.Client({connectionString:url,connectionTimeoutMillis:5000});
  await db.connect();
  const rows=async(q,p=[]) => (await db.query(q,p)).rows;
  const scalar=async(q,p=[]) => Object.values((await rows(q,p))[0])[0];
  try {
    await db.query('SELECT pg_advisory_lock(31764,11029)');
    const info=(await rows(`SELECT current_database() AS db,current_setting('server_version_num')::int AS version,
      (SELECT count(*) FROM pg_tables WHERE schemaname='public') AS public_tables,
      (SELECT count(*) FROM pg_namespace WHERE nspname IN ('private','cron')) AS protected_schemas,
      (SELECT count(*) FROM pg_roles WHERE rolname='marketplace_retention_archive') AS existing_role,
      (SELECT sum(pg_database_size(datname)) FROM pg_database) AS bytes`))[0];
    assert.equal(info.db,"marketplace_retention_test"); assert.equal(Math.floor(info.version/10000),17);
    assert.equal(Number(info.public_tables),0); assert.equal(Number(info.protected_schemas),0);
    assert.equal(Number(info.existing_role),0,"use a disposable isolated cluster");
    assert.ok(Number(info.bytes)<490000000);
    await db.query("BEGIN");
    await db.query(`
      DO $$ BEGIN
        IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
        IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
        IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role; END IF;
      END $$;
      CREATE SCHEMA private; CREATE SCHEMA cron;
      CREATE TABLE cron.job(jobid bigint GENERATED ALWAYS AS IDENTITY,jobname text,schedule text,command text,active boolean);
      CREATE TABLE cron.job_run_details(runid bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,status text,end_time timestamptz);
      CREATE FUNCTION cron.schedule(job_name text,schedule text,command text) RETURNS bigint LANGUAGE sql AS $$ INSERT INTO cron.job(jobname,schedule,command,active) VALUES($1,$2,$3,true) RETURNING jobid $$;
      CREATE FUNCTION cron.alter_job(job_id bigint,active boolean) RETURNS void LANGUAGE sql AS $$ UPDATE cron.job SET active=$2 WHERE jobid=$1 $$;
      CREATE TABLE public.marketplace_activities(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), marketplace text, event_type text, external_event_id text UNIQUE, order_id text,
        venda_id uuid, description text, status text, source_key text, raw_payload jsonb,
        processing_error text,next_attempt_at timestamptz,processed_at timestamptz,received_at timestamptz,locked_at timestamptz);
      CREATE TABLE public.marketplace_activity_history(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),activity_id uuid REFERENCES public.marketplace_activities(id),created_at timestamptz);
      CREATE TABLE public.outgoing_marketplace_activities(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),activity_type text,status text,processed_at timestamptz,created_at timestamptz,updated_at timestamptz,
        processing_error text,processing_started_at timestamptz,remote_execution_state text,photo_next_at timestamptz,photo_lease_at timestamptz,
        photo_confirmation jsonb,previous_data jsonb,requested_data jsonb,confirmed_data jsonb,deduplication_key text UNIQUE,source_id text);
      CREATE TABLE public.outgoing_marketplace_activity_history(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),activity_id uuid REFERENCES public.outgoing_marketplace_activities(id),created_at timestamptz);
      CREATE TABLE public.pipeline_runs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),stage text,status text,created_at timestamptz,finished_at timestamptz);
      CREATE TABLE public.pipeline_logs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),run_id uuid REFERENCES public.pipeline_runs(id) ON DELETE CASCADE,level text,payload jsonb,created_at timestamptz);
      CREATE TABLE public.venda(id uuid PRIMARY KEY); INSERT INTO public.venda VALUES(gen_random_uuid());
      CREATE TABLE public.marketplace_cases(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),label text UNIQUE,
        status text,needs_action boolean,official_updated_at timestamptz,updated_at timestamptz,snapshot_order_at timestamptz,finance_marker numeric);
      CREATE TABLE public.marketplace_case_observations(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),case_id uuid REFERENCES public.marketplace_cases(id),
        source_key text NOT NULL,source text NOT NULL,observed_at timestamptz NOT NULL,order_at timestamptz NOT NULL,state jsonb NOT NULL,snapshot jsonb NOT NULL,
        UNIQUE(case_id,source_key));
      CREATE TABLE public.marketplace_case_actions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),observation_id uuid REFERENCES public.marketplace_case_observations(id) ON DELETE CASCADE, payload jsonb);
      CREATE TABLE public.marketplace_case_deadlines(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),observation_id uuid REFERENCES public.marketplace_case_observations(id) ON DELETE CASCADE, value text);
      CREATE TABLE public.marketplace_case_evidence(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),observation_id uuid REFERENCES public.marketplace_case_observations(id) ON DELETE CASCADE);
      CREATE TABLE public.marketplace_case_sync_control(case_id uuid PRIMARY KEY REFERENCES public.marketplace_cases(id),lease_until timestamptz);
    `);
    await db.query(read("20261221212244_marketplace_operational_retention_7d.sql"));
    await db.query(read("20261222145351_retention_archive_vps.sql"));
    // Synthetic empty prior message phase; actual existing archive machinery is used.
    await db.query(`
      UPDATE private.retention_archive_config SET archive_required=true WHERE singleton;
      CREATE FUNCTION private.run_message_retention_7_30d(p_limit integer) RETURNS jsonb LANGUAGE sql SECURITY INVOKER AS $$
        SELECT jsonb_build_object('conversations',0,'messages',0,'case_links_archived',0)
      $$;
      INSERT INTO private.retention_archive_rules(rule_key,handler,enabled,batch_limit,max_batches)
      VALUES('retention_messages_7_30d','private.run_message_retention_7_30d(integer)'::regprocedure,true,100,40);
      INSERT INTO public.marketplace_activities(marketplace,event_type,external_event_id,venda_id,status,raw_payload,received_at,processed_at,locked_at,processing_error)
      SELECT mp,topic,k,CASE WHEN sale THEN (SELECT id FROM public.venda LIMIT 1) END,status,'{"original":"payload"}',
        now()-CASE WHEN k='recent-arrival' THEN interval '1 day' ELSE interval '10 days' END,
        now()-CASE WHEN k='recent-processed' THEN interval '1 day' ELSE interval '9 days' END,
        CASE WHEN k='normal' THEN NULL WHEN k='later-lock' THEN now()-interval '8 days' ELSE now()-interval '10 days' END,
        CASE WHEN k='error-flag' THEN 'old error' END
      FROM (VALUES
        ('mercado_livre','items','normal',false,'processed'),
        ('mercado_livre','orders_v2','stale-ml',true,'processed'),
        ('shopee','3','stale-sp',true,'processed'),
        ('mercado_livre','payments','payment',true,'processed'),
        ('mercado_livre','orders_v2','no-sale',false,'processed'),
        ('mercado_livre','shipments','later-lock',true,'processed'),
        ('shopee','4','pending',true,'processing'),
        ('shopee','3','recent-history',true,'processed'),
        ('mercado_livre','orders_v2','case-linked',true,'processed'),
        ('mercado_livre','orders_v2','error-flag',true,'processed'),
        ('mercado_livre','orders_v2','recent-processed',true,'processed'),
        ('mercado_livre','orders_v2','recent-arrival',true,'processed'),
        ('mercado_livre','items','non-sale-lock',false,'processed')
      ) v(mp,topic,k,sale,status);
      INSERT INTO public.marketplace_activity_history(activity_id,created_at)
      SELECT id,CASE WHEN external_event_id='recent-history' THEN now()-interval '1 day' ELSE now()-interval '8 days' END FROM public.marketplace_activities;
      INSERT INTO public.marketplace_cases(label,status,needs_action,official_updated_at,updated_at,snapshot_order_at,finance_marker)
      SELECT k, status, needs, CASE WHEN k='no-date' THEN NULL ELSE now()-interval '35 days' END,
        CASE WHEN k='recent-case' THEN now()-interval '1 day' ELSE now()-interval '35 days' END,
        now()-interval '35 days',12.50
      FROM (VALUES('eligible','closed',false),('open','opened',false),('needs','closed',true),
        ('unknown','closed',NULL::boolean),('no-date','closed',false),('recent-case','closed',false),
        ('lease','closed',false),('pending-action','closed',false),('evidence','closed',false),('case-provenance','closed',false)) v(k,status,needs);
      INSERT INTO public.marketplace_case_observations(case_id,source_key,source,observed_at,order_at,state,snapshot)
      SELECT c.id, c.label||':'||t.label, 'ml:claim_detail', now()-t.age,now()-t.age,'{"status":"closed"}',
        '{"current_actions":[{"code":"test"}],"refund_amount":12.50,"return_milestones":[{"kind":"return","at":"test"}],"return_cost":3}'
      FROM public.marketplace_cases c CROSS JOIN (VALUES('old',interval '45 days'),('latest',interval '35 days')) t(label,age);
      INSERT INTO public.marketplace_case_observations(case_id,source_key,source,observed_at,order_at,state,snapshot)
      SELECT c.id,a.id::text||':local','persisted_event',now()-interval '45 days',now()-interval '45 days','{}','{}'
      FROM public.marketplace_cases c CROSS JOIN public.marketplace_activities a
      WHERE c.label='case-provenance' AND a.external_event_id='case-linked';
      INSERT INTO public.marketplace_case_actions(observation_id,payload) SELECT id,'{"capabilities":"test"}' FROM public.marketplace_case_observations;
      INSERT INTO public.marketplace_case_deadlines(observation_id,value) SELECT id,'test' FROM public.marketplace_case_observations;
      INSERT INTO public.marketplace_case_evidence(observation_id) SELECT id FROM public.marketplace_case_observations WHERE source_key IN ('evidence:old','case-provenance:old');
      INSERT INTO public.marketplace_case_sync_control SELECT id, now()+interval '1 day' FROM public.marketplace_cases WHERE label='lease';
      INSERT INTO public.outgoing_marketplace_activities(activity_type,status,remote_execution_state,source_id)
        SELECT 'claim_action','processing','uncertain',id::text FROM public.marketplace_cases WHERE label='pending-action';
    `);
    // The source text hash remains the real production guard. The view hash
    // also depends on column types; this synthetic fixture uses text columns
    // for enums. Substitute only that expected hash IN MEMORY, for the fixture.
    // The deployable SQL retains its pinned production hash unchanged.
    await db.query("SET LOCAL search_path=pg_catalog");
    const fixtureViewHash=await scalar("SELECT md5(pg_get_viewdef('private.retention_incoming_7d'::regclass,true))");
    assert.match(fixtureViewHash,/^[0-9a-f]{32}$/);
    assert.match(preparation(),/7d8a5f423d4524aa3927b6160bc42c86/);
    await db.query(preparation().replace("7d8a5f423d4524aa3927b6160bc42c86",fixtureViewHash));
    const flags=(await rows("SELECT case_history_enabled,stale_incoming_locks_enabled FROM private.retention_archive_config")).at(0);
    assert.deepEqual(flags,{case_history_enabled:false,stale_incoming_locks_enabled:false});
    assert.equal(Number(await scalar("SELECT count(*) FROM private.retention_incoming_7d")),1);
    assert.equal(Number(await scalar("SELECT count(*) FROM private.retention_case_history_30d")),1);
    await db.query("SAVEPOINT dormant");
    const dormant=await scalar("SELECT private.retention_archive_run('operational_7d',100)");
    assert.equal(dormant.result.incoming_receipts,1); assert.equal(dormant.result.incoming_stale_locks_cleared,0);
    await db.query("ROLLBACK TO SAVEPOINT dormant");
    await db.query(activation());
    const checkManifest=async(meta)=>{
      const captured=await rows("SELECT * FROM private.retention_archive_rows() ORDER BY seq");
      assert.equal(captured.length,meta.rows);
      let text=captured.map((r,i)=>{
        assert.equal(Number(r.seq),i+1); assert.equal(hash(r.payload_json),r.payload_sha256);
        return `${r.seq}:${r.source_schema}.${r.source_table}:${r.key_column}:${r.source_key}:${r.operation}:${r.payload_sha256}`;
      }).join("\n");
      assert.equal(hash(text),meta.manifest_sha256);
      return captured;
    };
    const ack=async(meta)=>{
      await db.query("SAVEPOINT bad_ack");
      await assert.rejects(db.query("SELECT private.retention_archive_ack($1,$2,$3)",[meta.batch_id,meta.rows,"0".repeat(64)]),/manifest mismatch/);
      await db.query("ROLLBACK TO SAVEPOINT bad_ack");
      await db.query("SAVEPOINT unconfirmed");
      await assert.rejects(db.query("SET CONSTRAINTS ALL IMMEDIATE"),/not acknowledged/);
      await db.query("ROLLBACK TO SAVEPOINT unconfirmed");
      const result=await scalar("SELECT private.retention_archive_ack($1,$2,$3)",[meta.batch_id,meta.rows,meta.manifest_sha256]);
      assert.equal(result.acknowledged,true);
      await db.query("SET CONSTRAINTS ALL IMMEDIATE");
      await db.query("SET CONSTRAINTS ALL DEFERRED");
      assert.equal(await scalar("SELECT count(*)::int FROM private.retention_archive_rules WHERE pending_batch IS NOT NULL"),0);
    };
    await db.query("SAVEPOINT operational");
    const op=await scalar("SELECT private.retention_archive_run('operational_7d',100)");
    assert.equal(op.result.incoming_receipts,3);
    assert.equal(op.result.incoming_stale_locks_cleared,2);
    const opRows=await checkManifest(op);
    const receiptUpdates=opRows.filter(r=>r.source_table==="marketplace_activities");
    assert.equal(receiptUpdates.length,3);
    assert.equal(receiptUpdates.filter(r=>JSON.parse(r.payload_json).locked_at).length,2);
    assert.ok(receiptUpdates.every(r=>JSON.parse(r.payload_json).raw_payload.original==="payload"));
    assert.equal(Number(await scalar("SELECT count(*) FROM public.marketplace_activities WHERE retention_compacted_at IS NOT NULL AND locked_at IS NULL")),3);
    assert.equal(Number(await scalar("SELECT count(*) FROM public.marketplace_activities WHERE retention_compacted_at IS NULL AND raw_payload->>'original'='payload'")),10);
    assert.equal(Number(await scalar("SELECT count(*) FROM public.venda")),1);
    await ack(op);
    await db.query("DROP TABLE pg_temp.marketplace_retention_capture");
    const opAgain=await scalar("SELECT private.retention_archive_run('operational_7d',100)");
    assert.equal(opAgain.result.incoming_stale_locks_cleared,0); assert.equal(opAgain.rows,0);
    await ack(opAgain);
    await db.query("ROLLBACK TO SAVEPOINT operational");

    await db.query("SAVEPOINT historical");
    const history=await scalar("SELECT private.retention_archive_run('retention_messages_7_30d',100)");
    assert.equal(history.result.case_history_observations,1);
    assert.equal(history.result.case_history_actions,1);
    assert.equal(history.result.case_history_deadlines,1);
    const old=await checkManifest(history);
    assert.equal(old.length,3);
    const original=JSON.parse(old.find(x=>x.source_table==="marketplace_case_observations").payload_json);
    assert.equal(original.source_key,"eligible:old"); assert.equal(original.snapshot.current_actions.length,1);
    const compacted=(await rows("SELECT * FROM public.marketplace_case_observations WHERE source_key='eligible:old'"))[0];
    assert.equal(compacted.id,original.id);
    assert.equal(compacted.snapshot.refund_amount,12.5); assert.equal(compacted.snapshot.return_cost,3);
    assert.deepEqual(compacted.snapshot.return_milestones,original.snapshot.return_milestones);
    assert.equal(compacted.snapshot.current_actions,undefined);
    assert.ok(compacted.retention_compacted_at);
    assert.equal(Number(await scalar("SELECT count(*) FROM public.marketplace_case_observations WHERE retention_compacted_at IS NOT NULL")),1);
    assert.equal(Number(await scalar("SELECT count(*) FROM public.marketplace_case_actions a JOIN public.marketplace_case_observations o ON o.id=a.observation_id WHERE o.source_key='eligible:latest'")),1);
    assert.equal(Number(await scalar("SELECT count(*) FROM public.marketplace_case_evidence")),2);
    assert.equal(Number(await scalar("SELECT count(*) FROM public.marketplace_cases WHERE finance_marker=12.50")),10);
    await ack(history);
    await db.query("DROP TABLE pg_temp.marketplace_retention_capture");
    const again=await scalar("SELECT private.retention_archive_run('retention_messages_7_30d',100)");
    assert.equal(again.rows,0); await ack(again);
    await db.query("ROLLBACK TO SAVEPOINT historical");
  } finally {
    await db.query("ROLLBACK").catch(()=>{});
    await db.end();
  }
});
