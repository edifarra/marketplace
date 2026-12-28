-- Actual current message handler/view and archive registration, no customer data.
CREATE VIEW private.retention_message_candidates WITH (security_invoker=true) AS
WITH refs AS (
         SELECT c.id,
            r.kind,
            NULLIF(btrim(r.val), ''::text) AS val
           FROM public.marketplace_conversations c
             CROSS JOIN LATERAL ( VALUES ('order'::text,c.order_id), ('pack'::text,c.pack_id), ('case'::text,
                        CASE
                            WHEN c.conversation_type = 'claim'::text THEN regexp_replace(c.external_conversation_id, '^claim:'::text, ''::text)
                            ELSE NULL::text
                        END)) r(kind, val)
          WHERE NULLIF(btrim(r.val), ''::text) IS NOT NULL
        UNION
         SELECT m.conversation_id,
            r.kind,
            NULLIF(btrim(r.val), ''::text) AS "nullif"
           FROM public.marketplace_conversation_messages m
             JOIN public.marketplace_conversations c ON c.id = m.conversation_id AND c.marketplace = 'shopee'::text
             CROSS JOIN LATERAL ( VALUES ('order'::text,m.raw_data #>> '{content,order_sn}'::text[]), ('order'::text,m.raw_data #>> '{content,order_info,order_id}'::text[]), ('order'::text,m.raw_data #>> '{content,order_detail,order_id}'::text[]), ('order'::text,m.raw_data #>> '{content,common_info,order_id}'::text[]), ('case'::text,m.raw_data #>> '{content,rr_detail,return_id}'::text[]), ('case'::text,m.raw_data #>> '{content,rr_detail,returnId}'::text[])) r(kind, val)
          WHERE NULLIF(btrim(r.val), ''::text) IS NOT NULL
        ), sale_links AS (
         SELECT DISTINCT r.id,
            v.id AS venda_id,
            v.order_id,
            v.data_venda
           FROM refs r
             JOIN public.marketplace_conversations c ON c.id = r.id
             JOIN public.venda v ON v.marketplace = c.marketplace AND r.kind = 'order'::text AND v.order_id = r.val
        UNION
         SELECT DISTINCT r.id,
            v.id,
            v.order_id,
            v.data_venda
           FROM refs r
             JOIN public.marketplace_conversations c ON c.id = r.id
             JOIN public.venda_item i ON r.kind = 'order'::text AND i.order_id = r.val
             JOIN public.venda v ON v.id = i.venda_id AND v.marketplace = c.marketplace
        UNION
         SELECT DISTINCT r.id,
            v.id,
            v.order_id,
            v.data_venda
           FROM refs r
             JOIN public.marketplace_conversations c ON c.id = r.id
             JOIN public.venda_financeiro_identificadores f ON f.marketplace_account_id = c.marketplace_account_id AND f.identifier_value = r.val AND (r.kind = 'order'::text AND f.identifier_type = 'ORDER_ID'::text OR r.kind = 'pack'::text AND f.identifier_type = 'PACK_ID'::text)
             JOIN public.venda v ON v.id = f.venda_id AND v.marketplace = c.marketplace
        ), case_links AS (
         SELECT DISTINCT c.id AS conversation_id,
            k.id,
            k.status,
            k.marketplace,
            k.needs_action,
            COALESCE(k.official_updated_at, k.created_at) AS case_at,
            k.venda_id
           FROM public.marketplace_conversations c
             JOIN public.marketplace_cases k ON k.conversation_id = c.id OR k.marketplace = c.marketplace AND k.marketplace_account_id = c.marketplace_account_id AND ((EXISTS ( SELECT 1
                   FROM refs r
                  WHERE r.id = c.id AND (r.kind = 'order'::text AND r.val = k.order_id OR r.kind = 'case'::text AND r.val = k.external_case_id))) OR (EXISTS ( SELECT 1
                   FROM sale_links s
                  WHERE s.id = c.id AND (s.venda_id = k.venda_id OR s.order_id = k.order_id))))
        ), msg AS (
         SELECT marketplace_conversation_messages.conversation_id,
            count(*) AS message_count,
            max(COALESCE(marketplace_conversation_messages.sent_at, marketplace_conversation_messages.created_at)) AS message_at,
            max(COALESCE(marketplace_conversation_messages.sent_at, marketplace_conversation_messages.created_at)) FILTER (WHERE marketplace_conversation_messages.direction = 'incoming'::text) AS incoming_at,
            max(COALESCE(marketplace_conversation_messages.sent_at, marketplace_conversation_messages.created_at)) FILTER (WHERE marketplace_conversation_messages.direction = 'outgoing'::text AND marketplace_conversation_messages.status = 'sent'::text) AS sent_at,
            bool_or(marketplace_conversation_messages.direction = 'outgoing'::text AND marketplace_conversation_messages.status IS DISTINCT FROM 'sent'::text) AS outgoing_pending,
            max(
                CASE
                    WHEN marketplace_conversation_messages.external_message_id ~ '^[1-9][0-9]{0,19}$'::text THEN marketplace_conversation_messages.external_message_id::numeric
                    ELSE NULL::numeric
                END) AS latest_message_number
           FROM public.marketplace_conversation_messages
          GROUP BY marketplace_conversation_messages.conversation_id
        ), facts AS (
         SELECT c.id,
            c.marketplace,
            c.marketplace_account_id,
            c.conversation_type,
            c.status,
            c.external_status,
            c.requires_response,
            c.unread,
            GREATEST(c.last_message_at, c.last_incoming_at, c.last_outgoing_at, m.message_at) AS interaction_at,
            GREATEST(c.last_incoming_at, m.incoming_at) AS incoming_at,
            GREATEST(c.last_outgoing_at, m.sent_at) AS outgoing_at,
            COALESCE(m.message_count, 0::bigint) AS message_count,
            COALESCE(m.outgoing_pending, false) OR (EXISTS ( SELECT 1
                   FROM public.outgoing_marketplace_activities a
                  WHERE a.source_type = 'marketplace_conversation'::text AND a.source_id = c.id::text AND a.status IS DISTINCT FROM 'completed'::text)) AS outgoing_pending,
            (c.conversation_type = ANY (ARRAY['post_sale'::text, 'claim'::text])) OR c.purchased_at IS NOT NULL OR (EXISTS ( SELECT 1
                   FROM refs r
                  WHERE r.id = c.id)) OR (EXISTS ( SELECT 1
                   FROM case_links k
                  WHERE k.conversation_id = c.id)) AS linked,
            GREATEST(c.purchased_at, ( SELECT max(s.data_venda) AS max
                   FROM sale_links s
                  WHERE s.id = c.id), ( SELECT max(v.data_venda) AS max
                   FROM case_links k
                     JOIN public.venda v ON v.id = k.venda_id
                  WHERE k.conversation_id = c.id), ( SELECT max(k.case_at) AS max
                   FROM case_links k
                  WHERE k.conversation_id = c.id)) AS linked_at,
            (EXISTS ( SELECT 1
                   FROM case_links k
                  WHERE k.conversation_id = c.id AND (k.needs_action IS TRUE OR NOT COALESCE(
                        CASE
                            WHEN k.marketplace = 'mercado_livre'::text THEN lower(k.status) = 'closed'::text
                            WHEN k.marketplace = 'shopee'::text THEN upper(k.status) = ANY (ARRAY['CLOSED'::text, 'CANCELLED'::text])
                            ELSE false
                        END, false)))) AS case_pending,
                CASE
                    WHEN c.marketplace = 'shopee'::text THEN c.unread IS FALSE AND (c.shopee_read_message_id IS NULL OR
                    CASE
                        WHEN c.shopee_read_message_id ~ '^[1-9][0-9]{0,19}$'::text AND c.shopee_last_message_id ~ '^[1-9][0-9]{0,19}$'::text THEN c.shopee_read_message_id::numeric >= GREATEST(c.shopee_last_message_id::numeric, m.latest_message_number)
                        ELSE false
                    END) OR c.shopee_deleted_at IS NOT NULL AND
                    CASE
                        WHEN c.shopee_deleted_message_id ~ '^[1-9][0-9]{0,19}$'::text AND c.shopee_last_message_id ~ '^[1-9][0-9]{0,19}$'::text THEN c.shopee_deleted_message_id::numeric >= GREATEST(c.shopee_last_message_id::numeric, m.latest_message_number)
                        ELSE false
                    END
                    ELSE false
                END AS shopee_ack,
            c.created_at
           FROM public.marketplace_conversations c
             LEFT JOIN msg m ON m.conversation_id = c.id
        ), decision AS (
         SELECT f.id,
            f.marketplace,
            f.marketplace_account_id,
            f.conversation_type,
            f.status,
            f.external_status,
            f.requires_response,
            f.unread,
            f.interaction_at,
            f.incoming_at,
            f.outgoing_at,
            f.message_count,
            f.outgoing_pending,
            f.linked,
            f.linked_at,
            f.case_pending,
            f.shopee_ack,
            f.created_at,
                CASE
                    WHEN f.linked THEN 30
                    ELSE 7
                END AS retention_days,
            GREATEST(COALESCE(f.interaction_at, f.created_at), f.linked_at) AS retain_from,
                CASE
                    WHEN f.marketplace <> ALL (ARRAY['mercado_livre'::text, 'shopee'::text]) THEN 'unsupported_marketplace'::text
                    WHEN f.conversation_type <> ALL (ARRAY['chat'::text, 'question'::text, 'post_sale'::text, 'claim'::text]) THEN 'unsupported_type'::text
                    WHEN f.outgoing_pending THEN 'outgoing_pending'::text
                    WHEN f.case_pending THEN 'case_pending'::text
                    WHEN f.marketplace = 'mercado_livre'::text AND f.conversation_type = 'claim'::text AND lower(COALESCE(f.external_status, ''::text)) <> 'closed'::text THEN 'case_pending'::text
                    WHEN f.marketplace = 'shopee'::text AND f.shopee_ack THEN NULL::text
                    WHEN f.requires_response IS DISTINCT FROM false THEN 'response_pending'::text
                    WHEN (f.status <> ALL (ARRAY['answered'::text, 'closed'::text, 'blocked'::text])) OR f.status IS NULL THEN 'response_pending'::text
                    WHEN f.marketplace = 'mercado_livre'::text AND (f.conversation_type = 'question'::text AND ((upper(COALESCE(f.external_status, ''::text)) = ANY (ARRAY['CLOSED_UNANSWERED'::text, 'BANNED'::text, 'CLOSED'::text, 'DELETED'::text])) OR upper(COALESCE(f.external_status, ''::text)) ~~ '%REMOVED_FROM_LISTING%'::text) OR f.conversation_type = 'claim'::text AND lower(COALESCE(f.external_status, ''::text)) = 'closed'::text OR f.conversation_type = 'post_sale'::text AND (lower(COALESCE(f.external_status, ''::text)) = ANY (ARRAY['blocked'::text, 'rejected'::text]))) THEN NULL::text
                    WHEN f.incoming_at IS NOT NULL AND (f.outgoing_at IS NULL OR f.incoming_at > f.outgoing_at) THEN 'response_pending'::text
                    WHEN f.outgoing_at IS NULL THEN 'response_unproven'::text
                    ELSE NULL::text
                END AS blocked_reason
           FROM facts f
        )
 SELECT id,
    marketplace,
    marketplace_account_id,
    conversation_type,
    status,
    external_status,
    requires_response,
    unread,
    interaction_at,
    incoming_at,
    outgoing_at,
    message_count,
    outgoing_pending,
    linked,
    linked_at,
    case_pending,
    shopee_ack,
    created_at,
    retention_days,
    retain_from,
    blocked_reason,
    blocked_reason IS NULL AND retain_from IS NOT NULL AND retain_from <= (statement_timestamp() - make_interval(days => retention_days)) AS eligible
   FROM decision d;
CREATE OR REPLACE FUNCTION private.run_message_retention_7_30d(p_limit integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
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
END $function$;

SELECT private.register_retention_archive_source('public.marketplace_conversations','id',false);
SELECT private.register_retention_archive_source('public.marketplace_conversation_messages','id',false);
SELECT private.register_retention_archive_source('public.marketplace_cases','id',true);
INSERT INTO private.retention_archive_rules(rule_key,handler,enabled,batch_limit,max_batches)
VALUES('retention_messages_7_30d','private.run_message_retention_7_30d(integer)'::regprocedure,true,100,40);
UPDATE private.retention_archive_config SET archive_required=true WHERE singleton;
