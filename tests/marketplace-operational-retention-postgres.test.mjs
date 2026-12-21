import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import pg from 'pg';
const url = process.env.RETENTION_TEST_DATABASE_URL;
const root = new URL('../',import.meta.url);
const migration = readFileSync(new URL('supabase/migrations/20261221212244_marketplace_operational_retention_7d.sql',root),'utf8');
const incomingEnqueue = readFileSync(new URL('supabase/migrations/20260929021231_enqueue_marketplace_activity_idempotently.sql',root),'utf8');

test('isolated PostgreSQL: migration is inert, bounded cleanup preserves control and protected records', {skip: !url}, async () => {
  // Never run this fixture against the application, even if a URL is supplied.
  const u = new URL(url);
  assert.ok(['localhost','127.0.0.1','[::1]'].includes(u.hostname), 'local isolated PostgreSQL only');
  assert.equal(u.pathname,'/marketplace_retention_test');
  const db = new pg.Client({connectionString:url,connectionTimeoutMillis:5000});
  await db.connect();
  try {
    const info = (await db.query(`select current_database() name,
      (select count(*) from pg_tables where schemaname='public') public_tables,
      (select count(*) from pg_namespace where nspname in ('private','cron')) protected_schemas,
      (select sum(pg_database_size(datname)) from pg_database where datallowconn) bytes`)).rows[0];
    assert.equal(info.name,'marketplace_retention_test');
    assert.equal(Number(info.public_tables),0);
    assert.equal(Number(info.protected_schemas),0);
    assert.ok(Number(info.bytes)<490000000);
    await db.query('BEGIN');
    await db.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role; END IF;
      END $$;
      CREATE SCHEMA private;
      CREATE SCHEMA cron;
      CREATE TABLE cron.job(jobid bigint GENERATED ALWAYS AS IDENTITY,jobname text,schedule text,command text,active boolean);
      CREATE TABLE cron.job_run_details(runid bigint GENERATED ALWAYS AS IDENTITY,status text,end_time timestamptz);
      CREATE FUNCTION cron.schedule(job_name text,schedule text,command text) RETURNS bigint LANGUAGE sql AS $$ INSERT INTO cron.job(jobname,schedule,command,active) VALUES($1,$2,$3,true) RETURNING jobid $$;
      CREATE FUNCTION cron.alter_job(job_id bigint,active boolean) RETURNS void LANGUAGE sql AS $$ UPDATE cron.job SET active=$2 WHERE jobid=$1 $$;
      CREATE FUNCTION private.cleanup_marketplace_activities_weekly() RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;
      INSERT INTO cron.job(jobname,schedule,command,active) VALUES('old','0 3 * * 0','SELECT private.cleanup_marketplace_activities_weekly()',true),('pipeline','0 * * * *','SELECT 1',true);
      CREATE TABLE public.marketplace_activities(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), marketplace text, event_type text,external_event_id text,
        order_id text, venda_id uuid, description text,status text,source_key text,raw_payload jsonb,
        processing_error text,next_attempt_at timestamptz,processed_at timestamptz,received_at timestamptz DEFAULT now(),locked_at timestamptz);
      CREATE UNIQUE INDEX test_incoming_unique ON public.marketplace_activities(marketplace,external_event_id) WHERE external_event_id IS NOT NULL;
      CREATE TABLE public.marketplace_activity_history(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),activity_id uuid REFERENCES public.marketplace_activities(id),created_at timestamptz);
      CREATE TABLE public.marketplace_case_observations(source_key text);
      CREATE TABLE public.outgoing_marketplace_activities(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),activity_type text,status text,processed_at timestamptz,created_at timestamptz,updated_at timestamptz,
        processing_error text,processing_started_at timestamptz,remote_execution_state text,photo_next_at timestamptz,photo_lease_at timestamptz,
        photo_confirmation jsonb,previous_data jsonb,requested_data jsonb,confirmed_data jsonb,deduplication_key text UNIQUE);
      CREATE TABLE public.outgoing_marketplace_activity_history(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),activity_id uuid REFERENCES public.outgoing_marketplace_activities(id),created_at timestamptz);
      CREATE TABLE public.pipeline_runs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),stage text,status text,created_at timestamptz,finished_at timestamptz);
      CREATE TABLE public.pipeline_logs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),run_id uuid REFERENCES public.pipeline_runs(id) ON DELETE CASCADE,level text,payload jsonb,created_at timestamptz);
      CREATE TABLE public.venda(id uuid PRIMARY KEY);
      INSERT INTO public.venda VALUES(gen_random_uuid());

      INSERT INTO public.marketplace_activities(marketplace,event_type,external_event_id,status,raw_payload,received_at,processed_at)
      SELECT 'mercado_livre',topic,event_id,state,'{"large":"payload"}',now()-interval '10 days',
        CASE WHEN event_id='recent' THEN now()-interval '1 day' ELSE now()-interval '9 days' END
      FROM (VALUES ('items','done','processed'),('items','retry','retry'),('items','error','error'),
        ('items','recent','processed'),('payments','payment','processed'),('financial_refresh','finance','processed'),
        ('post_purchase','case','processed'),('orders_v2','no-sale','processed'),('items','history-recent','processed'),
        ('items','case-source','processed'),('items','leased','processed')) t(topic,event_id,state);
      UPDATE public.marketplace_activities SET locked_at=now() WHERE external_event_id='leased';
      INSERT INTO public.marketplace_case_observations SELECT id::text||':legacy' FROM public.marketplace_activities WHERE external_event_id='case-source';
      INSERT INTO public.marketplace_activity_history(activity_id,created_at)
      SELECT id,CASE WHEN external_event_id='history-recent' THEN now()-interval '1 day' ELSE now()-interval '9 days' END FROM public.marketplace_activities;

      INSERT INTO public.outgoing_marketplace_activities(activity_type,status,processed_at,created_at,updated_at,remote_execution_state,photo_next_at,
          previous_data,requested_data,confirmed_data,deduplication_key)
      SELECT kind,state,now()-interval '9 days',now()-interval '10 days',now()-interval '9 days',remote,
          CASE WHEN k='photo' THEN now()+interval '1 day' ELSE NULL END,
          '{"old":1}','{"request":2}','{"id":"MLB1","extra":"keep for keyed receipt"}',k
      FROM (VALUES('stock_update','completed','not_started','stock'),('listing_update','completed','not_started','normal'),
        ('listing_update','completed','not_started','photo'),('claim_action','completed','confirmed','claim'),
        ('listing_update','error','not_started','error'),('listing_update','completed','uncertain','uncertain'),
        ('answer_send','completed','not_started','reply')) t(kind,state,remote,k);
      INSERT INTO public.outgoing_marketplace_activity_history(activity_id,created_at)
        SELECT id,now()-interval '9 days' FROM public.outgoing_marketplace_activities;

      INSERT INTO public.pipeline_runs(stage,status,created_at,finished_at)
      VALUES('collect','done',now()-interval '20 days',now()-interval '20 days'),
        ('collect','done',now()-interval '10 days',now()-interval '10 days'),
        ('collect','done',now()-interval '15 days',now()-interval '15 days'),
        ('collect','failed',now()-interval '9 days',now()-interval '9 days'),
        ('collect','running',now()-interval '9 days',NULL);
      INSERT INTO public.pipeline_logs(run_id,level,payload,created_at)
        SELECT id,'warn','{}',now()-interval '15 days' FROM public.pipeline_runs WHERE finished_at=now()-interval '15 days';
      INSERT INTO public.pipeline_logs(level,payload,created_at)
        VALUES('info','{"status":"done"}',now()-interval '10 days'),('error','{"status":"failed"}',now()-interval '10 days');
      INSERT INTO cron.job_run_details(status,end_time) VALUES('succeeded',now()-interval '10 days'),('failed',now()-interval '10 days'),('succeeded',now()-interval '1 day');
    `);
    await db.query(incomingEnqueue);
    await db.query(migration);
    const get = async (query, params=[]) => (await db.query(query,params)).rows;
    const cron = await get('select jobname,active from cron.job order by jobname');
    assert.deepEqual(cron,[{jobname:'marketplace-operational-retention-7d',active:false},{jobname:'old',active:false},{jobname:'pipeline',active:true}]);
    assert.equal(Number((await get('select count(*) n from public.marketplace_activity_history'))[0].n),11);
    const preview = (await get('select private.preview_operational_retention_7d() result'))[0].result;
    assert.equal(preview.incoming_receipts,1);
    assert.equal(preview.outgoing_receipts,2);
    assert.equal(preview.pipeline_runs,1);
    assert.equal(preview.pipeline_standalone_logs,1);
    assert.equal(preview.cron_success_logs,1);
    const original = (await get("select id from public.marketplace_activities where external_event_id='done'"))[0].id;
    const batch = (await get('select private.run_operational_retention_7d(100) result'))[0].result;
    assert.equal(batch.incoming_receipts,1);
    assert.equal(batch.incoming_history,1);
    assert.equal(batch.outgoing_receipts,2);
    assert.equal(batch.outgoing_history,2);
    assert.equal(batch.pipeline_runs,1);
    assert.equal(batch.pipeline_standalone_logs,1);
    assert.equal(batch.cron_success_logs,1);
    assert.equal(Number((await get('select count(*) n from public.venda'))[0].n),1);
    assert.equal(Number((await get('select count(*) n from public.marketplace_activities'))[0].n),11);
    assert.equal(Number((await get('select count(*) n from public.outgoing_marketplace_activities'))[0].n),7);
    const receipt=(await get('select * from public.marketplace_activities where id=$1',[original]))[0];
    assert.deepEqual(receipt.raw_payload,{});
    assert.ok(receipt.retention_compacted_at);
    const dup=(await get(`select * from public.enqueue_marketplace_activity_idempotently('mercado_livre','items','done',null,'duplicate','queued',null,'{"replayed":true}',null,now(),null)`))[0];
    assert.equal(dup.id,original);
    assert.equal(dup.status,'processed');
    assert.equal(dup.duplicated,true);
    await db.query('SAVEPOINT requeue_check');
    await assert.rejects(db.query("update public.marketplace_activities set status='queued' where id=$1",[original]),/cannot be requeued/);
    await db.query('ROLLBACK TO SAVEPOINT requeue_check');
    assert.equal(Number((await get("select count(*) n from public.marketplace_activities where external_event_id<>'done' and retention_compacted_at is null and raw_payload->>'large'='payload'"))[0].n),10);
    assert.equal((await get("select confirmed_data from public.outgoing_marketplace_activities where deduplication_key='stock'"))[0].confirmed_data.extra,'keep for keyed receipt');
    const second=(await get('select private.run_operational_retention_7d(100) result'))[0].result;
    assert.equal(second.incoming_receipts,0);
    assert.equal(second.outgoing_receipts,0);
    assert.equal(second.pipeline_runs,0);
    assert.equal(second.cron_success_logs,0);
  } finally {
    await db.query('ROLLBACK').catch(()=>{});
    await db.end();
  }
});
