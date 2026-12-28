import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync,readdirSync,existsSync } from "node:fs";
import { dirname,resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root=resolve(dirname(fileURLToPath(import.meta.url)),"..");
const local=resolve(root,"sql","preparacao.sql");
const migrations=resolve(root,"supabase","migrations");
const migration=existsSync(local)?local:resolve(migrations,readdirSync(migrations).filter(n=>n.endsWith("_retention_operational_case_history_30d.sql")).sort().at(-1));
const sql=readFileSync(migration,"utf8").split("-- GMUD_ACTIVATION_AFTER_HOMOLOGATION")[0];
const activation=readFileSync(existsSync(local)?resolve(root,"sql","ativacao-pos-homologacao.sql"):resolve(root,"docs","retention-fixtures","retention-operational-case-history-activation.sql"),"utf8");
const inventory=existsSync(local)?readFileSync(resolve(root,"patches","inventory-locked-at.patch"),"utf8"):readFileSync(resolve(root,"lib","inventory.ts"),"utf8");
const ops=sql.split("-- GMUD: corrigir marcadores históricos")[1];
const cases=sql.split("-- GMUD: corrigir marcadores históricos")[0];
test("one GMUD: both flags disabled on preparation, existing policies reused",()=>{
  assert.match(cases,/case_history_enabled boolean NOT NULL DEFAULT false/);
  assert.match(ops,/stale_incoming_locks_enabled boolean NOT NULL DEFAULT false/);
  assert.match(cases,/RENAME TO run_message_retention_7_30d_before_case_history/);
  assert.match(cases,/result:=private\.run_message_retention_7_30d_before_case_history\(p_limit\)/);
  assert.match(cases,/least\(p_limit,25\)/);
  assert.doesNotMatch(sql,/INSERT INTO private\.retention_archive_rules/i);
  assert.match(activation,/SET case_history_enabled=true, stale_incoming_locks_enabled=true/);
  assert.match(activation,/marketplace_retention_capture/);
});
test("case state, last source detail, evidence and pending actions protected",()=>{
  for(const pattern of [/lower\(c\.status\)='closed'/,/c\.needs_action IS FALSE/,/c\.official_updated_at IS NOT NULL/,/interval '30 days'/,/o\.order_at<c\.snapshot_order_at/,/n\.source=o\.source AND n\.order_at>o\.order_at/,/marketplace_case_evidence/,/remote_execution_state IN \('sending','uncertain'\)/,/s\.lease_until>now\(\)/])assert.match(cases,pattern);
  assert.match(cases,/snapshot=snapshot-'current_actions'/);
  assert.doesNotMatch(cases,/DELETE FROM public\.marketplace_case_observations/i);
});
test("full OLD archive capture, recheck and exact counts for case rows",()=>{
  assert.match(cases,/pending_batch::text=current_setting\('app.retention_archive_batch',true\)/);
  assert.match(cases,/register_retention_archive_source\('public\.marketplace_case_observations','id',true\)/);
  assert.match(cases,/register_retention_archive_source\('public\.marketplace_case_actions','id',false\)/);
  assert.match(cases,/register_retention_archive_source\('public\.marketplace_case_deadlines','id',false\)/);
  assert.match(cases,/FROM pg_temp\.marketplace_retention_capture/);
  assert.match(cases,/c_observations<>n_observations OR c_actions<>n_actions OR c_deadlines<>n_deadlines/);
});
test("close source marker only on completed sales and leave deferred completion unchanged",()=>{
  assert.match(inventory,/\.{3}\(input\.deferActivityCompletion \? \{\} : \{ status: "processed", processed_at: new Date\(\).toISOString\(\), locked_at: null \}\)/);
});
test("stale marker requires elapsed time, confirmed sale, success and existing archive policy",()=>{
  for(const pattern of [/a\.status = 'processed'/,/a\.processed_at < now\(\) - interval '7 days'/,/a\.received_at < now\(\) - interval '7 days'/,/a\.locked_at <= a\.processed_at AND a\.venda_id IS NOT NULL/,/a\.retention_compacted_at IS NULL/,/a\.processing_error IS NULL/,/a\.event_type IN \('orders_v2','shipments'\)/,/a\.event_type IN \('3','4','15','30','37','47'\)/,/marketplace_case_observations o/,/h\.created_at >= now\(\) - interval '7 days'/,/r\.rule_key='operational_7d'/,/r\.pending_batch::text=current_setting\('app.retention_archive_batch',true\)/])assert.match(ops,pattern);
  assert.doesNotMatch(ops,/'(payments|financial_refresh|invoices|post_purchase|29)'/);
});
test("bounded correction and compaction use one UPDATE with captured OLD marker",()=>{
  assert.match(ops,/LIMIT least\(250,v_limit-coalesce\(cardinality\(v_in\),0\)\)/);
  assert.match(ops,/FOR UPDATE OF a SKIP LOCKED/);
  assert.match(ops,/SET raw_payload='\{\}'::jsonb, retention_compacted_at=now\(\), locked_at=NULL/);
  assert.match(ops,/v_stale_active AND a\.id=ANY\(v_stale\) AND a\.locked_at<=a\.processed_at/);
  assert.match(ops,/\(t\.payload_json::jsonb\)->>'locked_at' IS NOT NULL/);
  assert.match(ops,/v_stale_captured<>v_stale_count/);
  assert.match(ops,/'incoming_stale_locks_cleared',v_stale_count/);
  assert.doesNotMatch(ops,/DELETE FROM public\.marketplace_activities\b/i);
});
test("no finance, stock, sale, master case or real service changes; safety uses all database sizes",()=>{
  assert.doesNotMatch(sql,/(DELETE FROM|UPDATE) public\.(venda\b|venda_item\b|estoque\b|marketplace_cases\b|marketplace_payment_finance\b)/i);
  assert.match(cases,/v_db_bytes>=490000000/);
  assert.match(ops,/SELECT sum\(pg_database_size\(datname\)\)::bigint INTO v_db_bytes FROM pg_database;/);
  assert.match(ops,/v_db_bytes >= 490000000/);
  assert.doesNotMatch(sql,/VACUUM FULL|TRUNCATE TABLE|cron\.schedule|cron\.alter_job/i);
});
