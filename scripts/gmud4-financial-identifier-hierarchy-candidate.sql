-- CANDIDATE ONLY. Generate a new migration with the validated CLI and copy this file after review.
-- Not applied to production; must pass SQL/TS/concurrency/regression before publication.

create or replace function public.persist_mercado_livre_payment_finance(
  p_marketplace_account_id uuid,
  p_seller_id text,
  p_order_id text,
  p_expected_payment_ids jsonb,
  p_payment_observations jsonb,
  p_financial_capture jsonb,
  p_allow_net_update boolean,
  p_activity_id text
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  account_row public.config_marketplace_accounts%rowtype;
  payment_item jsonb;
  candidate_sale_id uuid;
  linked_sale_id uuid;
  candidate_count integer;
  payment_count integer := 0;
  payment_key text;
  currency_id text;
  incoming_api_version timestamptz;
  current_snapshot jsonb;
  clean_snapshot jsonb;
  official_identifiers jsonb;
  references_json jsonb;
  order_identifiers jsonb;
  operation_item jsonb;
  operation_key text;
begin
  if p_marketplace_account_id is null or nullif(btrim(p_seller_id), '') is null
     or nullif(btrim(p_order_id), '') is null
     or jsonb_typeof(p_expected_payment_ids) is distinct from 'array'
     or jsonb_typeof(p_payment_observations) is distinct from 'array'
     or jsonb_typeof(p_financial_capture) is distinct from 'object' then
    raise exception 'Identidade ou observacao financeira invalida';
  end if;

  select * into strict account_row
    from public.config_marketplace_accounts
   where id = p_marketplace_account_id and marketplace = 'mercado_livre';
  if coalesce(nullif(account_row.seller_id, ''), nullif(account_row.account_id, '')) is distinct from p_seller_id then
    raise exception 'Seller diverge da conta Mercado Livre';
  end if;

  order_identifiers := case when jsonb_typeof(p_financial_capture->'order_identifiers') = 'array'
    then p_financial_capture->'order_identifiers' else '[]'::jsonb end;
  references_json := case when jsonb_typeof(p_financial_capture->'original_references') = 'object'
    then p_financial_capture->'original_references' else '{}'::jsonb end;

  -- Serialize against the post-Orders_v2 pending read, AFTER the sale transaction commits.
  -- The caller continues to validate official collector, order and membership via the APIs.
  perform pg_advisory_xact_lock(hashtextextended('ml-payment-order:' || p_marketplace_account_id::text || ':' || p_order_id, 0));

  if jsonb_array_length(p_expected_payment_ids) = 0
     or jsonb_array_length(p_payment_observations) = 0
     or exists (select 1 from jsonb_array_elements_text(p_expected_payment_ids) x(value)
                 where nullif(btrim(x.value), '') is null)
     or (select count(distinct value) from jsonb_array_elements_text(p_expected_payment_ids)) <> jsonb_array_length(p_expected_payment_ids)
     or (select count(distinct value->>'id') from jsonb_array_elements(p_payment_observations)) <> jsonb_array_length(p_payment_observations)
     or exists (select 1 from jsonb_array_elements(p_payment_observations) x(value)
                 where nullif(btrim(x.value->>'id'), '') is null
                    or x.value->>'id' not in (select jsonb_array_elements_text(p_expected_payment_ids)))
     or exists (select 1 from jsonb_array_elements(order_identifiers) x(value)
                 where nullif(btrim(x.value->>'identifierType'), '') is null
                    or x.value->>'identifierType' <> btrim(x.value->>'identifierType')
                    or x.value->>'identifierValue' <> btrim(x.value->>'identifierValue')
                    or nullif(btrim(x.value->>'identifierValue'), '') is null
                    or (x.value->>'identifierType' = 'ORDER_ID' and x.value->>'identifierValue' <> p_order_id)
                    or (x.value->>'identifierType' = 'PAYMENT_ID'
                        and x.value->>'identifierValue' not in (select jsonb_array_elements_text(p_expected_payment_ids)))) then
    raise exception 'Identificadores financeiros fora da ordem oficial';
  end if;

  -- Strong identifiers only. PACK_ID, SHIPPING_ID, charge, operation and
  -- other auxiliary identifiers are retained as evidence, never candidates.
  -- A single payment association cannot establish a different ORDER_ID.
  with expected as (
    select value as payment_id from jsonb_array_elements_text(p_expected_payment_ids)
  ), order_candidates as (
    select v.id as venda_id from public.venda v
     where v.marketplace = 'mercado_livre' and v.order_id = p_order_id
       and v.raw_data->>'marketplace_account_id' = p_marketplace_account_id::text
    union
    select i.venda_id from public.venda_financeiro_identificadores i
     where i.marketplace_account_id = p_marketplace_account_id
       and i.identifier_type = 'ORDER_ID' and i.identifier_value = p_order_id
  ), strong_candidates as (
    select venda_id from order_candidates
    union
    select i.venda_id from public.venda_financeiro_identificadores i
      join expected e on i.identifier_value = e.payment_id
     where i.marketplace_account_id = p_marketplace_account_id and i.identifier_type = 'PAYMENT_ID'
    union
    select f.sale_id from public.marketplace_payment_finance f
      join expected e on f.payment_id = e.payment_id
     where f.account_id = p_marketplace_account_id and f.sale_id is not null
  )
  select count(*), min(venda_id::text)::uuid into candidate_count, candidate_sale_id from strong_candidates;

  linked_sale_id := null;
  if candidate_count = 1 and exists (
    select 1 from public.venda v
    where v.id = candidate_sale_id and v.marketplace = 'mercado_livre'
      and v.raw_data->>'marketplace_account_id' = p_marketplace_account_id::text
      -- Legacy alias rows must not override the actual commercial order identity.
      and v.order_id = p_order_id
  ) then
    linked_sale_id := candidate_sale_id;
  end if;

  -- Never replace an already linked payment or silently move its official order.
  -- Conflicting new observations without a prior link may remain pending.
  if exists (
    select 1 from public.marketplace_payment_finance f
    where f.account_id = p_marketplace_account_id
      and f.payment_id in (select jsonb_array_elements_text(p_expected_payment_ids))
      and (f.order_id_official <> p_order_id
        or (f.sale_id is not null and f.sale_id is distinct from linked_sale_id))
  ) then
    raise exception 'Conflito de identidade ou vinculo financeiro previamente registrado';
  end if;

  -- Canonical individual identifiers are established by the verified official order.
  order_identifiers := order_identifiers || jsonb_build_array(
    jsonb_build_object('identifierType','ORDER_ID','identifierValue',p_order_id)
  ) || (select coalesce(jsonb_agg(jsonb_build_object('identifierType','PAYMENT_ID','identifierValue',value)), '[]'::jsonb)
          from jsonb_array_elements_text(p_expected_payment_ids));

  if linked_sale_id is not null and jsonb_array_length(order_identifiers) > 0 then
    perform public.persist_sale_financial_identifiers(
      linked_sale_id, p_marketplace_account_id, 'mercado_livre.payments', order_identifiers
    );
  end if;

  for payment_item in select value from jsonb_array_elements(p_payment_observations) loop
    payment_key := nullif(btrim(payment_item->>'id'), '');
    currency_id := nullif(payment_item->>'currency_id', '');
    if payment_key is null or nullif(payment_item->>'status', '') is null
       or nullif(payment_item->>'observed_at', '') is null
       or currency_id is null
       or payment_item->>'id' not in (select jsonb_array_elements_text(p_expected_payment_ids)) then
      raise exception 'Snapshot de pagamento sem identidade oficial completa';
    end if;

    clean_snapshot := payment_item - 'observed_at' - 'source_activity_id';
    clean_snapshot := clean_snapshot || jsonb_build_object('order_id_official', p_order_id);
    incoming_api_version := nullif(payment_item->>'api_updated_at', '')::timestamptz;
    current_snapshot := null;
    select f.current_snapshot into current_snapshot
      from public.marketplace_payment_finance f
     where f.account_id = p_marketplace_account_id and f.payment_id = payment_key
     for update;

    if current_snapshot is null or clean_snapshot is distinct from (current_snapshot - 'observed_at' - 'source_activity_id')
       then
      insert into public.marketplace_payment_finance_history
        (account_id, payment_id, sale_id, order_id_official, observed_at, api_updated_at, source_activity_id, snapshot)
      values
        (p_marketplace_account_id, payment_key, linked_sale_id, p_order_id,
         (payment_item->>'observed_at')::timestamptz, incoming_api_version, p_activity_id, clean_snapshot)
      on conflict (account_id, payment_id, snapshot) do nothing;
    end if;

    official_identifiers := jsonb_build_array(jsonb_build_object('identifierType','PAYMENT_ID','identifierValue',payment_key));
    if nullif(payment_item->>'source_id','') is not null then
      official_identifiers := official_identifiers || jsonb_build_array(jsonb_build_object('identifierType','SOURCE_ID','identifierValue',payment_item->>'source_id'));
    end if;
    if nullif(payment_item->>'operation_id','') is not null then
      official_identifiers := official_identifiers || jsonb_build_array(jsonb_build_object('identifierType','OPERATION_ID','identifierValue',payment_item->>'operation_id'));
    end if;
    if jsonb_typeof(payment_item->'operation_ids') = 'array' then
      for operation_item in select value from jsonb_array_elements(payment_item->'operation_ids') loop
        operation_key := case jsonb_typeof(operation_item)
          when 'string' then operation_item #>> '{}'
          when 'number' then operation_item #>> '{}'
          when 'object' then operation_item->>'id'
          else null
        end;
        if nullif(btrim(operation_key), '') is not null then
          official_identifiers := official_identifiers || jsonb_build_array(jsonb_build_object('identifierType','OPERATION_ID','identifierValue',btrim(operation_key)));
        end if;
      end loop;
    end if;

    insert into public.marketplace_payment_finance as current
      (account_id, payment_id, sale_id, order_id_official, source_id, operation_id,
       currency, status, approved_at, predicted_release_at, effective_release_at,
       transaction_amount, transaction_amount_refunded, net_received_amount, shipping_amount,
       official_identifiers, original_references, current_snapshot, source_activity_id, api_updated_at, observed_at, updated_at)
    values
      (p_marketplace_account_id, payment_key, linked_sale_id, p_order_id,
       nullif(payment_item->>'source_id',''), nullif(payment_item->>'operation_id',''), currency_id,
       payment_item->>'status', nullif(payment_item->>'date_approved','')::timestamptz,
       case when payment_item->>'money_release_status' is distinct from 'released'
         then nullif(payment_item->>'money_release_date','')::timestamptz end,
       case when payment_item->>'money_release_status' = 'released'
         then nullif(payment_item->>'money_release_date','')::timestamptz end,
       nullif(payment_item->>'transaction_amount','')::numeric,
       nullif(payment_item->>'transaction_amount_refunded','')::numeric,
       nullif(payment_item->>'net_received_amount','')::numeric,
       nullif(payment_item->>'shipping_amount','')::numeric,
       official_identifiers, references_json, clean_snapshot, p_activity_id, incoming_api_version,
       (payment_item->>'observed_at')::timestamptz, now())
    on conflict (account_id, payment_id) do update set
      sale_id = coalesce(excluded.sale_id, current.sale_id),
      order_id_official = excluded.order_id_official,
      source_id = coalesce(excluded.source_id, current.source_id),
      operation_id = coalesce(excluded.operation_id, current.operation_id),
      official_identifiers = current.official_identifiers || excluded.official_identifiers,
      original_references = jsonb_set(
        current.original_references || excluded.original_references,
        '{reference_history}',
        (select coalesce(jsonb_agg(distinct value), '[]'::jsonb)
           from jsonb_array_elements(
             coalesce(current.original_references->'reference_history','[]'::jsonb)
             || coalesce(excluded.original_references->'reference_history','[]'::jsonb)
             || case when current.original_references - 'reference_history' <> '{}'::jsonb
                 then jsonb_build_array(current.original_references - 'reference_history') else '[]'::jsonb end
             || case when excluded.original_references - 'reference_history' <> '{}'::jsonb
                 then jsonb_build_array(excluded.original_references - 'reference_history') else '[]'::jsonb end
           ) as refs(value)), true),
      currency = case when (excluded.api_updated_at is null and current.api_updated_at is null) or (excluded.api_updated_at is not null and (current.api_updated_at is null or excluded.api_updated_at >= current.api_updated_at)) then excluded.currency else current.currency end,
      status = case when (excluded.api_updated_at is null and current.api_updated_at is null) or (excluded.api_updated_at is not null and (current.api_updated_at is null or excluded.api_updated_at >= current.api_updated_at)) then excluded.status else current.status end,
      approved_at = case when (excluded.api_updated_at is null and current.api_updated_at is null) or (excluded.api_updated_at is not null and (current.api_updated_at is null or excluded.api_updated_at >= current.api_updated_at)) then excluded.approved_at else current.approved_at end,
      predicted_release_at = case when (excluded.api_updated_at is null and current.api_updated_at is null) or (excluded.api_updated_at is not null and (current.api_updated_at is null or excluded.api_updated_at >= current.api_updated_at)) then excluded.predicted_release_at else current.predicted_release_at end,
      effective_release_at = case when (excluded.api_updated_at is null and current.api_updated_at is null) or (excluded.api_updated_at is not null and (current.api_updated_at is null or excluded.api_updated_at >= current.api_updated_at)) then excluded.effective_release_at else current.effective_release_at end,
      transaction_amount = case when (excluded.api_updated_at is null and current.api_updated_at is null) or (excluded.api_updated_at is not null and (current.api_updated_at is null or excluded.api_updated_at >= current.api_updated_at)) then excluded.transaction_amount else current.transaction_amount end,
      transaction_amount_refunded = case when (excluded.api_updated_at is null and current.api_updated_at is null) or (excluded.api_updated_at is not null and (current.api_updated_at is null or excluded.api_updated_at >= current.api_updated_at)) then excluded.transaction_amount_refunded else current.transaction_amount_refunded end,
      net_received_amount = case when (excluded.api_updated_at is null and current.api_updated_at is null) or (excluded.api_updated_at is not null and (current.api_updated_at is null or excluded.api_updated_at >= current.api_updated_at)) then excluded.net_received_amount else current.net_received_amount end,
      shipping_amount = case when (excluded.api_updated_at is null and current.api_updated_at is null) or (excluded.api_updated_at is not null and (current.api_updated_at is null or excluded.api_updated_at >= current.api_updated_at)) then excluded.shipping_amount else current.shipping_amount end,
      current_snapshot = case when (excluded.api_updated_at is null and current.api_updated_at is null) or (excluded.api_updated_at is not null and (current.api_updated_at is null or excluded.api_updated_at >= current.api_updated_at)) then excluded.current_snapshot else current.current_snapshot end,
      source_activity_id = case when (excluded.api_updated_at is null and current.api_updated_at is null) or (excluded.api_updated_at is not null and (current.api_updated_at is null or excluded.api_updated_at >= current.api_updated_at)) then excluded.source_activity_id else current.source_activity_id end,
      api_updated_at = greatest(current.api_updated_at, excluded.api_updated_at),
      observed_at = greatest(current.observed_at, excluded.observed_at),
      updated_at = now()
      where current.order_id_official = excluded.order_id_official
        and (current.sale_id is null or excluded.sale_id is null or current.sale_id = excluded.sale_id);
    if not found then raise exception 'Conflito concorrente de identidade financeira'; end if;
    payment_count := payment_count + 1;
  end loop;

  return jsonb_build_object('persisted', true, 'sale_id', linked_sale_id,
    'link_status', case when linked_sale_id is null then 'pending' else 'linked' end,
    'payment_count', payment_count, 'source_activity_id', p_activity_id);
end;
$$;

revoke all on function public.persist_mercado_livre_payment_finance(uuid, text, text, jsonb, jsonb, jsonb, boolean, text)
  from public, anon, authenticated;
grant execute on function public.persist_mercado_livre_payment_finance(uuid, text, text, jsonb, jsonb, jsonb, boolean, text)
  to service_role;

-- Service-only read, serialized with payment persistence. No API call, run or write on no pending.
create or replace function public.read_pending_mercado_livre_payment_reconciliation(p_account_id uuid,p_order_id text)
returns jsonb language plpgsql security invoker set search_path = public, pg_temp as $$
declare pending jsonb;
begin
  if p_account_id is null or nullif(btrim(p_order_id),'') is null then
    raise exception 'Identidade da reconciliacao financeira invalida';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('ml-payment-order:' || p_account_id::text || ':' || p_order_id, 0));
  select coalesce(jsonb_agg(jsonb_build_object('payment_id',f.payment_id,'source_activity_id',f.source_activity_id,'original_references',f.original_references) order by f.payment_id),'[]'::jsonb)
  into pending from public.marketplace_payment_finance f
  where f.account_id=p_account_id and f.order_id_official=p_order_id and f.sale_id is null;
  return pending;
end;
$$;
revoke all on function public.read_pending_mercado_livre_payment_reconciliation(uuid,text) from public,anon,authenticated;
grant execute on function public.read_pending_mercado_livre_payment_reconciliation(uuid,text) to service_role;

create or replace function public.claim_mercado_livre_payment_reconciliation(
  p_account_id uuid,
  p_order_id text,
  p_owner_activity_id text
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  claimed_order text;
begin
  if p_account_id is null or nullif(btrim(p_order_id), '') is null
     or nullif(btrim(p_owner_activity_id), '') is null then
    raise exception 'Identidade da reconciliacao financeira invalida';
  end if;

  perform 1 from public.config_marketplace_accounts
   where id = p_account_id and marketplace = 'mercado_livre';
  if not found then raise exception 'Conta Mercado Livre nao encontrada'; end if;

  perform pg_advisory_xact_lock(hashtextextended('ml-payment-order:' || p_account_id::text || ':' || p_order_id, 0));

  insert into public.marketplace_payment_reconciliation_runs
    (account_id, order_id, owner_activity_id, status)
  values (p_account_id, p_order_id, p_owner_activity_id, 'processing')
  on conflict (account_id, order_id) do update
    set owner_activity_id = excluded.owner_activity_id,
        status = 'processing',
        last_error = null,
        started_at = now(),
        updated_at = now()
    where marketplace_payment_reconciliation_runs.status = 'failed'
       or (marketplace_payment_reconciliation_runs.status = 'completed' and exists (
           select 1 from public.marketplace_payment_finance f
           where f.account_id = p_account_id and f.order_id_official = p_order_id and f.sale_id is null
       ))
  returning order_id into claimed_order;

  return jsonb_build_object('claimed', claimed_order is not null);
end;
$$;

create or replace function public.finish_mercado_livre_payment_reconciliation(
  p_account_id uuid,
  p_order_id text,
  p_owner_activity_id text,
  p_succeeded boolean,
  p_error text default null
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  updated_count integer;
  completed boolean;
begin
  perform pg_advisory_xact_lock(hashtextextended('ml-payment-order:' || p_account_id::text || ':' || p_order_id, 0));
  completed := p_succeeded is true and not exists (
    select 1 from public.marketplace_payment_finance f
    where f.account_id = p_account_id and f.order_id_official = p_order_id and f.sale_id is null
  );
  update public.marketplace_payment_reconciliation_runs
     set status = case when completed then 'completed' else 'failed' end,
         last_error = case when completed then null else left(coalesce(p_error, 'Persistencia concluida mas pagamentos continuam sem vinculo.'), 2000) end,
         updated_at = now()
   where account_id = p_account_id
     and order_id = p_order_id
     and owner_activity_id = p_owner_activity_id
     and status = 'processing';
  get diagnostics updated_count = row_count;
  if updated_count <> 1 then raise exception 'A reconciliacao financeira nao pertence a esta atividade'; end if;
  return jsonb_build_object('finished', true, 'status', case when completed then 'completed' else 'failed' end);
end;
$$;

revoke all on function public.claim_mercado_livre_payment_reconciliation(uuid, text, text)
  from public, anon, authenticated;
revoke all on function public.finish_mercado_livre_payment_reconciliation(uuid, text, text, boolean, text)
  from public, anon, authenticated;
grant execute on function public.claim_mercado_livre_payment_reconciliation(uuid, text, text)
  to service_role;
grant execute on function public.finish_mercado_livre_payment_reconciliation(uuid, text, text, boolean, text)
  to service_role;
