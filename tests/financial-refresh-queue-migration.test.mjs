import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const migration = await readFile(new URL('../supabase/migrations/20261213184118_marketplace_worker_financial_refresh.sql', import.meta.url), 'utf8');

test('financial refresh request stays privileged and uses the existing activity queue', () => {
  assert.match(migration, /create or replace function public\.request_financial_refresh\(/i);
  assert.match(migration, /security invoker/i);
  assert.match(migration, /from public, anon, authenticated/i);
  assert.match(migration, /to service_role/i);
  assert.match(migration, /'ML-ED','ML-GI','ML-MEI'/);
  assert.match(migration, /pg_advisory_xact_lock/);
  assert.match(migration, /enqueue_marketplace_activity_idempotently/);
  assert.doesNotMatch(migration, /create table/i);
  assert.doesNotMatch(migration, /security definer/i);
});

test('financial refresh lease recovers only after the bounded importer timeout', () => {
  assert.match(migration, /case when event_type = 'financial_refresh' then interval '50 minutes' else interval '10 minutes' end/i);
  assert.match(migration, /p_include_financial_refresh boolean default false/i);
  assert.match(migration, /Webhook payments interrompido/i);
});

async function setup() {
  const { PGlite } = await import(pathToFileURL(process.env.PGLITE_MODULE).href);
  const db = new PGlite();
  await db.exec(`create role anon; create role authenticated; create role service_role;
    create table marketplace_activities(
      id uuid primary key default gen_random_uuid(), marketplace text not null, event_type text,
      external_event_id text, order_id text, description text, status text not null, source_key text,
      raw_payload jsonb not null default '{}', processing_error text, next_attempt_at timestamptz not null default now(),
      processed_at timestamptz, received_at timestamptz not null default now(), attempt_count integer not null default 0,
      processing_started_at timestamptz, locked_at timestamptz
    );
    create unique index marketplace_activity_external_key on marketplace_activities(marketplace,external_event_id) where external_event_id is not null;
    grant all on marketplace_activities to service_role;
    create function public.enqueue_marketplace_activity_idempotently(
      p_marketplace text,p_event_type text,p_external_event_id text,p_order_id text,p_description text,p_status text,
      p_source_key text,p_raw_payload jsonb,p_processing_error text,p_next_attempt_at timestamptz,p_processed_at timestamptz
    ) returns table(id uuid,status text,duplicated boolean) language plpgsql security invoker set search_path=public,pg_temp as $$
    declare inserted marketplace_activities%rowtype; prior marketplace_activities%rowtype;
    begin
      insert into marketplace_activities(marketplace,event_type,external_event_id,order_id,description,status,source_key,raw_payload,processing_error,next_attempt_at,processed_at)
      values(p_marketplace,p_event_type,p_external_event_id,p_order_id,p_description,p_status,p_source_key,p_raw_payload,p_processing_error,p_next_attempt_at,p_processed_at)
      on conflict(marketplace,external_event_id) where external_event_id is not null do nothing returning * into inserted;
      if inserted.id is not null then return query select inserted.id,inserted.status,false; return; end if;
      select * into prior from marketplace_activities where marketplace=p_marketplace and external_event_id=p_external_event_id;
      return query select prior.id,prior.status,true;
    end $$;
    grant execute on function public.enqueue_marketplace_activity_idempotently(text,text,text,text,text,text,text,jsonb,text,timestamptz,timestamptz) to service_role;`);
  await db.exec(migration);
  return db;
}

test('SQL request is idempotent, rejects overlap/unsafe inputs, and claims only a fixed refresh task', async () => {
  const db = await setup();
  const requestId = '11111111-1111-4111-8111-111111111111';
  const otherId = '22222222-2222-4222-8222-222222222222';
  try {
    const execute = (id, accounts, start = null, end = null) => db.query(
      'select * from public.request_financial_refresh($1::uuid,$2::text[],$3::timestamptz,$4::timestamptz)', [id, accounts, start, end]
    );
    const first = (await execute(requestId, ['ML-GI', 'ML-ED'])).rows[0];
    const repeated = (await execute(requestId, ['ML-ED', 'ML-GI'])).rows[0];
    assert.equal(repeated.id, first.id);
    assert.equal(repeated.duplicated, true);
    await assert.rejects(execute(requestId, ['ML-ED']));
    await assert.rejects(execute(otherId, ['ML-ED']));
    await assert.rejects(execute(otherId, ['SP-ED']));
    await assert.rejects(execute(otherId, ['ML-MEI', null]));
    await assert.rejects(execute(otherId, ['ML-MEI', 'ML-MEI']));
    const disjoint = (await execute(otherId, ['ML-MEI'])).rows[0];
    assert.equal(disjoint.status, 'queued');
    const defaultClaim = await db.query('select id from public.claim_marketplace_activity_queue(5)');
    assert.equal(defaultClaim.rows.length, 0);
    const claimed = await db.query('select id,event_type,status from public.claim_marketplace_activity_queue(5,true)');
    assert.equal(claimed.rows.length, 2);
    assert.ok(claimed.rows.every(row => row.event_type === 'financial_refresh' && row.status === 'processing'));
    const grants = await db.query(`select has_function_privilege('anon','public.request_financial_refresh(uuid,text[],timestamptz,timestamptz)','execute') anon,
      has_function_privilege('authenticated','public.request_financial_refresh(uuid,text[],timestamptz,timestamptz)','execute') authenticated,
      has_function_privilege('service_role','public.request_financial_refresh(uuid,text[],timestamptz,timestamptz)','execute') service`);
    assert.deepEqual(grants.rows[0], { anon: false, authenticated: false, service: true });
  } finally { await db.close(); }
});
