-- Production catalog structure, read-only 28/12/2026; no production records.
-- Reference-only roots stand in for unrelated tables; no real external effects.
SET LOCAL search_path TO pg_catalog;
CREATE SCHEMA private;
CREATE SCHEMA cron;
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN;
CREATE TABLE cron.job(jobid bigint GENERATED ALWAYS AS IDENTITY,jobname text,schedule text,command text,active boolean);
CREATE TABLE cron.job_run_details(runid bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,status text,end_time timestamptz);
CREATE FUNCTION cron.schedule(job_name text,schedule text,command text) RETURNS bigint LANGUAGE sql AS $$ INSERT INTO cron.job(jobname,schedule,command,active) VALUES($1,$2,$3,true) RETURNING jobid $$;
CREATE FUNCTION cron.alter_job(job_id bigint,active boolean) RETURNS void LANGUAGE sql AS $$ UPDATE cron.job SET active=$2 WHERE jobid=$1 $$;
CREATE TABLE public.config_marketplace_accounts(id uuid PRIMARY KEY);
CREATE TABLE public.products(id uuid PRIMARY KEY);
CREATE TABLE public.status_venda(id uuid PRIMARY KEY);
CREATE TYPE public.pipeline_status AS ENUM('queued','running','done','failed');
CREATE TABLE public."marketplace_activities"(
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "marketplace" text NOT NULL,
  "event_type" text,
  "external_event_id" text,
  "order_id" text,
  "venda_id" uuid,
  "description" text,
  "value" numeric(12,2) DEFAULT 0 NOT NULL,
  "item_count" integer DEFAULT 0 NOT NULL,
  "status" text DEFAULT 'received'::text NOT NULL,
  "raw_payload" jsonb NOT NULL,
  "processing_error" text,
  "received_at" timestamp with time zone DEFAULT now() NOT NULL,
  "processed_at" timestamp with time zone,
  "source_key" text,
  "attempt_count" integer DEFAULT 0 NOT NULL,
  "next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
  "processing_started_at" timestamp with time zone,
  "locked_at" timestamp with time zone,
  "retention_compacted_at" timestamp with time zone
);
CREATE TABLE public."marketplace_activity_history"(
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "activity_id" uuid NOT NULL,
  "stage" text NOT NULL,
  "status" text NOT NULL,
  "details" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE public."marketplace_case_actions"(
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "case_id" uuid NOT NULL,
  "observation_id" uuid NOT NULL,
  "ordinal" integer NOT NULL,
  "action_code" text NOT NULL,
  "mandatory" boolean,
  "deadline" timestamp with time zone,
  "observed_at" timestamp with time zone NOT NULL,
  "capabilities" jsonb DEFAULT '{}'::jsonb NOT NULL
);
CREATE TABLE public."marketplace_case_deadlines"(
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "case_id" uuid NOT NULL,
  "observation_id" uuid NOT NULL,
  "ordinal" integer NOT NULL,
  "purpose" text NOT NULL,
  "responsible" text NOT NULL,
  "value" text,
  "precision" text NOT NULL,
  "timezone" text,
  "source" text NOT NULL,
  "validity" text NOT NULL,
  "metadata" jsonb NOT NULL
);
CREATE TABLE public."marketplace_case_evidence"(
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "case_id" uuid NOT NULL,
  "observation_id" uuid NOT NULL,
  "ordinal" integer NOT NULL,
  "media_type" text NOT NULL,
  "reference" text NOT NULL,
  "metadata" jsonb DEFAULT '{}'::jsonb NOT NULL
);
CREATE TABLE public."marketplace_case_observations"(
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "case_id" uuid NOT NULL,
  "source_key" text NOT NULL,
  "source" text NOT NULL,
  "official_at" timestamp with time zone,
  "observed_at" timestamp with time zone NOT NULL,
  "order_at" timestamp with time zone NOT NULL,
  "state" jsonb NOT NULL,
  "snapshot" jsonb NOT NULL
);
CREATE TABLE public."marketplace_case_sync_control"(
  "case_id" uuid NOT NULL,
  "last_checked_at" timestamp with time zone,
  "next_due_at" timestamp with time zone DEFAULT now() NOT NULL,
  "lease_owner" uuid,
  "lease_until" timestamp with time zone,
  "business_hash" text,
  "case_revision" bigint DEFAULT 1 NOT NULL,
  "failures" integer DEFAULT 0 NOT NULL,
  "last_error" text
);
CREATE TABLE public."marketplace_cases"(
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "marketplace" text NOT NULL,
  "marketplace_account_id" uuid NOT NULL,
  "case_type" text NOT NULL,
  "external_case_id" text NOT NULL,
  "venda_id" uuid,
  "conversation_id" uuid,
  "venda_item_id" uuid,
  "product_id" uuid,
  "listing_id" text,
  "order_id" text,
  "status" text,
  "stage" text,
  "responsible" text DEFAULT 'unknown'::text NOT NULL,
  "needs_action" boolean,
  "reputation_impact" text DEFAULT 'unknown'::text NOT NULL,
  "resolution" jsonb,
  "content" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "reverse_logistics" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "enrichment" jsonb DEFAULT '{"state": "incomplete"}'::jsonb NOT NULL,
  "official_updated_at" timestamp with time zone,
  "snapshot_order_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE public."marketplace_conversation_messages"(
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "conversation_id" uuid NOT NULL,
  "external_message_id" text NOT NULL,
  "direction" text NOT NULL,
  "message_type" text DEFAULT 'text'::text NOT NULL,
  "text" text,
  "sender_id" text,
  "sender_name" text,
  "sent_at" timestamp with time zone NOT NULL,
  "status" text DEFAULT 'received'::text NOT NULL,
  "automatic" boolean DEFAULT false NOT NULL,
  "raw_data" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "marketplace_account_id" uuid,
  "external_message_key" text
);
CREATE TABLE public."marketplace_conversations"(
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "marketplace" text NOT NULL,
  "marketplace_account_id" uuid NOT NULL,
  "external_conversation_id" text NOT NULL,
  "conversation_type" text NOT NULL,
  "external_status" text,
  "status" text DEFAULT 'pending'::text NOT NULL,
  "requires_response" boolean DEFAULT true NOT NULL,
  "unread" boolean DEFAULT true NOT NULL,
  "buyer_id" text,
  "buyer_name" text,
  "product_id" uuid,
  "listing_id" text,
  "order_id" text,
  "sku" text,
  "product_title" text,
  "product_price" numeric(12,2),
  "available_stock" integer,
  "product_status" text,
  "purchased_at" timestamp with time zone,
  "last_incoming_at" timestamp with time zone,
  "last_outgoing_at" timestamp with time zone,
  "last_message_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_message_preview" text,
  "last_error" text,
  "raw_data" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "product_image_url" text,
  "reviewed_at" timestamp with time zone,
  "pack_id" text,
  "seller_id" text,
  "conversation_path" text,
  "counterparty_id" text,
  "messaging_agent" boolean DEFAULT false NOT NULL,
  "last_reconciled_at" timestamp with time zone,
  "shopee_last_message_id" text,
  "shopee_last_incoming_message_id" text,
  "shopee_read_message_id" text,
  "shopee_deleted_message_id" text,
  "shopee_deleted_at" timestamp with time zone
);
CREATE TABLE public."outgoing_marketplace_activities"(
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "destination" text NOT NULL,
  "activity_type" text NOT NULL,
  "product_id" uuid,
  "sku" text NOT NULL,
  "product_name" text,
  "marketplace_account_id" uuid,
  "listing_id" text,
  "status" text DEFAULT 'queued'::text NOT NULL,
  "attempt_count" integer DEFAULT 0 NOT NULL,
  "queue_position" bigint NOT NULL,
  "previous_data" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "requested_data" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "confirmed_data" jsonb,
  "processing_error" text,
  "source_type" text,
  "source_id" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
  "processing_started_at" timestamp with time zone,
  "processed_at" timestamp with time zone,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "stock_version" bigint,
  "deduplication_key" text,
  "remote_execution_state" text DEFAULT 'not_started'::text NOT NULL,
  "photo_confirmation" jsonb,
  "photo_next_at" timestamp with time zone,
  "photo_lease_at" timestamp with time zone,
  "retention_compacted_at" timestamp with time zone
);
CREATE TABLE public."venda"(
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "marketplace" text NOT NULL,
  "order_id" text NOT NULL,
  "status_id" uuid,
  "status_original" text,
  "valor_produtos" numeric(12,2) DEFAULT 0 NOT NULL,
  "valor_frete" numeric(12,2) DEFAULT 0 NOT NULL,
  "valor_comissao" numeric(12,2) DEFAULT 0 NOT NULL,
  "valor_taxas" numeric(12,2) DEFAULT 0 NOT NULL,
  "valor_cashback" numeric(12,2) DEFAULT 0 NOT NULL,
  "valor_plataforma" numeric(12,2) DEFAULT 0 NOT NULL,
  "valor_descontos" numeric(12,2) DEFAULT 0 NOT NULL,
  "valor_liquido" numeric(12,2) DEFAULT 0,
  "data_venda" timestamp with time zone,
  "data_pagamento" timestamp with time zone,
  "data_liberacao" timestamp with time zone,
  "shipment_id" text,
  "raw_data" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "inventory_reserved" boolean DEFAULT false NOT NULL,
  "physical_stock_deducted" boolean DEFAULT false NOT NULL,
  "inventory_processed_at" timestamp with time zone,
  "retention_archived_at" timestamp with time zone
);
CREATE TABLE public."venda_financeiro_identificadores"(
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "venda_id" uuid NOT NULL,
  "marketplace_account_id" uuid NOT NULL,
  "identifier_type" text NOT NULL,
  "identifier_value" text NOT NULL,
  "source" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE public."venda_item"(
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "venda_id" uuid NOT NULL,
  "order_id" text NOT NULL,
  "sku" text NOT NULL,
  "quantidade" integer DEFAULT 1 NOT NULL,
  "valor_unitario" numeric(12,2) DEFAULT 0 NOT NULL,
  "valor_total" numeric(12,2) DEFAULT 0 NOT NULL,
  "raw_data" jsonb DEFAULT '{}'::jsonb NOT NULL
);
CREATE TABLE public."marketplace_case_cache_revision"(
  "singleton" boolean DEFAULT true NOT NULL,
  "revision" bigint DEFAULT 1 NOT NULL
);
CREATE TABLE public."outgoing_marketplace_activity_history"(
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "activity_id" uuid NOT NULL,
  "attempt" integer DEFAULT 0 NOT NULL,
  "stage" text NOT NULL,
  "status" text NOT NULL,
  "details" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE public."pipeline_logs"(
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "run_id" uuid,
  "level" text DEFAULT 'info'::text NOT NULL,
  "message" text NOT NULL,
  "payload" jsonb,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE public."pipeline_runs"(
  "id" uuid DEFAULT gen_random_uuid() NOT NULL,
  "status" public.pipeline_status DEFAULT 'queued'::public.pipeline_status NOT NULL,
  "stage" text DEFAULT 'collect'::text NOT NULL,
  "metrics" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "error_message" text,
  "started_at" timestamp with time zone,
  "finished_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
ALTER TABLE public."marketplace_activities" ADD CONSTRAINT "marketplace_activities_pkey" PRIMARY KEY (id);
ALTER TABLE public."marketplace_activity_history" ADD CONSTRAINT "marketplace_activity_history_pkey" PRIMARY KEY (id);
ALTER TABLE public."marketplace_case_actions" ADD CONSTRAINT "marketplace_case_actions_observation_id_ordinal_key" UNIQUE (observation_id, ordinal);
ALTER TABLE public."marketplace_case_actions" ADD CONSTRAINT "marketplace_case_actions_pkey" PRIMARY KEY (id);
ALTER TABLE public."marketplace_case_deadlines" ADD CONSTRAINT "marketplace_case_deadlines_observation_id_ordinal_key" UNIQUE (observation_id, ordinal);
ALTER TABLE public."marketplace_case_deadlines" ADD CONSTRAINT "marketplace_case_deadlines_pkey" PRIMARY KEY (id);
ALTER TABLE public."marketplace_case_deadlines" ADD CONSTRAINT "marketplace_case_deadlines_precision_check" CHECK (("precision" = ANY (ARRAY['date'::text, 'timestamp'::text, 'unknown'::text])));
ALTER TABLE public."marketplace_case_evidence" ADD CONSTRAINT "marketplace_case_evidence_media_type_check" CHECK ((media_type = ANY (ARRAY['image'::text, 'video'::text, 'attachment'::text])));
ALTER TABLE public."marketplace_case_evidence" ADD CONSTRAINT "marketplace_case_evidence_observation_id_ordinal_key" UNIQUE (observation_id, ordinal);
ALTER TABLE public."marketplace_case_evidence" ADD CONSTRAINT "marketplace_case_evidence_pkey" PRIMARY KEY (id);
ALTER TABLE public."marketplace_case_observations" ADD CONSTRAINT "marketplace_case_observations_case_id_source_key_key" UNIQUE (case_id, source_key);
ALTER TABLE public."marketplace_case_observations" ADD CONSTRAINT "marketplace_case_observations_pkey" PRIMARY KEY (id);
ALTER TABLE public."marketplace_case_sync_control" ADD CONSTRAINT "marketplace_case_sync_control_pkey" PRIMARY KEY (case_id);
ALTER TABLE public."marketplace_cases" ADD CONSTRAINT "marketplace_cases_case_type_check" CHECK ((case_type = ANY (ARRAY['claim'::text, 'return'::text])));
ALTER TABLE public."marketplace_cases" ADD CONSTRAINT "marketplace_cases_external_case_id_check" CHECK ((external_case_id <> ''::text));
ALTER TABLE public."marketplace_cases" ADD CONSTRAINT "marketplace_cases_marketplace_check" CHECK ((marketplace = ANY (ARRAY['mercado_livre'::text, 'shopee'::text])));
ALTER TABLE public."marketplace_cases" ADD CONSTRAINT "marketplace_cases_marketplace_marketplace_account_id_extern_key" UNIQUE (marketplace, marketplace_account_id, external_case_id, case_type);
ALTER TABLE public."marketplace_cases" ADD CONSTRAINT "marketplace_cases_pkey" PRIMARY KEY (id);
ALTER TABLE public."marketplace_cases" ADD CONSTRAINT "marketplace_cases_reputation_impact_check" CHECK ((reputation_impact = ANY (ARRAY['affected'::text, 'not_affected'::text, 'not_applies'::text, 'unknown'::text])));
ALTER TABLE public."marketplace_cases" ADD CONSTRAINT "marketplace_cases_responsible_check" CHECK ((responsible = ANY (ARRAY['buyer'::text, 'seller'::text, 'marketplace'::text, 'unknown'::text])));
ALTER TABLE public."marketplace_conversation_messages" ADD CONSTRAINT "marketplace_conversation_mess_conversation_id_external_mess_key" UNIQUE (conversation_id, external_message_id);
ALTER TABLE public."marketplace_conversation_messages" ADD CONSTRAINT "marketplace_conversation_messages_direction_check" CHECK ((direction = ANY (ARRAY['incoming'::text, 'outgoing'::text, 'system'::text])));
ALTER TABLE public."marketplace_conversation_messages" ADD CONSTRAINT "marketplace_conversation_messages_pkey" PRIMARY KEY (id);
ALTER TABLE public."marketplace_conversation_messages" ADD CONSTRAINT "marketplace_conversation_messages_status_check" CHECK ((status = ANY (ARRAY['received'::text, 'queued'::text, 'sent'::text, 'error'::text, 'blocked'::text])));
ALTER TABLE public."marketplace_conversations" ADD CONSTRAINT "marketplace_conversations_conversation_type_check" CHECK ((conversation_type = ANY (ARRAY['question'::text, 'chat'::text, 'post_sale'::text, 'claim'::text])));
ALTER TABLE public."marketplace_conversations" ADD CONSTRAINT "marketplace_conversations_marketplace_check" CHECK ((marketplace = ANY (ARRAY['mercado_livre'::text, 'shopee'::text])));
ALTER TABLE public."marketplace_conversations" ADD CONSTRAINT "marketplace_conversations_marketplace_marketplace_account_i_key" UNIQUE (marketplace, marketplace_account_id, external_conversation_id);
ALTER TABLE public."marketplace_conversations" ADD CONSTRAINT "marketplace_conversations_pkey" PRIMARY KEY (id);
ALTER TABLE public."marketplace_conversations" ADD CONSTRAINT "marketplace_conversations_status_check" CHECK ((status = ANY (ARRAY['pending'::text, 'answered'::text, 'closed'::text, 'review'::text, 'blocked'::text, 'error'::text])));
ALTER TABLE public."marketplace_conversations" ADD CONSTRAINT "shopee_chat_watermark_ids" CHECK ((((shopee_last_message_id IS NULL) OR (shopee_last_message_id ~ '^[1-9][0-9]{0,19}$'::text)) AND ((shopee_last_incoming_message_id IS NULL) OR (shopee_last_incoming_message_id ~ '^[1-9][0-9]{0,19}$'::text)) AND ((shopee_read_message_id IS NULL) OR (shopee_read_message_id ~ '^[1-9][0-9]{0,19}$'::text)) AND ((shopee_deleted_message_id IS NULL) OR (shopee_deleted_message_id ~ '^[1-9][0-9]{0,19}$'::text))));
ALTER TABLE public."outgoing_marketplace_activities" ADD CONSTRAINT "outgoing_marketplace_activities_activity_type_check" CHECK ((activity_type = ANY (ARRAY['stock_update'::text, 'listing_create'::text, 'listing_update'::text, 'listing_delete'::text, 'answer_send'::text, 'question_answer'::text, 'conversation_read'::text, 'conversation_delete'::text, 'claim_action'::text])));
ALTER TABLE public."outgoing_marketplace_activities" ADD CONSTRAINT "outgoing_marketplace_activities_attempt_count_check" CHECK (((attempt_count >= 0) AND (attempt_count <= 5)));
ALTER TABLE public."outgoing_marketplace_activities" ADD CONSTRAINT "outgoing_marketplace_activities_destination_check" CHECK ((destination = ANY (ARRAY['mercado_livre'::text, 'shopee'::text, 'tiny'::text])));
ALTER TABLE public."outgoing_marketplace_activities" ADD CONSTRAINT "outgoing_marketplace_activities_pkey" PRIMARY KEY (id);
ALTER TABLE public."outgoing_marketplace_activities" ADD CONSTRAINT "outgoing_marketplace_activities_remote_execution_state_check" CHECK ((remote_execution_state = ANY (ARRAY['not_started'::text, 'sending'::text, 'uncertain'::text, 'succeeded'::text, 'confirmed'::text, 'rejected'::text])));
ALTER TABLE public."outgoing_marketplace_activities" ADD CONSTRAINT "outgoing_marketplace_activities_status_check" CHECK ((status = ANY (ARRAY['queued'::text, 'processing'::text, 'retry'::text, 'completed'::text, 'error'::text])));
ALTER TABLE public."venda" ADD CONSTRAINT "venda_marketplace_order_id_key" UNIQUE (marketplace, order_id);
ALTER TABLE public."venda" ADD CONSTRAINT "venda_pkey" PRIMARY KEY (id);
ALTER TABLE public."venda_financeiro_identificadores" ADD CONSTRAINT "venda_financeiro_identificadores_association_key" UNIQUE (venda_id, marketplace_account_id, identifier_type, identifier_value);
ALTER TABLE public."venda_financeiro_identificadores" ADD CONSTRAINT "venda_financeiro_identificadores_identifier_type_check" CHECK ((length(btrim(identifier_type)) > 0));
ALTER TABLE public."venda_financeiro_identificadores" ADD CONSTRAINT "venda_financeiro_identificadores_identifier_value_check" CHECK ((length(btrim(identifier_value)) > 0));
ALTER TABLE public."venda_financeiro_identificadores" ADD CONSTRAINT "venda_financeiro_identificadores_pkey" PRIMARY KEY (id);
ALTER TABLE public."venda_financeiro_identificadores" ADD CONSTRAINT "venda_financeiro_identificadores_source_check" CHECK ((length(btrim(source)) > 0));
ALTER TABLE public."venda_item" ADD CONSTRAINT "venda_item_pkey" PRIMARY KEY (id);
ALTER TABLE public."venda_item" ADD CONSTRAINT "venda_item_quantidade_check" CHECK ((quantidade > 0));
ALTER TABLE public."venda_item" ADD CONSTRAINT "venda_item_venda_id_sku_key" UNIQUE (venda_id, sku);
ALTER TABLE public."marketplace_case_cache_revision" ADD CONSTRAINT "marketplace_case_cache_revision_pkey" PRIMARY KEY (singleton);
ALTER TABLE public."marketplace_case_cache_revision" ADD CONSTRAINT "marketplace_case_cache_revision_singleton_check" CHECK (singleton);
ALTER TABLE public."outgoing_marketplace_activity_history" ADD CONSTRAINT "outgoing_marketplace_activity_history_pkey" PRIMARY KEY (id);
ALTER TABLE public."pipeline_logs" ADD CONSTRAINT "pipeline_logs_pkey" PRIMARY KEY (id);
ALTER TABLE public."pipeline_runs" ADD CONSTRAINT "pipeline_runs_pkey" PRIMARY KEY (id);
ALTER TABLE public."marketplace_activities" ADD CONSTRAINT "marketplace_activities_venda_id_fkey" FOREIGN KEY (venda_id) REFERENCES public.venda(id) ON DELETE SET NULL;
ALTER TABLE public."marketplace_activity_history" ADD CONSTRAINT "marketplace_activity_history_activity_id_fkey" FOREIGN KEY (activity_id) REFERENCES public.marketplace_activities(id) ON DELETE CASCADE;
ALTER TABLE public."marketplace_case_actions" ADD CONSTRAINT "marketplace_case_actions_case_id_fkey" FOREIGN KEY (case_id) REFERENCES public.marketplace_cases(id) ON DELETE CASCADE;
ALTER TABLE public."marketplace_case_actions" ADD CONSTRAINT "marketplace_case_actions_observation_id_fkey" FOREIGN KEY (observation_id) REFERENCES public.marketplace_case_observations(id) ON DELETE CASCADE;
ALTER TABLE public."marketplace_case_deadlines" ADD CONSTRAINT "marketplace_case_deadlines_case_id_fkey" FOREIGN KEY (case_id) REFERENCES public.marketplace_cases(id) ON DELETE CASCADE;
ALTER TABLE public."marketplace_case_deadlines" ADD CONSTRAINT "marketplace_case_deadlines_observation_id_fkey" FOREIGN KEY (observation_id) REFERENCES public.marketplace_case_observations(id) ON DELETE CASCADE;
ALTER TABLE public."marketplace_case_evidence" ADD CONSTRAINT "marketplace_case_evidence_case_id_fkey" FOREIGN KEY (case_id) REFERENCES public.marketplace_cases(id) ON DELETE CASCADE;
ALTER TABLE public."marketplace_case_evidence" ADD CONSTRAINT "marketplace_case_evidence_observation_id_fkey" FOREIGN KEY (observation_id) REFERENCES public.marketplace_case_observations(id) ON DELETE CASCADE;
ALTER TABLE public."marketplace_case_observations" ADD CONSTRAINT "marketplace_case_observations_case_id_fkey" FOREIGN KEY (case_id) REFERENCES public.marketplace_cases(id) ON DELETE CASCADE;
ALTER TABLE public."marketplace_case_sync_control" ADD CONSTRAINT "marketplace_case_sync_control_case_id_fkey" FOREIGN KEY (case_id) REFERENCES public.marketplace_cases(id) ON DELETE CASCADE;
ALTER TABLE public."marketplace_cases" ADD CONSTRAINT "marketplace_cases_conversation_id_fkey" FOREIGN KEY (conversation_id) REFERENCES public.marketplace_conversations(id) ON DELETE SET NULL;
ALTER TABLE public."marketplace_cases" ADD CONSTRAINT "marketplace_cases_marketplace_account_id_fkey" FOREIGN KEY (marketplace_account_id) REFERENCES public.config_marketplace_accounts(id) ON DELETE RESTRICT;
ALTER TABLE public."marketplace_cases" ADD CONSTRAINT "marketplace_cases_product_id_fkey" FOREIGN KEY (product_id) REFERENCES public.products(id) ON DELETE SET NULL;
ALTER TABLE public."marketplace_cases" ADD CONSTRAINT "marketplace_cases_venda_id_fkey" FOREIGN KEY (venda_id) REFERENCES public.venda(id) ON DELETE SET NULL;
ALTER TABLE public."marketplace_cases" ADD CONSTRAINT "marketplace_cases_venda_item_id_fkey" FOREIGN KEY (venda_item_id) REFERENCES public.venda_item(id) ON DELETE SET NULL;
ALTER TABLE public."marketplace_conversation_messages" ADD CONSTRAINT "marketplace_conversation_messages_conversation_id_fkey" FOREIGN KEY (conversation_id) REFERENCES public.marketplace_conversations(id) ON DELETE CASCADE;
ALTER TABLE public."marketplace_conversation_messages" ADD CONSTRAINT "marketplace_conversation_messages_marketplace_account_id_fkey" FOREIGN KEY (marketplace_account_id) REFERENCES public.config_marketplace_accounts(id) ON DELETE CASCADE;
ALTER TABLE public."marketplace_conversations" ADD CONSTRAINT "marketplace_conversations_marketplace_account_id_fkey" FOREIGN KEY (marketplace_account_id) REFERENCES public.config_marketplace_accounts(id) ON DELETE CASCADE;
ALTER TABLE public."marketplace_conversations" ADD CONSTRAINT "marketplace_conversations_product_id_fkey" FOREIGN KEY (product_id) REFERENCES public.products(id) ON DELETE SET NULL;
ALTER TABLE public."outgoing_marketplace_activities" ADD CONSTRAINT "outgoing_marketplace_activities_marketplace_account_id_fkey" FOREIGN KEY (marketplace_account_id) REFERENCES public.config_marketplace_accounts(id) ON DELETE SET NULL;
ALTER TABLE public."outgoing_marketplace_activities" ADD CONSTRAINT "outgoing_marketplace_activities_product_id_fkey" FOREIGN KEY (product_id) REFERENCES public.products(id) ON DELETE SET NULL;
ALTER TABLE public."venda" ADD CONSTRAINT "venda_status_id_fkey" FOREIGN KEY (status_id) REFERENCES public.status_venda(id);
ALTER TABLE public."venda_financeiro_identificadores" ADD CONSTRAINT "venda_financeiro_identificadores_marketplace_account_id_fkey" FOREIGN KEY (marketplace_account_id) REFERENCES public.config_marketplace_accounts(id) ON DELETE RESTRICT;
ALTER TABLE public."venda_financeiro_identificadores" ADD CONSTRAINT "venda_financeiro_identificadores_venda_id_fkey" FOREIGN KEY (venda_id) REFERENCES public.venda(id) ON DELETE CASCADE;
ALTER TABLE public."venda_item" ADD CONSTRAINT "venda_item_venda_id_fkey" FOREIGN KEY (venda_id) REFERENCES public.venda(id) ON DELETE CASCADE;
ALTER TABLE public."outgoing_marketplace_activity_history" ADD CONSTRAINT "outgoing_marketplace_activity_history_activity_id_fkey" FOREIGN KEY (activity_id) REFERENCES public.outgoing_marketplace_activities(id) ON DELETE CASCADE;
ALTER TABLE public."pipeline_logs" ADD CONSTRAINT "pipeline_logs_run_id_fkey" FOREIGN KEY (run_id) REFERENCES public.pipeline_runs(id) ON DELETE CASCADE;
ALTER TABLE public."marketplace_activities" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."marketplace_case_actions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."marketplace_case_deadlines" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."marketplace_case_observations" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."marketplace_case_sync_control" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."marketplace_cases" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."marketplace_conversation_messages" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."marketplace_conversations" ENABLE ROW LEVEL SECURITY;
INSERT INTO public.marketplace_case_cache_revision(singleton) VALUES(true);
CREATE OR REPLACE FUNCTION public.notify_marketplace_worker_queue()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
begin
  if new.status in ('queued','retry') then
    if tg_op='UPDATE' then
      if old.status in ('queued','retry') and old.next_attempt_at is not distinct from new.next_attempt_at then
        return null;
      end if;
    end if;
    perform pg_notify(tg_argv[0], '');
  end if;
  return null;
end;
$function$;
CREATE OR REPLACE FUNCTION public.preserve_shopee_chat_action_state()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
begin
  if new.marketplace <> 'shopee' then return new; end if;
  if tg_op = 'UPDATE' then
    if old.shopee_last_message_id is not null and
      (new.shopee_last_message_id is null or new.shopee_last_message_id::numeric < old.shopee_last_message_id::numeric) then
      new.shopee_last_message_id := old.shopee_last_message_id;
    end if;
    if old.shopee_last_incoming_message_id is not null and
      (new.shopee_last_incoming_message_id is null or new.shopee_last_incoming_message_id::numeric < old.shopee_last_incoming_message_id::numeric) then
      new.shopee_last_incoming_message_id := old.shopee_last_incoming_message_id;
      new.unread := old.unread;
    end if;
  end if;
  if new.shopee_read_message_id is not null and new.shopee_last_message_id is not null then
    if new.shopee_last_message_id::numeric <= new.shopee_read_message_id::numeric then
      new.unread := false;
    elsif tg_op = 'UPDATE' and new.shopee_read_message_id is distinct from old.shopee_read_message_id then
      -- A new message arrived after the queued read snapshot.
      new.unread := old.unread;
    end if;
  end if;
  if new.shopee_deleted_message_id is not null and new.shopee_last_message_id is not null
    and new.shopee_last_message_id::numeric > new.shopee_deleted_message_id::numeric then
    new.shopee_deleted_at := null;
  end if;
  return new;
end;
$function$;
CREATE OR REPLACE FUNCTION public.capture_sale_financial_identifiers()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  if new.marketplace <> 'mercado_livre' or new.raw_data->'sale_identifiers' is null then
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if old.raw_data->>'marketplace_account_id' is not null
       and old.raw_data->>'marketplace_account_id' is distinct from new.raw_data->>'marketplace_account_id' then
      raise exception 'Venda pertence a outra conta Mercado Livre';
    end if;
    if old.raw_data->'sale_identifiers' is not distinct from new.raw_data->'sale_identifiers' then
      return new;
    end if;
  end if;
  perform public.persist_sale_financial_identifiers(
    new.id, (new.raw_data->>'marketplace_account_id')::uuid,
    new.raw_data->'sale_identifiers'->>'source',
    new.raw_data->'sale_identifiers'->'identifiers');
  return new;
end;
$function$;
CREATE OR REPLACE FUNCTION public.bump_marketplace_case_cache_revision()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare target uuid; related uuid;
begin
  if current_setting('app.case_revision_batch',true)='1' then
    if TG_OP='DELETE' then return old; end if; return new;
  end if;
  if TG_TABLE_NAME='outgoing_marketplace_activities' then
    if coalesce(new.activity_type,old.activity_type)<>'claim_action' then
      if TG_OP='DELETE' then return old; end if; return new;
    end if;
  end if;
  if TG_OP='UPDATE' and to_jsonb(new)-array['updated_at','enrichment','snapshot_order_at'] = to_jsonb(old)-array['updated_at','enrichment','snapshot_order_at'] then return new; end if;
  if TG_TABLE_NAME='marketplace_conversation_messages' then
    related:=coalesce(new.conversation_id,old.conversation_id);
    if not exists(select 1 from marketplace_cases where conversation_id=related) then
      if TG_OP='DELETE' then return old; end if; return new;
    end if;
    update marketplace_case_sync_control set case_revision=case_revision+1 where case_id in(select id from marketplace_cases where conversation_id=related);
  elsif TG_TABLE_NAME='marketplace_cases' and TG_OP<>'DELETE' then
    target:=new.id;
    insert into marketplace_case_sync_control(case_id) values(target) on conflict do nothing;
    update marketplace_case_sync_control set case_revision=case_revision+1 where case_id=target;
  elsif TG_TABLE_NAME='outgoing_marketplace_activities' then
    target:=coalesce(new.source_id,old.source_id)::uuid;
    update marketplace_case_sync_control set case_revision=case_revision+1 where case_id=target;
  end if;
  update marketplace_case_cache_revision set revision=revision+1 where singleton;
  if TG_OP='DELETE' then return old; end if; return new;
end $function$;
CREATE OR REPLACE FUNCTION public.fill_marketplace_conversation_product()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare linked record;
begin
  if new.listing_id is null then return new; end if;
  select listing.product_id, listing.sku,
    coalesce(listing.titulo_marketplace, product.title) as title,
    coalesce(listing.valor_marketplace, product.price) as price,
    coalesce(stock.estoque_disponivel, listing.estoque_marketplace) as available_stock,
    listing.status_anuncio,
    coalesce(listing.raw_data #>> '{pictures,0,secure_url}', listing.raw_data #>> '{image,image_url_list,0}', listing.raw_data ->> 'thumbnail') as image_url,
    listing.raw_data ->> 'permalink' as permalink
  into linked
  from product_marketplaces listing
  left join products product on product.id = listing.product_id
  left join estoque stock on stock.product_id = listing.product_id
  where listing.marketplace_account_id = new.marketplace_account_id
    and listing.marketplace_product_id = new.listing_id limit 1;
  if found then
    new.product_id := coalesce(new.product_id, linked.product_id);
    new.sku := coalesce(new.sku, linked.sku);
    new.product_title := coalesce(new.product_title, linked.title);
    new.product_price := coalesce(new.product_price, linked.price);
    new.available_stock := coalesce(linked.available_stock, new.available_stock);
    new.product_status := coalesce(linked.status_anuncio, new.product_status);
    new.product_image_url := coalesce(new.product_image_url, linked.image_url);
    if linked.permalink is not null then
      new.raw_data := coalesce(new.raw_data, '{}'::jsonb) || jsonb_build_object(
        'item_permalink', linked.permalink,
        'marketplace_url', linked.permalink || case when new.conversation_type = 'question' then '#questions' else '' end);
    end if;
  end if;
  return new;
end;
$function$;
CREATE OR REPLACE FUNCTION public.touch_marketplace_conversation_from_message()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
begin
  if tg_op = 'UPDATE' and new is not distinct from old then
    return new;
  end if;

  update marketplace_conversations
  set updated_at = clock_timestamp()
  where id = case when tg_op = 'DELETE' then old.conversation_id else new.conversation_id end;

  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$function$;
CREATE OR REPLACE FUNCTION private.reset_sale_retention_marker()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
BEGIN
 IF OLD.retention_archived_at IS NOT NULL AND NEW.retention_archived_at IS NOT DISTINCT FROM OLD.retention_archived_at
   AND (NEW.raw_data IS DISTINCT FROM OLD.raw_data OR NEW.status_id IS DISTINCT FROM OLD.status_id
   OR NEW.status_original IS DISTINCT FROM OLD.status_original OR NEW.inventory_reserved IS DISTINCT FROM OLD.inventory_reserved
   OR NEW.physical_stock_deducted IS DISTINCT FROM OLD.physical_stock_deducted)
 THEN NEW.retention_archived_at:=NULL; END IF;
 RETURN NEW;
END $function$;
CREATE TRIGGER notify_marketplace_worker_incoming AFTER INSERT OR UPDATE OF status, next_attempt_at ON public.marketplace_activities FOR EACH ROW EXECUTE FUNCTION public.notify_marketplace_worker_queue('marketplace_worker_incoming');
CREATE TRIGGER marketplace_case_cache_case AFTER INSERT OR DELETE OR UPDATE ON public.marketplace_cases FOR EACH ROW EXECUTE FUNCTION public.bump_marketplace_case_cache_revision();
CREATE TRIGGER marketplace_case_cache_message AFTER INSERT OR DELETE OR UPDATE ON public.marketplace_conversation_messages FOR EACH ROW EXECUTE FUNCTION public.bump_marketplace_case_cache_revision();
CREATE TRIGGER trg_touch_marketplace_conversation_from_message AFTER INSERT OR DELETE OR UPDATE ON public.marketplace_conversation_messages FOR EACH ROW EXECUTE FUNCTION public.touch_marketplace_conversation_from_message();
CREATE TRIGGER trg_fill_marketplace_conversation_product BEFORE INSERT OR UPDATE OF marketplace_account_id, listing_id, product_id, sku ON public.marketplace_conversations FOR EACH ROW EXECUTE FUNCTION public.fill_marketplace_conversation_product();
CREATE TRIGGER trg_preserve_shopee_chat_action_state BEFORE INSERT OR UPDATE ON public.marketplace_conversations FOR EACH ROW EXECUTE FUNCTION public.preserve_shopee_chat_action_state();
CREATE TRIGGER marketplace_case_cache_operation AFTER INSERT OR DELETE OR UPDATE ON public.outgoing_marketplace_activities FOR EACH ROW EXECUTE FUNCTION public.bump_marketplace_case_cache_revision();
CREATE TRIGGER notify_marketplace_worker_outgoing AFTER INSERT OR UPDATE OF status, next_attempt_at ON public.outgoing_marketplace_activities FOR EACH ROW EXECUTE FUNCTION public.notify_marketplace_worker_queue('marketplace_worker_outgoing');
CREATE TRIGGER capture_sale_financial_identifiers AFTER INSERT OR UPDATE OF raw_data ON public.venda FOR EACH ROW EXECUTE FUNCTION public.capture_sale_financial_identifiers();
CREATE TRIGGER reset_sale_retention_marker BEFORE UPDATE ON public.venda FOR EACH ROW EXECUTE FUNCTION private.reset_sale_retention_marker();
