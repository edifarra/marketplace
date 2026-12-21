import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const sql = readFileSync(new URL('../supabase/migrations/20261221212244_marketplace_operational_retention_7d.sql', import.meta.url), 'utf8');
const route = readFileSync(new URL('../app/api/retention/cleanup/route.ts', import.meta.url), 'utf8');
const vercel = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
const incoming = sql.split('CREATE VIEW private.retention_incoming_7d')[1].split('CREATE VIEW private.retention_outgoing_7d')[0];
const outgoing = sql.split('CREATE VIEW private.retention_outgoing_7d')[1].split('CREATE VIEW private.retention_pipeline_runs_7d')[0];
const execute = sql.split('CREATE FUNCTION private.run_operational_retention_7d')[1];
test('migration installs a dormant schedule and stops the unsafe legacy paths', () => {
  assert.match(sql, /cron\.alter_job\(job_id:=new_job,active:=false\)/);
  assert.match(sql, /cron\.alter_job\(job_id:=j\.jobid,active:=false\)/);
  assert.match(sql, /replaced_by_operational_retention_7d/);
  assert.doesNotMatch(route, /\.delete\s*\(/);
  assert.equal(vercel.crons.some(c => c.path === '/api/retention/cleanup'), false);
  assert.match(route, /CRON_SECRET/);
  assert.doesNotMatch(sql.split('CREATE FUNCTION private.run_operational_retention_7d')[0], /\bDELETE FROM\b/i);
});
test('success, age, no lease or recent history, and sale/case preservation are mandatory', () => {
  assert.match(incoming, /a\.status = 'processed'/);
  assert.match(incoming, /processed_at < now\(\) - interval '7 days'/);
  assert.match(incoming, /a\.locked_at IS NULL/);
  assert.match(incoming, /a\.venda_id IS NOT NULL/);
  assert.match(incoming, /marketplace_case_observations/);
  assert.match(incoming, /h\.created_at >= now\(\) - interval '7 days'/);
  assert.doesNotMatch(incoming, /'(financial_refresh|payments|invoices|post_purchase|29)'/);
  assert.match(outgoing, /a\.status = 'completed'/);
  assert.match(outgoing, /a\.remote_execution_state = 'not_started'/);
  assert.match(outgoing, /a\.photo_next_at IS NULL AND a\.photo_lease_at IS NULL/);
  assert.match(outgoing, /a\.photo_confirmation->>'state' = 'confirmed'/);
  assert.doesNotMatch(outgoing, /'(claim_action|conversation_read|conversation_delete|answer_send|question_answer)'/);
});
test('compaction preserves stable rows, unique keys and blocks requeue', () => {
  assert.match(execute, /SET raw_payload='\{\}'::jsonb, retention_compacted_at=now\(\)/);
  assert.match(sql, /Compacted marketplace receipt cannot be requeued/);
  assert.doesNotMatch(execute, /delete from public\.(marketplace_activities|outgoing_marketplace_activities)\b/i);
  assert.doesNotMatch(execute, /SET\s+deduplication_key|SET\s+external_event_id/i);
  assert.match(execute, /a\.deduplication_key IS NOT NULL OR a\.photo_confirmation IS NOT NULL THEN a\.confirmed_data/);
});
test('only approved operational relations receive writes, with bounded locks and database-size guard', () => {
  const targets = [...execute.matchAll(/\b(?:DELETE FROM|UPDATE)\s+(public|cron)\.(\w+)/gi)].map(m => m[1]+'.'+m[2]);
  const permitted = new Set(['public.pipeline_runs','public.pipeline_logs','cron.job_run_details','public.marketplace_activities','public.outgoing_marketplace_activities','public.marketplace_activity_history','public.outgoing_marketplace_activity_history']);
  assert.ok(targets.length >= 7);
  assert.ok(targets.every(t => permitted.has(t)));
  assert.match(execute, /pg_try_advisory_xact_lock/);
  assert.match(execute, /least\(coalesce\(p_limit,500\),2000\)/);
  assert.match(execute, /SKIP LOCKED/);
  assert.match(execute, /v_db_bytes >= 490000000/);
  assert.match(execute, /LIMIT v_limit\*5/);
  assert.match(sql, /n\.status='done'/);
  assert.match(sql, /lower\(l\.level\) NOT IN \('info','debug'\)/);
  assert.match(execute, /status='succeeded' AND end_time<v_cutoff/);
  assert.doesNotMatch(sql, /SECURITY DEFINER/i);
});
