-- GMUD: financial history 90d, finalized sales 120d.
-- No data mutation at migration time. The existing VPS archive owns execution.
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM private.retention_archive_config WHERE singleton AND archive_required)
 THEN RAISE EXCEPTION 'Active VPS archive required'; END IF;
END $$;
ALTER TABLE public.venda ADD COLUMN retention_archived_at timestamptz;
ALTER TABLE public.financial_import_runs ADD COLUMN retention_archived_at timestamptz;
SELECT private.register_retention_archive_source('public.venda','id',true);
SELECT private.register_retention_archive_source('public.venda_item','id',true);
SELECT private.register_retention_archive_source('public.financial_statement_entries','id');
SELECT private.register_retention_archive_source('public.financial_api_responses','id');
SELECT private.register_retention_archive_source('public.financial_import_runs','id',true);
SELECT private.register_retention_archive_source('public.marketplace_payment_finance_history','id');
-- An order refresh may restore an official payload. Make it eligible again
-- rather than ignoring the new version. The existing UUID and all FKs remain.
CREATE FUNCTION private.reset_sale_retention_marker() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF OLD.retention_archived_at IS NOT NULL AND NEW.retention_archived_at IS NOT DISTINCT FROM OLD.retention_archived_at
   AND (NEW.raw_data IS DISTINCT FROM OLD.raw_data OR NEW.status_id IS DISTINCT FROM OLD.status_id
   OR NEW.status_original IS DISTINCT FROM OLD.status_original OR NEW.inventory_reserved IS DISTINCT FROM OLD.inventory_reserved
   OR NEW.physical_stock_deducted IS DISTINCT FROM OLD.physical_stock_deducted)
 THEN NEW.retention_archived_at:=NULL; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER reset_sale_retention_marker BEFORE UPDATE ON public.venda
 FOR EACH ROW EXECUTE FUNCTION private.reset_sale_retention_marker();

-- Use identifiers, order, item order, shipment and pack; never match an
-- unrelated account by an unscoped order number.
CREATE VIEW private.retention_sales_keys AS
 SELECT v.id, v.marketplace, CASE WHEN v.raw_data->>'marketplace_account_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (v.raw_data->>'marketplace_account_id')::uuid END AS account_id,
 ARRAY(SELECT DISTINCT k FROM unnest(ARRAY[v.order_id,v.shipment_id,
   v.raw_data#>>'{payload,order,id}',v.raw_data#>>'{payload,order,pack_id}',
   v.raw_data#>>'{payload,order,order_sn}',
   v.raw_data#>>'{payload,shipment,id}']
   || ARRAY(SELECT i.order_id FROM public.venda_item i WHERE i.venda_id=v.id)
   || ARRAY(SELECT f.identifier_value FROM public.venda_financeiro_identificadores f
      WHERE f.venda_id=v.id AND f.marketplace_account_id::text=v.raw_data->>'marketplace_account_id')
   || ARRAY(SELECT p.payment_id FROM public.marketplace_payment_finance p WHERE p.sale_id=v.id)
 ) k WHERE nullif(k,'') IS NOT NULL) AS keys
 FROM public.venda v;

CREATE FUNCTION private.retention_finance_entry_matches(e public.financial_statement_entries, keys text[])
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT coalesce(e.external_id=ANY(keys) OR split_part(e.external_id,':',1)=ANY(keys)
  OR e.original_payload->>'ORDER_ID'=ANY(keys) OR e.original_payload->>'SOURCE_ID'=ANY(keys)
  OR e.original_payload->>'order_id'=ANY(keys) OR e.original_payload->>'source_id'=ANY(keys)
  OR e.original_payload->>'order_sn'=ANY(keys) OR e.original_payload->>'payment_id'=ANY(keys)
  OR e.original_payload#>>'{order,id}'=ANY(keys),false)
$$;

-- Current reconciliation and pending cases stay protected, including orphan
-- payments. Refund evidence is still used by the dedicated post-sale page.
CREATE VIEW private.retention_finance_protected_sales AS
 SELECT v.id, k.account_id, k.keys, v.data_venda
 FROM public.venda v JOIN private.retention_sales_keys k USING(id)
 LEFT JOIN public.status_venda s ON s.id=v.status_id
 WHERE s.final_status IS DISTINCT FROM true OR v.inventory_reserved IS DISTINCT FROM false
 OR (v.data_venda >= '2026-10-01 03:00:00+00'::timestamptz AND NOT (
  coalesce(v.raw_data#>>'{financial_capture,state}'='complete'
    AND jsonb_typeof(v.raw_data#>'{financial_capture,commercial_net}')='number'
    AND nullif(v.raw_data#>>'{financial_capture,effective_release_at}','') IS NOT NULL,false)
  OR coalesce(v.raw_data#>>'{shopee_finance,settlement,state}' IN ('confirmed','confirmed_adjusted','confirmed_by_release')
    AND jsonb_typeof(v.raw_data#>'{shopee_finance,settlement,netCents}')='number'
    AND nullif(v.raw_data#>>'{shopee_finance,settlement,releaseTime}','') IS NOT NULL,false)
 ))
 OR EXISTS(SELECT 1 FROM public.marketplace_cases c WHERE
   (c.venda_id=v.id OR c.venda_item_id IN(SELECT i.id FROM public.venda_item i WHERE i.venda_id=v.id)
    OR (c.marketplace_account_id=k.account_id AND c.order_id=ANY(k.keys)))
   AND (c.needs_action IS DISTINCT FROM false OR lower(coalesce(c.status,'')) NOT IN ('closed','cancelled','canceled','resolved','completed')))
 OR EXISTS(SELECT 1 FROM public.marketplace_payment_finance p WHERE
   (p.sale_id=v.id OR (p.account_id=k.account_id AND (p.order_id_official=ANY(k.keys) OR p.payment_id=ANY(k.keys))))
   AND (p.status IS NULL OR p.status NOT IN ('approved','refunded','cancelled','rejected')
    OR p.status='refunded' OR (p.status='approved' AND p.effective_release_at IS NULL)));

CREATE VIEW private.retention_sales_candidates AS
 WITH protected_finance AS MATERIALIZED (SELECT id FROM private.retention_finance_protected_sales),
 old_keys AS MATERIALIZED (SELECT k.* FROM private.retention_sales_keys k JOIN public.venda v USING(id)
   WHERE v.data_venda<statement_timestamp()-interval '120 days')
 SELECT v.id,v.data_venda,v.marketplace,
  CASE
  WHEN v.data_venda IS NULL OR v.data_venda>=statement_timestamp()-interval '120 days' THEN 'recent'
  WHEN v.retention_archived_at IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.venda_item i WHERE i.venda_id=v.id AND i.raw_data->>'retention_compacted' IS DISTINCT FROM 'true') THEN 'archived'
  WHEN k.account_id IS NULL OR nullif(v.order_id,'') IS NULL OR jsonb_typeof(v.raw_data) IS DISTINCT FROM 'object' THEN 'identity'
  WHEN NOT coalesce(s.final_status AND lower(v.status_original) IN ('delivered','completed','cancelled','refunded','invalid')
    AND v.marketplace IN ('mercado_livre','shopee'),false) OR v.inventory_reserved IS DISTINCT FROM false THEN 'operational'
  -- Legacy stock audit discrepancies alone no longer block archival.
  -- Keep identity/payload integrity and require successful audit for the new regime.
  WHEN NOT EXISTS(SELECT 1 FROM public.venda_item i WHERE i.venda_id=v.id)
    OR EXISTS(SELECT 1 FROM public.venda_item i WHERE i.venda_id=v.id AND jsonb_typeof(i.raw_data) IS DISTINCT FROM 'object') THEN 'item_integrity'
  WHEN v.data_venda >= '2026-10-01 03:00:00+00'::timestamptz AND (
    EXISTS(SELECT 1 FROM public.venda_estoque_auditoria a WHERE a.venda_id=v.id AND a.status IS DISTINCT FROM 'success')
    OR EXISTS(SELECT 1 FROM public.venda_item i WHERE i.venda_id=v.id AND NOT EXISTS(
        SELECT 1 FROM public.venda_estoque_auditoria a WHERE a.venda_id=v.id AND a.sku=i.sku AND a.status='success'))) THEN 'stock'
  WHEN EXISTS(SELECT 1 FROM public.marketplace_cases c WHERE
   (c.venda_id=v.id OR c.venda_item_id IN(SELECT i.id FROM public.venda_item i WHERE i.venda_id=v.id)
    OR (c.marketplace_account_id=k.account_id AND c.order_id=ANY(k.keys)))
   AND (c.needs_action IS DISTINCT FROM false OR lower(coalesce(c.status,'')) NOT IN ('closed','cancelled','canceled','resolved','completed')
    OR coalesce(c.official_updated_at,c.created_at)>=statement_timestamp()-interval '30 days')) THEN 'claim'
  WHEN EXISTS(SELECT 1 FROM public.marketplace_conversations c WHERE c.marketplace_account_id=k.account_id
    AND (c.order_id=ANY(k.keys) OR c.pack_id=ANY(k.keys))
    AND (c.requires_response IS DISTINCT FROM false OR c.unread IS TRUE OR c.last_message_at>=statement_timestamp()-interval '30 days'))
    OR EXISTS(SELECT 1 FROM public.marketplace_activities a WHERE
    (a.venda_id=v.id OR (a.marketplace=v.marketplace AND a.order_id=ANY(k.keys))) AND a.status IS DISTINCT FROM 'processed')
    OR EXISTS(SELECT 1 FROM public.outgoing_marketplace_activities a WHERE a.marketplace_account_id=k.account_id
    AND (a.source_id=v.id::text OR a.source_id=ANY(k.keys)) AND a.status IS DISTINCT FROM 'processed' AND a.status IS DISTINCT FROM 'sent') THEN 'queue_or_chat'
  WHEN EXISTS(SELECT 1 FROM protected_finance p WHERE p.id=v.id) THEN 'finance_pending'
  WHEN EXISTS(SELECT 1 FROM public.marketplace_payment_finance p WHERE
    (p.sale_id=v.id OR (p.account_id=k.account_id AND (p.order_id_official=ANY(k.keys) OR p.payment_id=ANY(k.keys))))
    AND greatest(p.approved_at,p.effective_release_at,p.api_updated_at,p.predicted_release_at)>=statement_timestamp()-interval '90 days')
   OR EXISTS(SELECT 1 FROM public.financial_statement_entries e WHERE e.account_id=k.account_id
    AND e.occurred_at>=statement_timestamp()-interval '90 days' AND private.retention_finance_entry_matches(e,k.keys))
   OR EXISTS(SELECT 1 FROM public.marketplace_payment_finance_history h WHERE
     (h.sale_id=v.id OR (h.account_id=k.account_id AND (h.order_id_official=ANY(k.keys) OR h.payment_id=ANY(k.keys))))
      AND h.observed_at>=statement_timestamp()-interval '90 days')
   OR v.data_liberacao>=statement_timestamp()-interval '90 days' THEN 'finance_recent'
  ELSE 'eligible' END AS reason
 FROM public.venda v JOIN old_keys k USING(id)
 LEFT JOIN public.status_venda s ON s.id=v.status_id;

-- Only remove the clearly duplicated per-item order/shipping payload, not the
-- parent official order/payment data or listing identity. Preserve unknowable
-- keys rather than silently discard them.
CREATE FUNCTION private.retention_compact_sale_item(p jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
 SELECT (p-ARRAY['notification','shipment','shipmentHistory','shipmentItems','shipmentSla','shopeeHistory','trackingInfo','recovery','order'])
 || CASE WHEN jsonb_typeof(p->'order')='object' THEN jsonb_build_object('order',
      jsonb_strip_nulls(jsonb_build_object('id',p#>'{order,id}','order_sn',p#>'{order,order_sn}',
       'pack_id',p#>'{order,pack_id}','item_list',p#>'{order,item_list}','order_items',p#>'{order,order_items}')))
    WHEN p?'order' THEN jsonb_build_object('order',p->'order') ELSE '{}'::jsonb END
 || '{"retention_compacted":true}'::jsonb
$$;
CREATE FUNCTION private.retention_compact_sale(p jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
 -- Keep official logistics timeline and order/financial evidence on the
 -- reference row. Only discard redundant callback/recovery debug data.
 SELECT CASE WHEN jsonb_typeof(p->'payload')='object' THEN
   jsonb_set(p - 'shopee_shipping_arranged_response','{payload}',(p->'payload')-ARRAY['notification','recovery'])
 ELSE p END
$$;

CREATE FUNCTION private.run_sale_retention_120d(p_limit integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE ids uuid[]; sales integer:=0; items integer:=0; captured integer;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM private.retention_archive_config WHERE singleton AND archive_required)
 OR NOT EXISTS(SELECT 1 FROM private.retention_archive_rules WHERE rule_key='retention_z_sales_120d'
   AND pending_batch::text=current_setting('app.retention_archive_batch',true))
 THEN RAISE EXCEPTION 'Sale retention requires active VPS archive'; END IF;
 IF p_limit IS NULL OR p_limit<1 OR p_limit>25 THEN RAISE EXCEPTION 'Invalid sales limit'; END IF;
 IF NOT EXISTS(SELECT 1 FROM private.retention_sales_candidates WHERE reason='eligible') THEN
 RETURN jsonb_build_object('sales',0,'items',0); END IF;
 -- NOWAIT: never wait on live worker writes; re-evaluate after locks.
 LOCK TABLE public.venda,public.venda_item,public.venda_estoque_auditoria,public.status_venda,
 public.venda_financeiro_identificadores,public.marketplace_cases,public.marketplace_conversations,
 public.marketplace_activities,public.outgoing_marketplace_activities,public.marketplace_payment_finance,
 public.marketplace_payment_finance_history,public.financial_statement_entries IN SHARE ROW EXCLUSIVE MODE NOWAIT;
 SELECT array_agg(id) INTO ids FROM (SELECT id FROM private.retention_sales_candidates WHERE reason='eligible' ORDER BY data_venda,id LIMIT p_limit) x;
 UPDATE public.venda_item i SET raw_data=private.retention_compact_sale_item(i.raw_data)
 WHERE i.venda_id=ANY(ids) AND i.raw_data->>'retention_compacted' IS DISTINCT FROM 'true';
 GET DIAGNOSTICS items=ROW_COUNT;
 UPDATE public.venda v SET raw_data=private.retention_compact_sale(v.raw_data),retention_archived_at=clock_timestamp(),updated_at=clock_timestamp()
 WHERE v.id=ANY(ids);
 GET DIAGNOSTICS sales=ROW_COUNT;
 SELECT count(*) INTO captured FROM pg_temp.marketplace_retention_capture WHERE source_schema='public' AND source_table IN ('venda','venda_item') AND operation='update';
 IF captured<>sales+items THEN RAISE EXCEPTION 'Incomplete sales capture'; END IF;
 RETURN jsonb_build_object('sales',sales,'items',items);
END $$;

-- Finance: preserve official current payment + identity (not operational
-- history). Only expire completed import coverage wholly outside 90 days.
-- Protect coverage for any sale still depending on it, including refunds.
CREATE VIEW private.retention_finance_runs_eligible AS
 SELECT r.id FROM public.financial_import_runs r
 WHERE r.retention_archived_at IS NULL AND r.period_end<statement_timestamp()-interval '90 days'
 AND r.finished_at<statement_timestamp()-interval '1 day' AND r.status IN ('complete','partial','error','failed','blocked')
 -- Pending sales protect actual evidence in the report period. A very
 -- old unrelated order must not pin every account's later statement forever.
 AND NOT EXISTS(SELECT 1 FROM private.retention_finance_protected_sales p
   JOIN public.financial_statement_entries e ON e.account_id=p.account_id
   WHERE e.occurred_at>=r.period_start AND e.occurred_at<r.period_end
   AND private.retention_finance_entry_matches(e,p.keys))
 -- Refund projection needs continuous official coverage, including days
 -- with no movements. Retain those full snapshots for existing targets.
 AND NOT EXISTS(SELECT 1 FROM public.marketplace_payment_finance p JOIN public.venda v ON v.id=p.sale_id
   WHERE p.status='refunded' AND v.data_venda>='2026-10-01 03:00:00+00'::timestamptz AND v.data_venda<r.period_end)
 AND NOT EXISTS(SELECT 1 FROM public.marketplace_payment_finance p WHERE p.sale_id IS NULL
   AND p.status='refunded'
   AND (p.approved_at IS NULL OR p.approved_at<r.period_end));

CREATE VIEW private.retention_finance_entries_eligible AS
 SELECT e.id FROM public.financial_statement_entries e
 WHERE e.occurred_at<statement_timestamp()-interval '90 days'
 AND e.collected_at<statement_timestamp()-interval '1 day'
 AND NOT EXISTS(SELECT 1 FROM public.financial_import_runs r WHERE r.retention_archived_at IS NULL
    AND (r.status='running' OR (r.period_start<=e.occurred_at AND r.period_end>e.occurred_at) OR strpos(r.summary::text,e.id::text)>0))
 AND NOT EXISTS(SELECT 1 FROM public.venda v WHERE strpos(v.raw_data::text,e.id::text)>0)
 AND NOT EXISTS(SELECT 1 FROM private.retention_finance_protected_sales p WHERE p.account_id=e.account_id
    AND private.retention_finance_entry_matches(e,p.keys))
 AND NOT EXISTS(SELECT 1 FROM public.marketplace_payment_finance p WHERE p.account_id=e.account_id
    AND (strpos(p.current_snapshot::text,e.id::text)>0 OR ((p.payment_id=e.external_id OR p.order_id_official=e.external_id)
    AND (p.status='refunded' OR p.status IS NULL OR p.status NOT IN ('approved','cancelled','rejected') OR (p.status='approved' AND p.effective_release_at IS NULL)))));

CREATE VIEW private.retention_finance_responses_eligible AS
 SELECT a.id FROM public.financial_api_responses a JOIN public.financial_import_runs r ON r.id=a.run_id
 WHERE a.collected_at<statement_timestamp()-interval '90 days'
 AND r.retention_archived_at IS NOT NULL
 AND NOT EXISTS(SELECT 1 FROM public.financial_statement_entries e WHERE e.response_id=a.id)
 AND NOT EXISTS(SELECT 1 FROM public.financial_import_runs x WHERE x.retention_archived_at IS NULL AND strpos(x.summary::text,a.id::text)>0)
 AND NOT EXISTS(SELECT 1 FROM public.venda v WHERE strpos(v.raw_data::text,a.id::text)>0)
 AND NOT EXISTS(SELECT 1 FROM public.marketplace_payment_finance p WHERE strpos(p.current_snapshot::text,a.id::text)>0);

CREATE VIEW private.retention_finance_history_eligible AS
 SELECT h.id FROM public.marketplace_payment_finance_history h
 WHERE h.observed_at<statement_timestamp()-interval '90 days'
 AND EXISTS(SELECT 1 FROM public.marketplace_payment_finance p WHERE p.account_id=h.account_id AND p.payment_id=h.payment_id
  AND (p.status IN ('cancelled','rejected') OR (p.status='approved' AND p.effective_release_at IS NOT NULL)))
 AND NOT EXISTS(SELECT 1 FROM private.retention_finance_protected_sales p WHERE p.id=h.sale_id OR
   (p.account_id=h.account_id AND (h.order_id_official=ANY(p.keys) OR h.payment_id=ANY(p.keys))));

-- The incremental planner proves contiguous coverage starting October 1.
-- Keep the exact account/source/period/status/warning as a compact receipt.
-- Do not fabricate coverage or retain arrays of IDs for retired evidence.
CREATE FUNCTION private.retention_compact_finance_run(p jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object('retention_archived',true,'status',p->'status','runId',p->'runId',
 'accounts',coalesce((SELECT jsonb_agg(jsonb_build_object('account',a->'account','sources',
    coalesce((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
       'source',s->'source','status',s->'status','coverage',s->'coverage','coverageWarning',s->'coverageWarning')))
       FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a->'sources')='array' THEN a->'sources' ELSE '[]'::jsonb END) s),'[]'::jsonb)))
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p->'accounts')='array' THEN p->'accounts' ELSE '[]'::jsonb END) a),'[]'::jsonb))
$$;

CREATE FUNCTION private.run_finance_retention_90d(p_limit integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE runs integer:=0; entries integer:=0; responses integer:=0; history integer:=0; captured integer;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM private.retention_archive_config WHERE singleton AND archive_required)
 OR NOT EXISTS(SELECT 1 FROM private.retention_archive_rules WHERE rule_key='retention_z_finance_90d'
    AND pending_batch::text=current_setting('app.retention_archive_batch',true))
 THEN RAISE EXCEPTION 'Finance retention requires active VPS archive'; END IF;
 IF p_limit IS NULL OR p_limit<1 OR p_limit>100 THEN RAISE EXCEPTION 'Invalid finance limit'; END IF;
 IF NOT EXISTS(SELECT 1 FROM private.retention_finance_runs_eligible)
 AND NOT EXISTS(SELECT 1 FROM private.retention_finance_entries_eligible)
 AND NOT EXISTS(SELECT 1 FROM private.retention_finance_responses_eligible)
 AND NOT EXISTS(SELECT 1 FROM private.retention_finance_history_eligible)
  THEN RETURN jsonb_build_object('runs_archived',0,'entries',0,'responses',0,'payment_history',0); END IF;
 LOCK TABLE public.venda,public.venda_item,public.status_venda,public.venda_financeiro_identificadores,
 public.marketplace_cases,public.marketplace_payment_finance,public.marketplace_payment_finance_history,public.marketplace_activities,
 public.financial_statement_entries,public.financial_api_responses,public.financial_import_runs
 IN SHARE ROW EXCLUSIVE MODE NOWAIT;
 IF EXISTS(SELECT 1 FROM public.financial_import_runs WHERE status='running')
 OR EXISTS(SELECT 1 FROM public.marketplace_activities WHERE event_type='financial_refresh' AND status IN ('pending','processing','retry','queued'))
 THEN RETURN jsonb_build_object('runs_archived',0,'entries',0,'responses',0,'payment_history',0,'deferred','active_refresh'); END IF;
 -- Preserve compact coverage receipts to avoid reimporting all historical
 -- periods on the next incremental refresh.
 UPDATE public.financial_import_runs r SET retention_archived_at=clock_timestamp(),
 summary=private.retention_compact_finance_run(r.summary)
 WHERE r.id IN(SELECT x.id FROM private.retention_finance_runs_eligible x ORDER BY x.id LIMIT p_limit);
 GET DIAGNOSTICS runs=ROW_COUNT;
 DELETE FROM public.financial_statement_entries WHERE id IN(SELECT x.id FROM private.retention_finance_entries_eligible x ORDER BY x.id LIMIT p_limit);
 GET DIAGNOSTICS entries=ROW_COUNT;
 DELETE FROM public.financial_api_responses WHERE id IN(SELECT x.id FROM private.retention_finance_responses_eligible x ORDER BY x.id LIMIT least(p_limit,10));
 GET DIAGNOSTICS responses=ROW_COUNT;
 DELETE FROM public.marketplace_payment_finance_history WHERE id IN(SELECT x.id FROM private.retention_finance_history_eligible x ORDER BY x.id LIMIT p_limit);
 GET DIAGNOSTICS history=ROW_COUNT;
 SELECT count(*) INTO captured FROM pg_temp.marketplace_retention_capture WHERE source_schema='public'
 AND source_table IN ('financial_import_runs','financial_statement_entries','financial_api_responses','marketplace_payment_finance_history');
 IF captured<>runs+entries+responses+history THEN RAISE EXCEPTION 'Incomplete finance capture'; END IF;
 RETURN jsonb_build_object('runs_archived',runs,'entries',entries,'responses',responses,'payment_history',history);
END $$;

REVOKE ALL ON private.retention_sales_keys,private.retention_finance_protected_sales,private.retention_sales_candidates,
 private.retention_finance_runs_eligible,private.retention_finance_entries_eligible,private.retention_finance_responses_eligible,
 private.retention_finance_history_eligible FROM PUBLIC,anon,authenticated,service_role,marketplace_retention_archive;
REVOKE ALL ON FUNCTION private.reset_sale_retention_marker(),private.retention_finance_entry_matches(public.financial_statement_entries,text[]),
 private.retention_compact_sale_item(jsonb),private.retention_compact_sale(jsonb),private.retention_compact_finance_run(jsonb),private.run_sale_retention_120d(integer),
 private.run_finance_retention_90d(integer) FROM PUBLIC,anon,authenticated,service_role,marketplace_retention_archive;
-- Alphabetical ordering: finance before sales. Existing 7/30-day rules remain.
INSERT INTO private.retention_archive_rules(rule_key,handler,enabled,batch_limit,max_batches) VALUES
 ('retention_z_finance_90d','private.run_finance_retention_90d(integer)'::regprocedure,true,50,40),
 ('retention_z_sales_120d','private.run_sale_retention_120d(integer)'::regprocedure,true,25,40);
