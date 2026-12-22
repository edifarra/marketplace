-- Preparação não destrutiva. A rotina atual continua ativa até o cutover explícito.
-- A retenção executa dentro de uma transação PostgreSQL aberta pela VPS.
-- O commit fica impedido se o manifesto do arquivo local não for confirmado.
CREATE TABLE private.retention_archive_config (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  archive_required boolean NOT NULL DEFAULT false,
  activated_at timestamptz
);
INSERT INTO private.retention_archive_config(singleton) VALUES(true);
CREATE TABLE private.retention_archive_rules (
  rule_key text PRIMARY KEY CHECK(rule_key ~ '^[a-z][a-z0-9_]{0,62}$'),
  handler regprocedure NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  batch_limit integer NOT NULL DEFAULT 2000 CHECK(batch_limit BETWEEN 1 AND 2000),
  max_batches integer NOT NULL DEFAULT 12 CHECK(max_batches BETWEEN 1 AND 100),
  pending_batch uuid,
  last_batch uuid,
  last_archived_at timestamptz,
  last_rows integer,
  last_manifest text,
  last_result jsonb
);
CREATE TABLE private.retention_archive_sources (
  source_relation regclass PRIMARY KEY,
  source_schema text NOT NULL,
  source_table text NOT NULL,
  key_column text NOT NULL,
  capture_updates boolean NOT NULL DEFAULT false,
  UNIQUE(source_schema,source_table)
);
REVOKE ALL ON private.retention_archive_config,private.retention_archive_rules,private.retention_archive_sources FROM PUBLIC,anon,authenticated,service_role;

-- A constraint deferrable é avaliada no commit, não apenas no retorno da RPC.
CREATE FUNCTION private.retention_archive_commit_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.pending_batch IS NOT NULL AND EXISTS(
    SELECT 1 FROM private.retention_archive_rules r WHERE r.rule_key=NEW.rule_key AND r.pending_batch=NEW.pending_batch
  ) THEN RAISE EXCEPTION 'Retention archive not acknowledged; transaction must roll back'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER retention_archive_commit_guard AFTER UPDATE ON private.retention_archive_rules
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.pending_batch IS NOT NULL)
EXECUTE FUNCTION private.retention_archive_commit_guard();

CREATE FUNCTION private.capture_retention_archive_row() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE j jsonb; payload text; k jsonb; batch text;
BEGIN
  batch:=current_setting('app.retention_archive_batch',true);
  IF batch IS NULL OR batch='' THEN
    IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
  END IF;
  -- No arbitrary table names or credentials in the output. Only OLD values.
  j:=to_jsonb(OLD); k:=j->TG_ARGV[0];
  IF k IS NULL OR k='null'::jsonb THEN RAISE EXCEPTION 'Missing archive source key'; END IF;
  payload:=j::text;
  INSERT INTO pg_temp.marketplace_retention_capture(source_schema,source_table,key_column,source_key,payload_json,payload_sha256,operation)
  VALUES(TG_TABLE_SCHEMA,TG_TABLE_NAME,TG_ARGV[0],k::text,payload,encode(sha256(convert_to(payload,'UTF8')),'hex'),lower(TG_OP));
  IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END $$;

-- Registration is admin-only and explicit on the source side. New destination
-- tables and indexes are created automatically by the SQLite receiver.
CREATE FUNCTION private.register_retention_archive_source(p_relation regclass,p_key name,p_updates boolean DEFAULT false) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE sch text; rel text; existing private.retention_archive_sources;
BEGIN
  SELECT n.nspname,c.relname INTO STRICT sch,rel FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE c.oid=p_relation AND c.relkind='r' AND n.nspname IN ('public','cron');
  IF NOT EXISTS(SELECT 1 FROM pg_attribute a JOIN pg_index i ON i.indrelid=a.attrelid AND i.indisprimary
    WHERE a.attrelid=p_relation AND a.attname=p_key AND a.attnum>0 AND NOT a.attisdropped AND i.indnkeyatts=1 AND i.indkey[0]=a.attnum)
  THEN RAISE EXCEPTION 'Archive key must be a single-column primary key'; END IF;
  SELECT * INTO existing FROM private.retention_archive_sources WHERE source_relation=p_relation;
  IF FOUND THEN
    IF existing.key_column<>p_key::text OR existing.capture_updates<>p_updates THEN RAISE EXCEPTION 'Conflicting source registration'; END IF;
    RETURN;
  END IF;
  EXECUTE format('CREATE TRIGGER marketplace_retention_capture AFTER %s ON %I.%I FOR EACH ROW EXECUTE FUNCTION private.capture_retention_archive_row(%L)',
    CASE WHEN p_updates THEN 'DELETE OR UPDATE' ELSE 'DELETE' END,sch,rel,p_key::text);
  INSERT INTO private.retention_archive_sources(source_relation,source_schema,source_table,key_column,capture_updates)
  VALUES(p_relation,sch,rel,p_key::text,p_updates);
END $$;
SELECT private.register_retention_archive_source('public.marketplace_activities','id',true);
SELECT private.register_retention_archive_source('public.outgoing_marketplace_activities','id',true);
SELECT private.register_retention_archive_source('public.marketplace_activity_history','id');
SELECT private.register_retention_archive_source('public.outgoing_marketplace_activity_history','id');
SELECT private.register_retention_archive_source('public.pipeline_runs','id');
SELECT private.register_retention_archive_source('public.pipeline_logs','id');
SELECT private.register_retention_archive_source('cron.job_run_details','runid');

-- Keep the tested original GMUD 1 predicate and write path intact. The wrapper
-- forwards legacy invocations until the atomic cutover, then fails closed.
ALTER FUNCTION private.run_operational_retention_7d(integer) RENAME TO run_operational_retention_7d_before_archive;
CREATE FUNCTION private.run_operational_retention_7d(p_limit integer DEFAULT 500) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE active boolean; batch text;
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtextextended('marketplace-operational-retention-7d',0)) THEN
    RETURN jsonb_build_object('skipped','another_retention_batch');
  END IF;
  SELECT archive_required INTO STRICT active FROM private.retention_archive_config WHERE singleton;
  batch:=current_setting('app.retention_archive_batch',true);
  IF active AND (batch IS NULL OR batch='' OR NOT EXISTS(SELECT 1 FROM private.retention_archive_rules WHERE pending_batch::text=batch))
  THEN RAISE EXCEPTION 'Retention requires confirmed VPS archive transaction'; END IF;
  RETURN private.run_operational_retention_7d_before_archive(p_limit);
END $$;
INSERT INTO private.retention_archive_rules(rule_key,handler) VALUES('operational_7d','private.run_operational_retention_7d(integer)'::regprocedure);

CREATE FUNCTION private.retention_archive_manifest() RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE v jsonb;
BEGIN
 SELECT jsonb_build_object('rows',count(*),'manifest_sha256',encode(sha256(convert_to(coalesce(string_agg(
   seq::text||':'||source_schema||'.'||source_table||':'||key_column||':'||source_key||':'||operation||':'||payload_sha256,E'\n' ORDER BY seq),''),'UTF8')),'hex'))
 INTO v FROM pg_temp.marketplace_retention_capture;
 RETURN v;
END $$;

CREATE FUNCTION private.retention_archive_plan() RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object('active',(SELECT archive_required FROM private.retention_archive_config WHERE singleton),
  'rules',coalesce((SELECT jsonb_agg(jsonb_build_object('rule_key',rule_key,'batch_limit',batch_limit,'max_batches',max_batches) ORDER BY rule_key)
    FROM private.retention_archive_rules WHERE enabled),'[]'::jsonb),
  'sources',coalesce((SELECT jsonb_agg(jsonb_build_object('source_schema',source_schema,'source_table',source_table,'key_column',key_column) ORDER BY source_schema,source_table)
    FROM private.retention_archive_sources),'[]'::jsonb));
$$;

CREATE FUNCTION private.retention_archive_run(p_rule text,p_limit integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE rule private.retention_archive_rules; b uuid:=gen_random_uuid(); result jsonb; handler_name text; m jsonb;
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtextextended('marketplace-retention-archive',0)) THEN RAISE EXCEPTION 'Another archive transaction is running'; END IF;
  SELECT * INTO STRICT rule FROM private.retention_archive_rules WHERE rule_key=p_rule AND enabled FOR UPDATE;
  IF rule.pending_batch IS NOT NULL OR p_limit IS NULL OR p_limit<1 OR p_limit>rule.batch_limit THEN RAISE EXCEPTION 'Invalid retention batch'; END IF;
  IF EXISTS(SELECT 1 FROM private.retention_archive_sources s WHERE NOT EXISTS(
    SELECT 1 FROM pg_trigger t WHERE t.tgrelid=s.source_relation AND t.tgname='marketplace_retention_capture' AND t.tgenabled IN ('O','A') AND t.tgfoid='private.capture_retention_archive_row()'::regprocedure))
  THEN RAISE EXCEPTION 'Required retention capture trigger unavailable'; END IF;
  SELECT format('%I.%I',n.nspname,p.proname) INTO STRICT handler_name FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE p.oid=rule.handler AND n.nspname='private' AND p.proargtypes='23'::oidvector AND p.prorettype='jsonb'::regtype;
  -- CREATE without IF NOT EXISTS prevents caller-supplied temp-table substitution.
  CREATE TEMP TABLE marketplace_retention_capture(
    seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    source_schema text NOT NULL,source_table text NOT NULL,key_column text NOT NULL,source_key text NOT NULL,
    payload_json text NOT NULL,payload_sha256 text NOT NULL,operation text NOT NULL
  ) ON COMMIT DROP;
  UPDATE private.retention_archive_rules SET pending_batch=b WHERE rule_key=p_rule;
  PERFORM set_config('app.retention_archive_batch',b::text,true);
  EXECUTE format('SELECT %s($1)',handler_name) INTO STRICT result USING p_limit;
  IF result ? 'skipped' THEN RAISE EXCEPTION 'Retention handler skipped'; END IF;
  m:=private.retention_archive_manifest();
  -- GMUD 1 returns exact counts for all direct mutations; cascade children may add rows.
  IF p_rule='operational_7d' AND (m->>'rows')::bigint < (
    coalesce((result->>'incoming_receipts')::bigint,0)+coalesce((result->>'outgoing_receipts')::bigint,0)+
    coalesce((result->>'incoming_history')::bigint,0)+coalesce((result->>'outgoing_history')::bigint,0)+
    coalesce((result->>'pipeline_runs')::bigint,0)+coalesce((result->>'pipeline_standalone_logs')::bigint,0)+coalesce((result->>'cron_success_logs')::bigint,0))
  THEN RAISE EXCEPTION 'Capture count is below actual direct mutations'; END IF;
  UPDATE private.retention_archive_rules SET last_result=result WHERE rule_key=p_rule;
  RETURN m||jsonb_build_object('batch_id',b,'rule_key',p_rule,'result',result);
END $$;

CREATE FUNCTION private.retention_archive_rows() RETURNS TABLE(seq bigint,source_schema text,source_table text,key_column text,source_key text,payload_json text,payload_sha256 text,operation text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM private.retention_archive_rules WHERE pending_batch::text=current_setting('app.retention_archive_batch',true)) THEN RAISE EXCEPTION 'No active capture'; END IF;
  RETURN QUERY SELECT t.seq,t.source_schema,t.source_table,t.key_column,t.source_key,t.payload_json,t.payload_sha256,t.operation FROM pg_temp.marketplace_retention_capture t ORDER BY t.seq;
END $$;

CREATE FUNCTION private.retention_archive_ack(p_batch uuid,p_rows integer,p_manifest text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE m jsonb; rule text;
BEGIN
  IF NOT (SELECT archive_required FROM private.retention_archive_config WHERE singleton) THEN RAISE EXCEPTION 'Archive not activated; rollback required'; END IF;
  IF p_batch::text IS DISTINCT FROM current_setting('app.retention_archive_batch',true) THEN RAISE EXCEPTION 'Archive batch mismatch'; END IF;
  SELECT rule_key INTO STRICT rule FROM private.retention_archive_rules WHERE pending_batch=p_batch FOR UPDATE;
  m:=private.retention_archive_manifest();
  IF p_rows IS DISTINCT FROM (m->>'rows')::integer OR p_manifest IS DISTINCT FROM m->>'manifest_sha256' THEN RAISE EXCEPTION 'Archive manifest mismatch'; END IF;
  UPDATE private.retention_archive_rules SET last_batch=p_batch,last_archived_at=clock_timestamp(),last_rows=p_rows,last_manifest=p_manifest,pending_batch=NULL WHERE rule_key=rule;
  PERFORM set_config('app.retention_archive_batch','',true);
  RETURN jsonb_build_object('acknowledged',true,'batch_id',p_batch,'rows',p_rows,'manifest_sha256',p_manifest);
END $$;

-- Atomic cutover only after the VPS service and archive have been validated.
-- The legacy job is NOT disabled by this migration.
CREATE FUNCTION private.activate_retention_archive() RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE j bigint;
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtextextended('marketplace-operational-retention-7d',0)) THEN RAISE EXCEPTION 'Legacy retention is running; retry after completion'; END IF;
  SELECT jobid INTO STRICT j FROM cron.job WHERE jobname='marketplace-operational-retention-7d' AND command='SELECT private.run_operational_retention_7d(2000);';
  PERFORM cron.alter_job(job_id:=j,active:=false);
  UPDATE private.retention_archive_config SET archive_required=true,activated_at=coalesce(activated_at,clock_timestamp()) WHERE singleton;
  RETURN jsonb_build_object('archive_required',true,'legacy_job',j,'legacy_active',false);
END $$;

-- Dedicated login is provisioned on the VPS with a protected password, never
-- committed. Do not use the monitoring/listener role or expose a public API.
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='marketplace_retention_archive') THEN
  CREATE ROLE marketplace_retention_archive NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
 ELSE RAISE EXCEPTION 'Archive role unexpectedly already exists'; END IF;
END $$;
REVOKE ALL ON FUNCTION private.retention_archive_commit_guard(),private.capture_retention_archive_row(),
 private.register_retention_archive_source(regclass,name,boolean),private.run_operational_retention_7d(integer),private.run_operational_retention_7d_before_archive(integer),
 private.retention_archive_manifest(),private.retention_archive_plan(),private.retention_archive_run(text,integer),private.retention_archive_rows(),private.retention_archive_ack(uuid,integer,text),private.activate_retention_archive()
 FROM PUBLIC,anon,authenticated,service_role;
GRANT USAGE ON SCHEMA private TO marketplace_retention_archive;
GRANT EXECUTE ON FUNCTION private.retention_archive_plan(),private.retention_archive_run(text,integer),private.retention_archive_rows(),private.retention_archive_ack(uuid,integer,text) TO marketplace_retention_archive;
