-- One conversation is the unit of retention. Only the existing VPS archive
-- transaction may delete it. Financial, sales and claim records are retained.
CREATE VIEW private.retention_message_candidates AS
WITH refs AS (
  SELECT c.id, r.kind, nullif(btrim(r.val),'') AS val
  FROM public.marketplace_conversations c
  CROSS JOIN LATERAL (VALUES
    ('order',c.order_id),('pack',c.pack_id),
    ('case',CASE WHEN c.conversation_type='claim' THEN regexp_replace(c.external_conversation_id,'^claim:','') END)
  ) r(kind,val)
  WHERE nullif(btrim(r.val),'') IS NOT NULL
  UNION
  SELECT m.conversation_id,r.kind,nullif(btrim(r.val),'')
  FROM public.marketplace_conversation_messages m
  JOIN public.marketplace_conversations c ON c.id=m.conversation_id AND c.marketplace='shopee'
  CROSS JOIN LATERAL (VALUES
    ('order',m.raw_data#>>'{content,order_sn}'),
    ('order',m.raw_data#>>'{content,order_info,order_id}'),
    ('order',m.raw_data#>>'{content,order_detail,order_id}'),
    ('order',m.raw_data#>>'{content,common_info,order_id}'),
    ('case',m.raw_data#>>'{content,rr_detail,return_id}'),
    ('case',m.raw_data#>>'{content,rr_detail,returnId}')
  ) r(kind,val) WHERE nullif(btrim(r.val),'') IS NOT NULL
),
sale_links AS (
  SELECT DISTINCT r.id,v.id AS venda_id,v.order_id,v.data_venda
  FROM refs r JOIN public.marketplace_conversations c ON c.id=r.id
  JOIN public.venda v ON v.marketplace::text=c.marketplace
    AND r.kind='order' AND v.order_id=r.val
  UNION
  SELECT DISTINCT r.id,v.id,v.order_id,v.data_venda
  FROM refs r JOIN public.marketplace_conversations c ON c.id=r.id
  JOIN public.venda_item i ON r.kind='order' AND i.order_id=r.val
  JOIN public.venda v ON v.id=i.venda_id AND v.marketplace::text=c.marketplace
  UNION
  SELECT DISTINCT r.id,v.id,v.order_id,v.data_venda
  FROM refs r JOIN public.marketplace_conversations c ON c.id=r.id
  JOIN public.venda_financeiro_identificadores f
    ON f.marketplace_account_id=c.marketplace_account_id
    AND f.identifier_value=r.val
    AND ((r.kind='order' AND f.identifier_type='ORDER_ID') OR (r.kind='pack' AND f.identifier_type='PACK_ID'))
  JOIN public.venda v ON v.id=f.venda_id AND v.marketplace::text=c.marketplace
),
case_links AS (
  SELECT DISTINCT c.id AS conversation_id,k.id,k.status,k.marketplace,k.needs_action,
    coalesce(k.official_updated_at,k.created_at) AS case_at,k.venda_id
  FROM public.marketplace_conversations c JOIN public.marketplace_cases k
    ON k.conversation_id=c.id OR (k.marketplace=c.marketplace AND k.marketplace_account_id=c.marketplace_account_id
    AND (EXISTS (SELECT 1 FROM refs r WHERE r.id=c.id AND
        ((r.kind='order' AND r.val=k.order_id) OR (r.kind='case' AND r.val=k.external_case_id)))
      OR EXISTS (SELECT 1 FROM sale_links s WHERE s.id=c.id AND
        (s.venda_id=k.venda_id OR s.order_id=k.order_id))))
),
msg AS (
  SELECT conversation_id,count(*) AS message_count,
    max(coalesce(sent_at,created_at)) AS message_at,
    max(coalesce(sent_at,created_at)) FILTER(WHERE direction='incoming') AS incoming_at,
    max(coalesce(sent_at,created_at)) FILTER(WHERE direction='outgoing' AND status='sent') AS sent_at,
    bool_or(direction='outgoing' AND status IS DISTINCT FROM 'sent') AS outgoing_pending,
    max(CASE WHEN external_message_id ~ '^[1-9][0-9]{0,19}$' THEN external_message_id::numeric END) AS latest_message_number
  FROM public.marketplace_conversation_messages GROUP BY conversation_id
),
facts AS (
  SELECT c.id,c.marketplace,c.marketplace_account_id,c.conversation_type,c.status,c.external_status,
    c.requires_response,c.unread,
    greatest(c.last_message_at,c.last_incoming_at,c.last_outgoing_at,m.message_at) AS interaction_at,
    greatest(c.last_incoming_at,m.incoming_at) AS incoming_at,
    greatest(c.last_outgoing_at,m.sent_at) AS outgoing_at,
    coalesce(m.message_count,0) AS message_count,
    coalesce(m.outgoing_pending,false) OR EXISTS (
      SELECT 1 FROM public.outgoing_marketplace_activities a
      WHERE a.source_type='marketplace_conversation' AND a.source_id=c.id::text
        AND a.status::text IS DISTINCT FROM 'completed'
    ) AS outgoing_pending,
    (c.conversation_type IN ('post_sale','claim') OR c.purchased_at IS NOT NULL
      OR EXISTS(SELECT 1 FROM refs r WHERE r.id=c.id)
      OR EXISTS(SELECT 1 FROM case_links k WHERE k.conversation_id=c.id)) AS linked,
    greatest(c.purchased_at,
      (SELECT max(s.data_venda) FROM sale_links s WHERE s.id=c.id),
      (SELECT max(v.data_venda) FROM case_links k JOIN public.venda v ON v.id=k.venda_id WHERE k.conversation_id=c.id),
      (SELECT max(k.case_at) FROM case_links k WHERE k.conversation_id=c.id)) AS linked_at,
    EXISTS(SELECT 1 FROM case_links k WHERE k.conversation_id=c.id AND
      (k.needs_action IS TRUE OR NOT coalesce(
        CASE WHEN k.marketplace='mercado_livre' THEN lower(k.status)='closed'
             WHEN k.marketplace='shopee' THEN upper(k.status) IN ('CLOSED','CANCELLED') ELSE false END,false))) AS case_pending,
    CASE WHEN c.marketplace='shopee' THEN
      (c.unread IS FALSE AND (c.shopee_read_message_id IS NULL OR
        CASE WHEN c.shopee_read_message_id ~ '^[1-9][0-9]{0,19}$'
          AND c.shopee_last_message_id ~ '^[1-9][0-9]{0,19}$'
          THEN c.shopee_read_message_id::numeric>=greatest(c.shopee_last_message_id::numeric,m.latest_message_number) ELSE false END))
      OR (c.shopee_deleted_at IS NOT NULL AND
        CASE WHEN c.shopee_deleted_message_id ~ '^[1-9][0-9]{0,19}$'
          AND c.shopee_last_message_id ~ '^[1-9][0-9]{0,19}$'
          THEN c.shopee_deleted_message_id::numeric>=greatest(c.shopee_last_message_id::numeric,m.latest_message_number) ELSE false END)
    ELSE false END AS shopee_ack,
    c.created_at
  FROM public.marketplace_conversations c LEFT JOIN msg m ON m.conversation_id=c.id
),
decision AS (
  SELECT f.*,
    CASE WHEN linked THEN 30 ELSE 7 END AS retention_days,
    greatest(coalesce(interaction_at,created_at),linked_at) AS retain_from,
    CASE
      WHEN marketplace NOT IN ('mercado_livre','shopee') THEN 'unsupported_marketplace'
      WHEN conversation_type NOT IN ('chat','question','post_sale','claim') THEN 'unsupported_type'
      WHEN outgoing_pending THEN 'outgoing_pending'
      WHEN case_pending THEN 'case_pending'
      WHEN marketplace='mercado_livre' AND conversation_type='claim' AND lower(coalesce(external_status,''))<>'closed' THEN 'case_pending'
      WHEN marketplace='shopee' AND shopee_ack THEN NULL
      WHEN requires_response IS DISTINCT FROM false THEN 'response_pending'
      WHEN status NOT IN ('answered','closed','blocked') OR status IS NULL THEN 'response_pending'
      WHEN marketplace='mercado_livre' AND (
        (conversation_type='question' AND (upper(coalesce(external_status,'')) IN ('CLOSED_UNANSWERED','BANNED','CLOSED','DELETED') OR upper(coalesce(external_status,'')) LIKE '%REMOVED_FROM_LISTING%'))
        OR (conversation_type='claim' AND lower(coalesce(external_status,''))='closed')
        OR (conversation_type='post_sale' AND lower(coalesce(external_status,'')) IN ('blocked','rejected'))
      ) THEN NULL
      WHEN incoming_at IS NOT NULL AND (outgoing_at IS NULL OR incoming_at>outgoing_at) THEN 'response_pending'
      WHEN outgoing_at IS NULL THEN 'response_unproven'
      ELSE NULL
    END AS blocked_reason
  FROM facts f
)
SELECT d.*, (blocked_reason IS NULL AND retain_from IS NOT NULL
  AND retain_from <= statement_timestamp()-make_interval(days=>retention_days)) AS eligible
FROM decision d;

REVOKE ALL ON private.retention_message_candidates FROM PUBLIC,anon,authenticated,service_role,marketplace_retention_archive;

-- Archive source registration is non-destructive. Case OLD snapshots are
-- captured only if FK ON DELETE SET NULL detaches a retained claim.
SELECT private.register_retention_archive_source('public.marketplace_conversations','id');
SELECT private.register_retention_archive_source('public.marketplace_conversation_messages','id');
SELECT private.register_retention_archive_source('public.marketplace_cases','id',true);

CREATE FUNCTION private.run_message_retention_7_30d(p_limit integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE ids uuid[]; expected_conversations integer; expected_messages bigint; expected_cases bigint;
  deleted_conversations integer; captured_conversations bigint; captured_messages bigint; captured_cases bigint;
BEGIN
  IF p_limit IS NULL OR p_limit<1 OR p_limit>200 THEN RAISE EXCEPTION 'Invalid message retention batch size'; END IF;
  IF NOT EXISTS(SELECT 1 FROM private.retention_archive_config WHERE singleton AND archive_required)
    OR NOT EXISTS(SELECT 1 FROM private.retention_archive_rules WHERE rule_key='retention_messages_7_30d' AND enabled
      AND pending_batch::text=current_setting('app.retention_archive_batch',true))
  THEN RAISE EXCEPTION 'Message retention requires active VPS archive transaction'; END IF;
  -- No wait on broad locks: an active sales/claims/queue write aborts this batch.
  -- Hold only a small batch to prevent a case/order association changing between
  -- the eligibility check and the verified archive commit.
  LOCK TABLE public.venda,public.venda_item,public.venda_financeiro_identificadores,public.marketplace_cases,
    public.outgoing_marketplace_activities IN SHARE ROW EXCLUSIVE MODE NOWAIT;
  SELECT array_agg(p.id) INTO ids FROM (
    SELECT c.id FROM private.retention_message_candidates d
    JOIN public.marketplace_conversations c ON c.id=d.id
    WHERE d.eligible ORDER BY d.retain_from,c.id LIMIT p_limit FOR UPDATE OF c SKIP LOCKED
  ) p;
  IF coalesce(cardinality(ids),0)=0 THEN
    RETURN jsonb_build_object('conversations',0,'messages',0,'case_links_archived',0);
  END IF;
  -- Parent lock prevents new FK children; existing children are locked as well.
  PERFORM m.id FROM public.marketplace_conversation_messages m
    WHERE m.conversation_id=ANY(ids) ORDER BY m.id FOR UPDATE NOWAIT;
  -- Fresh statement snapshot: always recheck statuses, new incoming messages,
  -- timestamps and all linked sale/case conditions after acquiring locks.
  SELECT array_agg(d.id) INTO ids FROM private.retention_message_candidates d WHERE d.id=ANY(ids) AND d.eligible;
  expected_conversations:=coalesce(cardinality(ids),0);
  IF expected_conversations=0 THEN RETURN jsonb_build_object('conversations',0,'messages',0,'case_links_archived',0); END IF;
  SELECT count(*) INTO expected_messages FROM public.marketplace_conversation_messages WHERE conversation_id=ANY(ids);
  SELECT count(*) INTO expected_cases FROM public.marketplace_cases WHERE conversation_id=ANY(ids);
  -- Deleting the header invokes the existing FK cascade for ALL messages.
  -- No claim, sale or finance row is deleted.
  DELETE FROM public.marketplace_conversations WHERE id=ANY(ids);
  GET DIAGNOSTICS deleted_conversations=ROW_COUNT;
  SELECT count(*) FILTER(WHERE source_table='marketplace_conversations' AND operation='delete'),
    count(*) FILTER(WHERE source_table='marketplace_conversation_messages' AND operation='delete'),
    count(*) FILTER(WHERE source_table='marketplace_cases' AND operation='update')
  INTO captured_conversations,captured_messages,captured_cases
  FROM pg_temp.marketplace_retention_capture WHERE source_schema='public';
  IF deleted_conversations<>expected_conversations OR captured_conversations<>expected_conversations
    OR captured_messages<>expected_messages OR captured_cases<>expected_cases
    OR EXISTS(SELECT 1 FROM public.marketplace_conversation_messages WHERE conversation_id=ANY(ids))
  THEN RAISE EXCEPTION 'Incomplete retention archive coverage; rollback required'; END IF;
  RETURN jsonb_build_object('conversations',deleted_conversations,'messages',captured_messages,'case_links_archived',captured_cases);
END $$;
REVOKE ALL ON FUNCTION private.run_message_retention_7_30d(integer) FROM PUBLIC,anon,authenticated,service_role,marketplace_retention_archive;

-- No schedule change and no removal during the migration. The existing daily
-- VPS service handles the new rule only when the existing archive is active.
DO $$ BEGIN
  IF NOT EXISTS(SELECT 1 FROM private.retention_archive_config WHERE singleton AND archive_required)
  THEN RAISE EXCEPTION 'Activate the previously validated VPS archive before applying this migration'; END IF;
END $$;
INSERT INTO private.retention_archive_rules(rule_key,handler,enabled,batch_limit,max_batches)
VALUES ('retention_messages_7_30d','private.run_message_retention_7_30d(integer)'::regprocedure,true,100,40);
