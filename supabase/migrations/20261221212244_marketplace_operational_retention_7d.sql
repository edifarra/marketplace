-- GMUD: seven-day operational retention. Installation is non-destructive.
-- Existing activity IDs and unique keys remain as compact receipts; their
-- payloads are no longer needed by the normal worker after terminal success.
-- No changes to sales, products, inventory, finance, conversations or cases.
ALTER TABLE public.marketplace_activities ADD COLUMN IF NOT EXISTS retention_compacted_at timestamptz;
ALTER TABLE public.outgoing_marketplace_activities ADD COLUMN IF NOT EXISTS retention_compacted_at timestamptz;

-- A compacted receipt must never enter a queue again, even via a direct retry.
CREATE FUNCTION private.protect_compacted_marketplace_receipt() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
  IF OLD.retention_compacted_at IS NOT NULL AND
     (NEW.status IS DISTINCT FROM OLD.status OR NEW.retention_compacted_at IS DISTINCT FROM OLD.retention_compacted_at)
  THEN RAISE EXCEPTION 'Compacted marketplace receipt cannot be requeued'; END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.protect_compacted_marketplace_receipt() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER protect_compacted_incoming_receipt BEFORE UPDATE ON public.marketplace_activities
  FOR EACH ROW EXECUTE FUNCTION private.protect_compacted_marketplace_receipt();
CREATE TRIGGER protect_compacted_outgoing_receipt BEFORE UPDATE ON public.outgoing_marketplace_activities
  FOR EACH ROW EXECUTE FUNCTION private.protect_compacted_marketplace_receipt();

-- One common predicate for preview and execution. Deliberate allowlist: do not
-- compact financial imports/payments/NF-e, case provenance, unknown event types,
-- or order/shipment events that lack a persisted sale link.
CREATE VIEW private.retention_incoming_7d WITH (security_invoker = true) AS
SELECT a.id, a.processed_at
FROM public.marketplace_activities a
WHERE a.status = 'processed' AND a.processed_at < now() - interval '7 days'
  AND a.received_at < now() - interval '7 days' AND a.locked_at IS NULL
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

CREATE VIEW private.retention_outgoing_7d WITH (security_invoker = true) AS
SELECT a.id, a.processed_at
FROM public.outgoing_marketplace_activities a
WHERE a.status = 'completed' AND a.processed_at < now() - interval '7 days'
  AND greatest(a.created_at,a.updated_at) < now() - interval '7 days'
  AND a.retention_compacted_at IS NULL AND a.processing_error IS NULL
  AND a.processing_started_at IS NULL
  AND a.remote_execution_state = 'not_started'
  AND a.photo_next_at IS NULL AND a.photo_lease_at IS NULL
  AND (a.photo_confirmation IS NULL OR a.photo_confirmation->>'state' = 'confirmed')
  AND a.activity_type IN ('stock_update','listing_create','listing_update','listing_delete')
  AND NOT EXISTS (
    SELECT 1 FROM public.outgoing_marketplace_activity_history h
    WHERE h.activity_id = a.id AND h.created_at >= now() - interval '7 days'
  );

-- Preserve every failure and the latest successful execution per stage,
-- plus all non-successful runs, and runs with warning/error history.
CREATE VIEW private.retention_pipeline_runs_7d WITH (security_invoker = true) AS
SELECT r.id, r.finished_at
FROM public.pipeline_runs r
WHERE r.status = 'done' AND r.finished_at < now() - interval '7 days'
  AND r.created_at < now() - interval '7 days'
  AND EXISTS (
    SELECT 1 FROM public.pipeline_runs n WHERE n.stage = r.stage AND n.finished_at IS NOT NULL
      AND n.status='done'
      AND (n.finished_at,n.created_at,n.id) > (r.finished_at,r.created_at,r.id)
  )
  AND NOT EXISTS (
    SELECT 1 FROM public.pipeline_logs l WHERE l.run_id = r.id
      AND (l.created_at >= now() - interval '7 days' OR lower(l.level) NOT IN ('info','debug'))
  );

CREATE VIEW private.retention_pipeline_logs_7d WITH (security_invoker = true) AS
SELECT l.id, l.created_at
FROM public.pipeline_logs l
WHERE l.run_id IS NULL AND l.created_at < now() - interval '7 days'
  AND lower(l.level) IN ('info','debug')
  AND coalesce(l.payload->>'status','done') IN ('done','success','completed','processed');

REVOKE ALL ON private.retention_incoming_7d, private.retention_outgoing_7d,
  private.retention_pipeline_runs_7d, private.retention_pipeline_logs_7d FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION private.preview_operational_retention_7d() RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object(
    'cutoff',now()-interval '7 days',
    'incoming_receipts',(SELECT count(*) FROM private.retention_incoming_7d),
    'incoming_history',(SELECT count(*) FROM public.marketplace_activity_history h JOIN private.retention_incoming_7d a ON a.id=h.activity_id),
    'outgoing_receipts',(SELECT count(*) FROM private.retention_outgoing_7d),
    'outgoing_history',(SELECT count(*) FROM public.outgoing_marketplace_activity_history h JOIN private.retention_outgoing_7d a ON a.id=h.activity_id),
    'pipeline_runs',(SELECT count(*) FROM private.retention_pipeline_runs_7d),
    'pipeline_linked_logs',(SELECT count(*) FROM public.pipeline_logs l JOIN private.retention_pipeline_runs_7d r ON r.id=l.run_id),
    'pipeline_standalone_logs',(SELECT count(*) FROM private.retention_pipeline_logs_7d),
    'cron_success_logs',(SELECT count(*) FROM cron.job_run_details WHERE status='succeeded' AND end_time<now()-interval '7 days'),
    'incoming_history_already_compacted',(SELECT count(*) FROM public.marketplace_activity_history h JOIN public.marketplace_activities a ON a.id=h.activity_id WHERE a.retention_compacted_at IS NOT NULL AND h.created_at<now()-interval '7 days'),
    'outgoing_history_already_compacted',(SELECT count(*) FROM public.outgoing_marketplace_activity_history h JOIN public.outgoing_marketplace_activities a ON a.id=h.activity_id WHERE a.retention_compacted_at IS NOT NULL AND h.created_at<now()-interval '7 days'),
    'incoming_already_compacted',(SELECT count(*) FROM public.marketplace_activities WHERE retention_compacted_at IS NOT NULL),
    'outgoing_already_compacted',(SELECT count(*) FROM public.outgoing_marketplace_activities WHERE retention_compacted_at IS NOT NULL)
  );
$$;
REVOKE ALL ON FUNCTION private.preview_operational_retention_7d() FROM PUBLIC, anon, authenticated, service_role;

-- The cron is inactive at installation; run only after a fresh preview,
-- recoverable backup, verified frontend deployment and explicit activation.
-- Single small transaction per invocation; SKIP LOCKED protects live activity.
-- Each successful batch actually deletes histories, but preserves stable parent
-- identities and dedup keys. No giant new receipt table near the 500 MB quota.
CREATE FUNCTION private.run_operational_retention_7d(p_limit integer DEFAULT 500) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog SET lock_timeout = '2s' AS $$
DECLARE
  v_limit integer := greatest(1,least(coalesce(p_limit,500),2000));
  v_cutoff timestamptz := now()-interval '7 days';
  v_in uuid[]; v_out uuid[]; v_runs uuid[]; v_standalone uuid[];
  v_in_count bigint := 0; v_out_count bigint := 0;
  v_in_history bigint := 0; v_out_history bigint := 0;
  v_run_count bigint := 0; v_log_count bigint := 0; v_cron_count bigint := 0;
  v_db_bytes bigint;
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
  SELECT sum(pg_database_size(datname))::bigint INTO v_db_bytes FROM pg_database WHERE datallowconn;
  IF v_db_bytes IS NULL OR v_db_bytes >= 490000000 THEN
    RETURN jsonb_build_object('cutoff',v_cutoff,'pipeline_runs',v_run_count,
      'pipeline_standalone_logs',v_log_count,'cron_success_logs',v_cron_count,
      'skipped_payloads','database_size_guard','database_bytes',v_db_bytes);
  END IF;

  SELECT array_agg(id) INTO v_in FROM (
    SELECT a.id FROM public.marketplace_activities a JOIN private.retention_incoming_7d e ON e.id=a.id
    ORDER BY e.processed_at,a.id LIMIT v_limit FOR UPDATE OF a SKIP LOCKED
  ) s;
  -- Recheck the current row after taking its lock. An incoming redelivery
  -- that already committed a recent history prevents compaction.
  UPDATE public.marketplace_activities a
  SET raw_payload='{}'::jsonb, retention_compacted_at=now()
  WHERE a.id=ANY(v_in) AND EXISTS (SELECT 1 FROM private.retention_incoming_7d e WHERE e.id=a.id)
    AND a.status='processed' AND a.locked_at IS NULL
    AND a.retention_compacted_at IS NULL AND a.processing_error IS NULL
    AND NOT EXISTS (SELECT 1 FROM public.marketplace_activity_history h WHERE h.activity_id=a.id AND h.created_at>=v_cutoff);
  GET DIAGNOSTICS v_in_count = ROW_COUNT;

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

  RETURN jsonb_build_object('cutoff',v_cutoff,'incoming_receipts',v_in_count,'incoming_history',v_in_history,
    'outgoing_receipts',v_out_count,'outgoing_history',v_out_history,'pipeline_runs',v_run_count,
    'pipeline_standalone_logs',v_log_count,'cron_success_logs',v_cron_count,'database_bytes_before_compaction',v_db_bytes);
END;
$$;
REVOKE ALL ON FUNCTION private.run_operational_retention_7d(integer) FROM PUBLIC, anon, authenticated, service_role;

-- Make the previous SQL retention harmless even if invoked by an old job.
CREATE OR REPLACE FUNCTION private.cleanup_marketplace_activities_weekly() RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('skipped','replaced_by_operational_retention_7d');
$$;
REVOKE ALL ON FUNCTION private.cleanup_marketplace_activities_weekly() FROM PUBLIC, anon, authenticated, service_role;

-- Only the retention job is modified; worker, pipeline, Telegram jobs untouched.
DO $$
DECLARE j record; new_job bigint;
BEGIN
  FOR j IN SELECT jobid FROM cron.job WHERE command LIKE '%private.cleanup_marketplace_activities_weekly%' LOOP
    PERFORM cron.alter_job(job_id:=j.jobid,active:=false);
  END LOOP;
  new_job := cron.schedule('marketplace-operational-retention-7d','0 6 * * *',
    'SELECT private.run_operational_retention_7d(2000);');
  PERFORM cron.alter_job(job_id:=new_job,active:=false);
END;
$$;
