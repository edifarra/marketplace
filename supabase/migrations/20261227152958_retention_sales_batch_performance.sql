-- Replace the expensive repeated correlated lookup with one pass over each
-- relation. Preserve all eligibility conditions and the existing archive ACK.
-- No data change, no new table/index, no privilege expansion.
CREATE OR REPLACE VIEW private.retention_sales_candidates AS
WITH old_sales AS MATERIALIZED (
 SELECT v.id,v.marketplace,v.data_venda,v.order_id,v.shipment_id,v.raw_data,
 v.retention_archived_at,v.status_original,v.inventory_reserved,v.data_liberacao,
 CASE WHEN v.raw_data->>'marketplace_account_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
 THEN (v.raw_data->>'marketplace_account_id')::uuid END AS account_id,
 s.final_status
 FROM public.venda v LEFT JOIN public.status_venda s ON s.id=v.status_id
 WHERE v.data_venda<statement_timestamp()-interval '120 days'
),
old_items AS MATERIALIZED (
 SELECT i.id,i.venda_id,i.order_id,i.sku,jsonb_typeof(i.raw_data) AS raw_type,
 i.raw_data->>'retention_compacted' AS compacted
 FROM public.venda_item i JOIN old_sales v ON v.id=i.venda_id
),
work AS MATERIALIZED (
 SELECT v.* FROM old_sales v
 WHERE v.retention_archived_at IS NULL OR EXISTS(SELECT 1 FROM old_items i
 WHERE i.venda_id=v.id AND i.compacted IS DISTINCT FROM 'true')
),
keys AS MATERIALIZED (
 SELECT DISTINCT x.id,x.account_id,x.marketplace,x.key FROM (
  SELECT v.id,v.account_id,v.marketplace,k.key FROM work v
  CROSS JOIN LATERAL unnest(ARRAY[v.order_id,v.shipment_id,v.raw_data#>>'{payload,order,id}',
   v.raw_data#>>'{payload,order,pack_id}',v.raw_data#>>'{payload,order,order_sn}',
   v.raw_data#>>'{payload,shipment,id}']) k(key)
  UNION ALL
  SELECT v.id,v.account_id,v.marketplace,i.order_id FROM work v JOIN old_items i ON i.venda_id=v.id
  UNION ALL
  SELECT v.id,v.account_id,v.marketplace,f.identifier_value FROM work v
    JOIN public.venda_financeiro_identificadores f ON f.venda_id=v.id AND f.marketplace_account_id=v.account_id
  UNION ALL
  SELECT v.id,v.account_id,v.marketplace,p.payment_id FROM work v JOIN public.marketplace_payment_finance p ON p.sale_id=v.id
 ) x WHERE nullif(x.key,'') IS NOT NULL
),
active_cases AS MATERIALIZED (
 SELECT c.venda_id,c.venda_item_id,c.marketplace_account_id,c.order_id
 FROM public.marketplace_cases c WHERE c.needs_action IS DISTINCT FROM false
 OR lower(coalesce(c.status,'')) NOT IN ('closed','cancelled','canceled','resolved','completed')
 OR coalesce(c.official_updated_at,c.created_at)>=statement_timestamp()-interval '30 days'
),
claim_ids AS MATERIALIZED (
 SELECT v.id FROM work v JOIN active_cases c ON c.venda_id=v.id
 UNION
 SELECT v.id FROM work v JOIN old_items i ON i.venda_id=v.id JOIN active_cases c ON c.venda_item_id=i.id
 UNION
 SELECT k.id FROM keys k JOIN active_cases c ON c.marketplace_account_id=k.account_id AND c.order_id=k.key
),
chat_keys AS MATERIALIZED (
 SELECT c.marketplace_account_id,k.key FROM public.marketplace_conversations c
 CROSS JOIN LATERAL unnest(ARRAY[c.order_id,c.pack_id]) k(key)
 WHERE c.requires_response IS DISTINCT FROM false OR c.unread IS TRUE
 OR c.last_message_at>=statement_timestamp()-interval '30 days'
),
incoming AS MATERIALIZED (
 SELECT a.venda_id,a.marketplace,a.order_id FROM public.marketplace_activities a WHERE a.status IS DISTINCT FROM 'processed'
),
outgoing AS MATERIALIZED (
 SELECT a.marketplace_account_id,a.source_id FROM public.outgoing_marketplace_activities a
 WHERE a.status IS DISTINCT FROM 'processed' AND a.status IS DISTINCT FROM 'sent'
),
queue_ids AS MATERIALIZED (
 SELECT k.id FROM keys k JOIN chat_keys c ON c.marketplace_account_id=k.account_id AND c.key=k.key
 UNION SELECT v.id FROM work v JOIN incoming a ON a.venda_id=v.id
 UNION SELECT k.id FROM keys k JOIN incoming a ON a.marketplace=k.marketplace AND a.order_id=k.key
 UNION SELECT v.id FROM work v JOIN outgoing a ON a.marketplace_account_id=v.account_id AND a.source_id=v.id::text
 UNION SELECT k.id FROM keys k JOIN outgoing a ON a.marketplace_account_id=k.account_id AND a.source_id=k.key
),
p_links AS MATERIALIZED (
 SELECT v.id,p.account_id,p.payment_id FROM work v JOIN public.marketplace_payment_finance p ON p.sale_id=v.id
 UNION
 SELECT k.id,p.account_id,p.payment_id FROM public.marketplace_payment_finance p
 CROSS JOIN LATERAL unnest(ARRAY[p.order_id_official,p.payment_id]) p_key(key)
 JOIN keys k ON k.account_id=p.account_id AND k.key=p_key.key
),
p_flags AS MATERIALIZED (
 SELECT l.id,bool_or(p.status IS NULL OR p.status NOT IN ('approved','refunded','cancelled','rejected')
 OR p.status='refunded' OR (p.status='approved' AND p.effective_release_at IS NULL)) AS pending,
 bool_or(greatest(p.approved_at,p.effective_release_at,p.api_updated_at,p.predicted_release_at)
 >=statement_timestamp()-interval '90 days') AS recent
 FROM p_links l JOIN public.marketplace_payment_finance p ON p.account_id=l.account_id AND p.payment_id=l.payment_id
 GROUP BY l.id
),
-- Extract each JSON key once rather than re-evaluating every statement for
-- every old sale. The same fields and account scoping as the original helper.
recent_entry_keys AS MATERIALIZED (
 SELECT DISTINCT e.account_id,ref.key FROM public.financial_statement_entries e
 CROSS JOIN LATERAL unnest(ARRAY[e.external_id,split_part(e.external_id,':',1),
 e.original_payload->>'ORDER_ID',e.original_payload->>'SOURCE_ID',
 e.original_payload->>'order_id',e.original_payload->>'source_id',
 e.original_payload->>'order_sn',e.original_payload->>'payment_id',e.original_payload#>>'{order,id}']) ref(key)
 WHERE e.occurred_at>=statement_timestamp()-interval '90 days' AND nullif(ref.key,'') IS NOT NULL
),
recent_history AS MATERIALIZED (
 SELECT h.sale_id,h.account_id,h.order_id_official,h.payment_id FROM public.marketplace_payment_finance_history h
 WHERE h.observed_at>=statement_timestamp()-interval '90 days'
),
finance_recent_ids AS MATERIALIZED (
 SELECT id FROM p_flags WHERE recent
 UNION SELECT k.id FROM keys k JOIN recent_entry_keys e ON e.account_id=k.account_id AND e.key=k.key
 UNION SELECT v.id FROM work v JOIN recent_history h ON h.sale_id=v.id
 UNION SELECT k.id FROM recent_history h
 CROSS JOIN LATERAL unnest(ARRAY[h.order_id_official,h.payment_id]) ref(key)
 JOIN keys k ON k.account_id=h.account_id AND k.key=ref.key
)
SELECT v.id,v.data_venda,v.marketplace,
 CASE
 WHEN w.id IS NULL THEN 'archived'
 WHEN v.account_id IS NULL OR nullif(v.order_id,'') IS NULL OR jsonb_typeof(v.raw_data) IS DISTINCT FROM 'object' THEN 'identity'
 WHEN NOT coalesce(v.final_status AND lower(v.status_original) IN ('delivered','completed','cancelled','refunded','invalid')
   AND v.marketplace IN ('mercado_livre','shopee'),false) OR v.inventory_reserved IS DISTINCT FROM false THEN 'operational'
 WHEN NOT EXISTS(SELECT 1 FROM old_items i WHERE i.venda_id=v.id)
   OR EXISTS(SELECT 1 FROM old_items i WHERE i.venda_id=v.id AND i.raw_type IS DISTINCT FROM 'object') THEN 'item_integrity'
 WHEN v.data_venda >= '2026-10-01 03:00:00+00'::timestamptz AND (
   EXISTS(SELECT 1 FROM public.venda_estoque_auditoria a WHERE a.venda_id=v.id AND a.status IS DISTINCT FROM 'success')
   OR EXISTS(SELECT 1 FROM old_items i WHERE i.venda_id=v.id AND NOT EXISTS(
    SELECT 1 FROM public.venda_estoque_auditoria a WHERE a.venda_id=v.id AND a.sku=i.sku AND a.status='success'))) THEN 'stock'
 WHEN c.id IS NOT NULL THEN 'claim'
 WHEN q.id IS NOT NULL THEN 'queue_or_chat'
 WHEN coalesce(p.pending,false) OR (v.data_venda >= '2026-10-01 03:00:00+00'::timestamptz AND NOT (
   coalesce(v.raw_data#>>'{financial_capture,state}'='complete'
    AND jsonb_typeof(v.raw_data#>'{financial_capture,commercial_net}')='number'
    AND nullif(v.raw_data#>>'{financial_capture,effective_release_at}','') IS NOT NULL,false)
   OR coalesce(v.raw_data#>>'{shopee_finance,settlement,state}' IN ('confirmed','confirmed_adjusted','confirmed_by_release')
    AND jsonb_typeof(v.raw_data#>'{shopee_finance,settlement,netCents}')='number'
    AND nullif(v.raw_data#>>'{shopee_finance,settlement,releaseTime}','') IS NOT NULL,false))) THEN 'finance_pending'
 WHEN f.id IS NOT NULL OR v.data_liberacao>=statement_timestamp()-interval '90 days' THEN 'finance_recent'
 ELSE 'eligible' END AS reason
FROM old_sales v LEFT JOIN work w ON w.id=v.id LEFT JOIN claim_ids c ON c.id=v.id
LEFT JOIN queue_ids q ON q.id=v.id LEFT JOIN p_flags p ON p.id=v.id LEFT JOIN finance_recent_ids f ON f.id=v.id;

-- Existing wrapper remains unchanged. Avoid a full duplicate eligibility
-- evaluation before obtaining locks; the only selection happens under the
-- same NOWAIT locks as the already deployed rule.
CREATE OR REPLACE FUNCTION private.run_sale_retention_120d(p_limit integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE ids uuid[]; sales integer:=0; items integer:=0; captured integer;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM private.retention_archive_config WHERE singleton AND archive_required)
 OR NOT EXISTS(SELECT 1 FROM private.retention_archive_rules WHERE rule_key='retention_z_sales_120d'
   AND pending_batch::text=current_setting('app.retention_archive_batch',true))
 THEN RAISE EXCEPTION 'Sale retention requires active VPS archive'; END IF;
 IF p_limit IS NULL OR p_limit<1 OR p_limit>25 THEN RAISE EXCEPTION 'Invalid sales limit'; END IF;
 -- NOWAIT: never wait on live worker writes; re-evaluate after locks.
 LOCK TABLE public.venda,public.venda_item,public.venda_estoque_auditoria,public.status_venda,
 public.venda_financeiro_identificadores,public.marketplace_cases,public.marketplace_conversations,
 public.marketplace_activities,public.outgoing_marketplace_activities,public.marketplace_payment_finance,
 public.marketplace_payment_finance_history,public.financial_statement_entries IN SHARE ROW EXCLUSIVE MODE NOWAIT;
 SELECT array_agg(id) INTO ids FROM (SELECT id FROM private.retention_sales_candidates WHERE reason='eligible' ORDER BY data_venda,id LIMIT p_limit) x;
 IF coalesce(cardinality(ids),0)=0 THEN RETURN jsonb_build_object('sales',0,'items',0); END IF;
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

