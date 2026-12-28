-- Marketplace.Tech — extensão da política existente de 7/30 dias.
-- PREPARAÇÃO: o novo tratamento fica desabilitado até homologação e ativação explícitas.
-- Não alterar vendas, estoque, financeiro, estados de reclamações, mensagens ou o agendamento.
SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '10s';
SET LOCAL search_path=pg_catalog;

DO $$
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtextextended('marketplace-retention-archive',0))
    OR NOT pg_try_advisory_xact_lock(hashtextextended('marketplace-operational-retention-7d',0))
  THEN RAISE EXCEPTION 'Retention already running; retry later'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM private.retention_archive_config WHERE singleton AND archive_required
  ) OR NOT EXISTS (
    SELECT 1 FROM private.retention_archive_rules
    WHERE rule_key='retention_messages_7_30d' AND enabled
      AND handler='private.run_message_retention_7_30d(integer)'::regprocedure
      AND pending_batch IS NULL
  ) THEN
    RAISE EXCEPTION 'retention archive baseline unavailable';
  END IF;
END $$;

ALTER TABLE private.retention_archive_config
  ADD COLUMN case_history_enabled boolean NOT NULL DEFAULT false;

ALTER TABLE public.marketplace_case_observations
  ADD COLUMN retention_compacted_at timestamptz;

SELECT private.register_retention_archive_source('public.marketplace_case_observations','id',true);
SELECT private.register_retention_archive_source('public.marketplace_case_actions','id',false);
SELECT private.register_retention_archive_source('public.marketplace_case_deadlines','id',false);

-- Exclude NULL/uncertain states, open or recently updated cases, the latest
-- snapshot with deadlines/actions, latest detail of each source (hash bootstrap),
-- evidence-linked observations, active case leases and pending/uncertain actions.
-- Push-event provenance stays intact; no master case is ever deleted.
CREATE VIEW private.retention_case_history_30d WITH (security_invoker=true) AS
SELECT o.id, o.case_id, o.observed_at
FROM public.marketplace_cases c
JOIN public.marketplace_case_observations o ON o.case_id=c.id
WHERE lower(c.status)='closed'
  AND c.needs_action IS FALSE
  AND c.official_updated_at IS NOT NULL
  AND greatest(c.updated_at,c.official_updated_at)<now()-interval '30 days'
  AND o.observed_at<now()-interval '30 days'
  AND o.order_at<c.snapshot_order_at
  AND o.source IN ('ml:claim_detail','shopee:return_detail')
  AND o.retention_compacted_at IS NULL
  AND jsonb_typeof(o.snapshot)='object'
  AND EXISTS (
    SELECT 1 FROM public.marketplace_case_observations n
    WHERE n.case_id=o.case_id AND n.source=o.source AND n.order_at>o.order_at
      AND n.retention_compacted_at IS NULL
  )
  AND NOT EXISTS (
    SELECT 1 FROM public.marketplace_case_evidence e WHERE e.observation_id=o.id
  )
  AND NOT EXISTS (
    SELECT 1 FROM public.outgoing_marketplace_activities a
    WHERE a.activity_type='claim_action' AND a.source_id=c.id::text
      AND (a.status IN ('queued','processing','retry','error')
        OR a.remote_execution_state IN ('sending','uncertain'))
  )
  AND NOT EXISTS (
    SELECT 1 FROM public.marketplace_case_sync_control s
    WHERE s.case_id=c.id AND s.lease_until>now()
  );

REVOKE ALL ON private.retention_case_history_30d FROM PUBLIC,anon,authenticated,service_role,marketplace_retention_archive;

-- Counts, not payloads. This is the exact eligibility predicate.
CREATE FUNCTION private.preview_case_history_30d() RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path=pg_catalog AS $$
  WITH candidates AS MATERIALIZED (SELECT id FROM private.retention_case_history_30d)
  SELECT jsonb_build_object(
    'observations',(SELECT count(*) FROM candidates),
    'actions',(SELECT count(*) FROM public.marketplace_case_actions a JOIN candidates c ON c.id=a.observation_id),
    'deadlines',(SELECT count(*) FROM public.marketplace_case_deadlines d JOIN candidates c ON c.id=d.observation_id),
    'enabled',(SELECT case_history_enabled FROM private.retention_archive_config WHERE singleton)
  )
$$;
REVOKE ALL ON FUNCTION private.preview_case_history_30d() FROM PUBLIC,anon,authenticated,service_role,marketplace_retention_archive;

CREATE FUNCTION private.run_case_history_30d(p_limit integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog SET lock_timeout='1s' AS $$
DECLARE
  ids uuid[]; n_observations bigint; n_actions bigint; n_deadlines bigint;
  c_observations bigint; c_actions bigint; c_deadlines bigint; actual bigint;
  v_db_bytes bigint;
BEGIN
  IF p_limit IS NULL OR p_limit<1 OR p_limit>25 THEN
    RAISE EXCEPTION 'Invalid case history retention batch';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM private.retention_archive_config WHERE singleton AND archive_required AND case_history_enabled
  ) OR NOT EXISTS (
    SELECT 1 FROM private.retention_archive_rules
    WHERE rule_key='retention_messages_7_30d' AND enabled
      AND pending_batch::text=current_setting('app.retention_archive_batch',true)
  ) THEN RAISE EXCEPTION 'Case retention requires enabled and verified VPS archive transaction'; END IF;

  -- Include all project databases in the quota check.
  SELECT sum(pg_database_size(datname))::bigint INTO v_db_bytes FROM pg_database;
  IF v_db_bytes IS NULL OR v_db_bytes>=490000000 THEN
    RETURN jsonb_build_object('case_history_observations',0,'case_history_actions',0,'case_history_deadlines',0,
      'case_history_guard','database_size');
  END IF;

  -- Original message handler already holds the same case/outgoing locks.
  -- Explicit NOWAIT protects direct use and avoids racing with state/lease changes.
  BEGIN
    LOCK TABLE public.marketplace_cases,public.outgoing_marketplace_activities,
      public.marketplace_case_sync_control IN SHARE ROW EXCLUSIVE MODE NOWAIT;
  EXCEPTION WHEN lock_not_available THEN
    RETURN jsonb_build_object('case_history_observations',0,'case_history_actions',0,
      'case_history_deadlines',0,'case_history_guard','busy');
  END;

  SELECT array_agg(id) INTO ids FROM (
    SELECT o.id FROM public.marketplace_case_observations o
    JOIN private.retention_case_history_30d e ON e.id=o.id
    ORDER BY e.observed_at,o.id LIMIT p_limit FOR UPDATE OF o SKIP LOCKED
  ) s;
  n_observations:=coalesce(cardinality(ids),0);
  IF n_observations=0 THEN
    RETURN jsonb_build_object('case_history_observations',0,'case_history_actions',0,'case_history_deadlines',0);
  END IF;
  -- Parent row locks prevent new FK children; lock all targeted children.
  PERFORM a.id FROM public.marketplace_case_actions a WHERE a.observation_id=ANY(ids) ORDER BY a.id FOR UPDATE NOWAIT;
  PERFORM d.id FROM public.marketplace_case_deadlines d WHERE d.observation_id=ANY(ids) ORDER BY d.id FOR UPDATE NOWAIT;

  -- Fresh snapshot after locks, abort instead of compacting uncertain cases.
  IF (SELECT count(*) FROM private.retention_case_history_30d WHERE id=ANY(ids))<>n_observations
  THEN RAISE EXCEPTION 'Case changed during retention; rollback required'; END IF;
  SELECT count(*) INTO n_actions FROM public.marketplace_case_actions WHERE observation_id=ANY(ids);
  SELECT count(*) INTO n_deadlines FROM public.marketplace_case_deadlines WHERE observation_id=ANY(ids);

  -- Archive full OLD observation, retain source_key, ordering, state, financial
  -- content, provenance, milestones and all other fields. Remove only historical
  -- action payload (the corresponding action rows are also captured). Unknown
  -- snapshot fields are retained. Intentionally not a whole-snapshot deletion.
  UPDATE public.marketplace_case_observations
  SET snapshot=snapshot-'current_actions', retention_compacted_at=clock_timestamp()
  WHERE id=ANY(ids) AND retention_compacted_at IS NULL;
  GET DIAGNOSTICS actual=ROW_COUNT;
  IF actual<>n_observations THEN RAISE EXCEPTION 'Observation update count mismatch'; END IF;

  DELETE FROM public.marketplace_case_actions WHERE observation_id=ANY(ids);
  GET DIAGNOSTICS actual=ROW_COUNT;
  IF actual<>n_actions THEN RAISE EXCEPTION 'Action delete count mismatch'; END IF;
  DELETE FROM public.marketplace_case_deadlines WHERE observation_id=ANY(ids);
  GET DIAGNOSTICS actual=ROW_COUNT;
  IF actual<>n_deadlines THEN RAISE EXCEPTION 'Deadline delete count mismatch'; END IF;

  SELECT count(*) FILTER(WHERE source_table='marketplace_case_observations' AND operation='update'),
    count(*) FILTER(WHERE source_table='marketplace_case_actions' AND operation='delete'),
    count(*) FILTER(WHERE source_table='marketplace_case_deadlines' AND operation='delete')
  INTO c_observations,c_actions,c_deadlines
  FROM pg_temp.marketplace_retention_capture WHERE source_schema='public';

  IF c_observations<>n_observations OR c_actions<>n_actions OR c_deadlines<>n_deadlines
  THEN RAISE EXCEPTION 'Incomplete case archive capture; rollback required'; END IF;

  RETURN jsonb_build_object('case_history_observations',n_observations,
    'case_history_actions',n_actions,'case_history_deadlines',n_deadlines);
END $$;
REVOKE ALL ON FUNCTION private.run_case_history_30d(integer) FROM PUBLIC,anon,authenticated,service_role,marketplace_retention_archive;

-- Keep existing policy and its full original behavior. A batch with eligible
-- messages finishes the message phase first. When that phase is empty, the same
-- registered rule can compact a bounded case-history batch.
ALTER FUNCTION private.run_message_retention_7_30d(integer) RENAME TO run_message_retention_7_30d_before_case_history;
CREATE FUNCTION private.run_message_retention_7_30d(p_limit integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE result jsonb;
BEGIN
  result:=private.run_message_retention_7_30d_before_case_history(p_limit);
  IF NOT EXISTS(SELECT 1 FROM private.retention_archive_config WHERE singleton AND case_history_enabled)
    OR coalesce((result->>'conversations')::bigint,0)>0
  THEN RETURN result; END IF;
  RETURN result||private.run_case_history_30d(least(p_limit,25));
END $$;
REVOKE ALL ON FUNCTION private.run_message_retention_7_30d(integer),
  private.run_message_retention_7_30d_before_case_history(integer)
  FROM PUBLIC,anon,authenticated,service_role,marketplace_retention_archive;
UPDATE private.retention_archive_rules
SET handler='private.run_message_retention_7_30d(integer)'::regprocedure
WHERE rule_key='retention_messages_7_30d'
  AND handler='private.run_message_retention_7_30d_before_case_history(integer)'::regprocedure
  AND pending_batch IS NULL;

DO $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM private.retention_archive_rules WHERE rule_key='retention_messages_7_30d'
      AND handler='private.run_message_retention_7_30d(integer)'::regprocedure AND pending_batch IS NULL)
  THEN RAISE EXCEPTION 'Message policy wrapper not registered'; END IF;
END $$;

-- GMUD: corrigir marcadores históricos sem modificar outro tipo de evento.
-- Guard against a different production baseline. The preceding preparation
-- remains atomic with this replacement; no data cleanup executes at install.
DO $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM private.retention_archive_rules WHERE rule_key='operational_7d' AND enabled AND pending_batch IS NULL AND handler='private.run_operational_retention_7d(integer)'::regprocedure)
  THEN RAISE EXCEPTION 'Operational retention baseline unavailable'; END IF;
  IF (SELECT md5(replace(prosrc,chr(13),'')) FROM pg_proc WHERE oid='private.run_operational_retention_7d_before_archive(integer)'::regprocedure) IS DISTINCT FROM 'dab08162aed6841ddcfb59aaabb9d9c8'
    OR md5(pg_get_viewdef('private.retention_incoming_7d'::regclass,true)) IS DISTINCT FROM '7d8a5f423d4524aa3927b6160bc42c86'
  THEN RAISE EXCEPTION 'Operational retention baseline changed; review migration'; END IF;
END $$;
ALTER TABLE private.retention_archive_config ADD COLUMN stale_incoming_locks_enabled boolean NOT NULL DEFAULT false;

CREATE OR REPLACE VIEW private.retention_incoming_7d WITH (security_invoker = true) AS
SELECT a.id, a.processed_at
FROM public.marketplace_activities a
WHERE a.status = 'processed' AND a.processed_at < now() - interval '7 days'
  AND a.received_at < now() - interval '7 days' AND (
    a.locked_at IS NULL OR (
      EXISTS (SELECT 1 FROM private.retention_archive_config c WHERE c.singleton AND c.archive_required AND c.stale_incoming_locks_enabled)
      AND a.locked_at <= a.processed_at AND a.venda_id IS NOT NULL
      AND ((a.marketplace='mercado_livre' AND a.event_type IN ('orders_v2','shipments'))
        OR (a.marketplace='shopee' AND a.event_type IN ('3','4','15','30','37','47')))
    )
  )
  AND a.retention_compacted_at IS NULL
  AND a.processing_error IS NULL
  AND (
    (a.event_type = 'case_reconcile' AND a.marketplace IN ('mercado_livre','shopee'))
    OR (a.marketplace = 'mercado_livre' AND (
      a.event_type IN ('items','user_products','user_products_families','stock-locations','items_prices',
        'price_suggestion','catalog_item_competition_status','questions','messages','conversation_sync','flex-handshakes','public_candidates')
      OR (a.event_type IN ('orders_v2','shipments') AND a.venda_id IS NOT NULL)
    ))
    OR (a.marketplace = 'shopee' AND (
      a.event_type = '10'
      OR (a.event_type IN ('3','4','15','30','37','47') AND a.venda_id IS NOT NULL)
    ))
  )
  AND NOT EXISTS (
    SELECT 1 FROM public.marketplace_case_observations o
    WHERE split_part(o.source_key, ':', 1) = a.id::text
  )
  AND NOT EXISTS (
    SELECT 1 FROM public.marketplace_activity_history h
    WHERE h.activity_id = a.id AND h.created_at >= now() - interval '7 days'
  );

CREATE OR REPLACE FUNCTION private.run_operational_retention_7d_before_archive(p_limit integer DEFAULT 500)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
 SET lock_timeout TO '2s'
AS $function$
DECLARE
  v_limit integer := greatest(1,least(coalesce(p_limit,500),2000));
  v_cutoff timestamptz := now()-interval '7 days';
  v_in uuid[]; v_out uuid[]; v_runs uuid[]; v_standalone uuid[];
  v_in_count bigint := 0; v_out_count bigint := 0;
  v_in_history bigint := 0; v_out_history bigint := 0;
  v_run_count bigint := 0; v_log_count bigint := 0; v_cron_count bigint := 0;
  v_db_bytes bigint;
  v_stale uuid[] := ARRAY[]::uuid[];
  v_stale_count bigint := 0;
  v_stale_captured bigint := 0;
  v_stale_active boolean := false;
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtextextended('marketplace-operational-retention-7d',0)) THEN
    RETURN jsonb_build_object('skipped','another_retention_batch');
  END IF;

  -- Delete old successful operational logs first. No changes to failed runs or
  -- error/warning logs; never delete the last finished result used by Painel.
  SELECT array_agg(id) INTO v_runs FROM (
    SELECT r.id FROM public.pipeline_runs r JOIN private.retention_pipeline_runs_7d e ON e.id=r.id
    ORDER BY e.finished_at,r.id LIMIT v_limit FOR UPDATE OF r SKIP LOCKED
  ) s;
  DELETE FROM public.pipeline_runs r USING private.retention_pipeline_runs_7d e
    WHERE r.id=e.id AND r.id=ANY(v_runs) AND r.status='done';
  GET DIAGNOSTICS v_run_count = ROW_COUNT;

  SELECT array_agg(id) INTO v_standalone FROM (
    SELECT l.id FROM public.pipeline_logs l JOIN private.retention_pipeline_logs_7d e ON e.id=l.id
    ORDER BY e.created_at,l.id LIMIT v_limit FOR UPDATE OF l SKIP LOCKED
  ) s;
  DELETE FROM public.pipeline_logs l USING private.retention_pipeline_logs_7d e
    WHERE l.id=e.id AND l.id=ANY(v_standalone);
  GET DIAGNOSTICS v_log_count = ROW_COUNT;

  DELETE FROM cron.job_run_details d WHERE d.runid IN (
    SELECT runid FROM cron.job_run_details WHERE status='succeeded' AND end_time<v_cutoff
    ORDER BY end_time,runid LIMIT v_limit*5 FOR UPDATE SKIP LOCKED
  );
  GET DIAGNOSTICS v_cron_count = ROW_COUNT;

  -- Rewriting payloads creates new MVCC tuple versions. When quota pressure is
  -- extreme, stop that part of the batch rather than allocate more table pages.
  SELECT sum(pg_database_size(datname))::bigint INTO v_db_bytes FROM pg_database;
  IF v_db_bytes IS NULL OR v_db_bytes >= 490000000 THEN
    RETURN jsonb_build_object('cutoff',v_cutoff,'pipeline_runs',v_run_count,
      'pipeline_standalone_logs',v_log_count,'cron_success_logs',v_cron_count,
      'skipped_payloads','database_size_guard','database_bytes',v_db_bytes);
  END IF;

  -- Existing normal receipts keep priority and the same batch limit.
  SELECT array_agg(id) INTO v_in FROM (
    SELECT a.id FROM public.marketplace_activities a JOIN private.retention_incoming_7d e ON e.id=a.id
    WHERE a.locked_at IS NULL
    ORDER BY e.processed_at,a.id LIMIT v_limit FOR UPDATE OF a SKIP LOCKED
  ) s;
  -- Historical marker correction is only available inside the existing VPS
  -- archive transaction. No standalone UPDATE/reset, no requeue, no new job.
  SELECT EXISTS (
    SELECT 1 FROM private.retention_archive_config c
    JOIN private.retention_archive_rules r ON r.rule_key='operational_7d'
    WHERE c.singleton AND c.archive_required AND c.stale_incoming_locks_enabled
      AND r.enabled AND r.pending_batch::text=current_setting('app.retention_archive_batch',true)
  ) INTO v_stale_active;
  IF v_stale_active AND coalesce(cardinality(v_in),0)<v_limit THEN
    SELECT coalesce(array_agg(id),ARRAY[]::uuid[]) INTO v_stale FROM (
      SELECT a.id FROM public.marketplace_activities a JOIN private.retention_incoming_7d e ON e.id=a.id
      WHERE a.locked_at IS NOT NULL AND a.locked_at<=a.processed_at
      ORDER BY e.processed_at,a.id LIMIT least(250,v_limit-coalesce(cardinality(v_in),0))
      FOR UPDATE OF a SKIP LOCKED
    ) s;
  END IF;
  v_in:=coalesce(v_in,ARRAY[]::uuid[])||v_stale;
  -- Recheck the current row after taking its lock. Clear the obsolete marker
  -- and compact together; the existing capture trigger records the original
  -- payload and original locked_at in ONE OLD row before acknowledgment.
  WITH changed AS (
    UPDATE public.marketplace_activities a
    SET raw_payload='{}'::jsonb, retention_compacted_at=now(), locked_at=NULL
    WHERE a.id=ANY(v_in) AND EXISTS (SELECT 1 FROM private.retention_incoming_7d e WHERE e.id=a.id)
      AND a.status='processed'
      AND (a.locked_at IS NULL OR (v_stale_active AND a.id=ANY(v_stale) AND a.locked_at<=a.processed_at))
      AND a.retention_compacted_at IS NULL AND a.processing_error IS NULL
      AND NOT EXISTS (SELECT 1 FROM public.marketplace_activity_history h WHERE h.activity_id=a.id AND h.created_at>=v_cutoff)
    RETURNING a.id
  )
  SELECT count(*),count(*) FILTER(WHERE id=ANY(v_stale)) INTO v_in_count,v_stale_count FROM changed;
  IF v_stale_count>0 THEN
    SELECT count(*) INTO v_stale_captured FROM pg_temp.marketplace_retention_capture t
      WHERE t.source_schema='public' AND t.source_table='marketplace_activities' AND t.operation='update'
        AND (t.source_key::jsonb #>> '{}')::uuid=ANY(v_stale)
        AND (t.payload_json::jsonb)->>'locked_at' IS NOT NULL;
    IF v_stale_captured<>v_stale_count THEN
      RAISE EXCEPTION 'Incomplete stale lock archive capture; rollback required';
    END IF;
  END IF;

  SELECT array_agg(id) INTO v_out FROM (
    SELECT a.id FROM public.outgoing_marketplace_activities a JOIN private.retention_outgoing_7d e ON e.id=a.id
    ORDER BY e.processed_at,a.id LIMIT v_limit FOR UPDATE OF a SKIP LOCKED
  ) s;
  UPDATE public.outgoing_marketplace_activities a
  SET previous_data='{}'::jsonb, requested_data='{}'::jsonb,
      -- Keep the result identity/status used by callers polling this receipt.
      confirmed_data=CASE WHEN a.deduplication_key IS NOT NULL OR a.photo_confirmation IS NOT NULL THEN a.confirmed_data
        WHEN jsonb_typeof(a.confirmed_data)='object' THEN
        jsonb_strip_nulls(jsonb_build_object('id',a.confirmed_data->'id','listingId',a.confirmed_data->'listingId',
          'status',a.confirmed_data->'status','quantity',a.confirmed_data->'quantity','stock',a.confirmed_data->'stock',
          'available_quantity',a.confirmed_data->'available_quantity')) ELSE NULL END,
      retention_compacted_at=now()
  WHERE a.id=ANY(v_out) AND EXISTS (SELECT 1 FROM private.retention_outgoing_7d e WHERE e.id=a.id)
    AND a.status='completed' AND a.remote_execution_state='not_started'
    AND a.processing_started_at IS NULL AND a.photo_next_at IS NULL AND a.photo_lease_at IS NULL
    AND a.retention_compacted_at IS NULL AND a.processing_error IS NULL
    AND NOT EXISTS (SELECT 1 FROM public.outgoing_marketplace_activity_history h WHERE h.activity_id=a.id AND h.created_at>=v_cutoff);
  GET DIAGNOSTICS v_out_count = ROW_COUNT;

  -- Redeliveries can append history to an existing compact receipt; remove
  -- those old entries too, bounded independently, without touching active data.
  WITH old AS (
    SELECT h.id FROM public.marketplace_activity_history h JOIN public.marketplace_activities a ON a.id=h.activity_id
      WHERE a.retention_compacted_at IS NOT NULL AND a.status='processed' AND h.created_at<v_cutoff
      ORDER BY h.created_at,h.id LIMIT v_limit*5 FOR UPDATE OF h SKIP LOCKED
  ), removed AS (DELETE FROM public.marketplace_activity_history h USING old WHERE h.id=old.id RETURNING 1)
  SELECT v_in_history+count(*) INTO v_in_history FROM removed;
  WITH old AS (
    SELECT h.id FROM public.outgoing_marketplace_activity_history h JOIN public.outgoing_marketplace_activities a ON a.id=h.activity_id
      WHERE a.retention_compacted_at IS NOT NULL AND a.status='completed' AND h.created_at<v_cutoff
      ORDER BY h.created_at,h.id LIMIT v_limit*5 FOR UPDATE OF h SKIP LOCKED
  ), removed AS (DELETE FROM public.outgoing_marketplace_activity_history h USING old WHERE h.id=old.id RETURNING 1)
  SELECT v_out_history+count(*) INTO v_out_history FROM removed;

  RETURN jsonb_build_object('cutoff',v_cutoff,'incoming_receipts',v_in_count,'incoming_history',v_in_history,'incoming_stale_locks_cleared',v_stale_count,
    'outgoing_receipts',v_out_count,'outgoing_history',v_out_history,'pipeline_runs',v_run_count,
    'pipeline_standalone_logs',v_log_count,'cron_success_logs',v_cron_count,'database_bytes_before_compaction',v_db_bytes);
END;
$function$;

-- GMUD_ACTIVATION_AFTER_HOMOLOGATION
-- Anexar à mesma migration candidata somente depois de homologar no banco de teste.
-- Não executar diretamente em produção.
SET LOCAL lock_timeout='1s';
SET LOCAL search_path=pg_catalog;
DO $$
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtextextended('marketplace-retention-archive',0)) THEN
    RAISE EXCEPTION 'Archive busy; retry later';
  END IF;
  IF NOT pg_try_advisory_xact_lock(hashtextextended('marketplace-operational-retention-7d',0)) THEN
    RAISE EXCEPTION 'Operational archive busy; retry later';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM private.retention_archive_config WHERE singleton AND archive_required)
    OR NOT EXISTS(SELECT 1 FROM private.retention_archive_rules WHERE rule_key='retention_messages_7_30d'
      AND enabled AND pending_batch IS NULL AND handler='private.run_message_retention_7_30d(integer)'::regprocedure)
    OR NOT EXISTS(SELECT 1 FROM private.retention_archive_rules WHERE rule_key='operational_7d' AND enabled AND pending_batch IS NULL AND handler='private.run_operational_retention_7d(integer)'::regprocedure)
    OR (SELECT count(*) FROM private.retention_archive_sources s JOIN pg_trigger t ON t.tgrelid=s.source_relation
      WHERE s.source_schema='public' AND s.source_table IN ('marketplace_case_observations','marketplace_case_actions','marketplace_case_deadlines')
      AND t.tgname='marketplace_retention_capture' AND t.tgenabled IN ('O','A')
      AND t.tgfoid='private.capture_retention_archive_row()'::regprocedure)<>3
  THEN RAISE EXCEPTION 'Archive preparation not verified'; END IF;
  UPDATE private.retention_archive_config SET case_history_enabled=true, stale_incoming_locks_enabled=true WHERE singleton;
END $$;
