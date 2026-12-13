-- Privileged on-demand requests share the existing marketplace activity queue.
-- The worker handles only this fixed operation and passes arguments as an argv array.
create or replace function public.request_financial_refresh(
  p_request_id uuid,
  p_accounts text[],
  p_start timestamptz default null,
  p_end timestamptz default null
)
returns table(id uuid, status text, duplicated boolean)
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  normalized_accounts text[];
  request_payload jsonb;
  external_id text;
  prior public.marketplace_activities%rowtype;
begin
  if p_request_id is null then raise exception 'request_id is required'; end if;
  if p_accounts is null or cardinality(p_accounts) not between 1 and 3 then raise exception 'one to three accounts required'; end if;
  if exists(select 1 from unnest(p_accounts) a where a is null or a not in ('ML-ED','ML-GI','ML-MEI')) then raise exception 'unsupported Mercado Livre account'; end if;
  if cardinality(p_accounts) <> cardinality(array(select distinct unnest(p_accounts))) then raise exception 'duplicate account'; end if;
  normalized_accounts := array(select unnest(p_accounts) order by 1);

  if (p_start is null) <> (p_end is null) then raise exception 'start and end must be supplied together'; end if;
  if p_start is not null and (
    p_start < '2026-10-01T03:00:00Z'::timestamptz or
    p_end <= p_start or p_end > now() or
    p_start <> (date_trunc('day', p_start at time zone 'America/Sao_Paulo') at time zone 'America/Sao_Paulo')
  ) then raise exception 'invalid period; BRT midnight start and end not future'; end if;

  -- Serialize validation and enqueue so overlapping account requests cannot race.
  perform pg_advisory_xact_lock(hashtextextended('financial_refresh_request', 0));
  external_id := 'financial_refresh:' || p_request_id::text;
  request_payload := jsonb_build_object(
    'requestId', p_request_id,
    'accounts', to_jsonb(normalized_accounts),
    'start', p_start,
    'end', p_end,
    'mode', case when p_start is null then 'incremental' else 'period' end
  );
  select * into prior from public.marketplace_activities
   where marketplace = 'mercado_livre' and external_event_id = external_id for update;
  if prior.id is not null then
    if prior.raw_payload is distinct from request_payload then raise exception 'request_id was already used with different parameters'; end if;
    return query select prior.id, prior.status, true;
    return;
  end if;
  if exists (
    select 1
      from public.marketplace_activities a
     where a.event_type = 'financial_refresh'
       and a.status in ('queued','retry','processing')
       and exists (
         select 1 from jsonb_array_elements_text(a.raw_payload->'accounts') requested(account_name)
          where requested.account_name = any(normalized_accounts)
       )
  ) then raise exception 'an active financial refresh already covers one or more requested accounts'; end if;

  return query
    select * from public.enqueue_marketplace_activity_idempotently(
      'mercado_livre', 'financial_refresh', external_id, null,
      'Atualização financeira solicitada.', 'queued', external_id, request_payload,
      null, now(), null
    );
end;
$$;

revoke all on function public.request_financial_refresh(uuid,text[],timestamptz,timestamptz) from public, anon, authenticated;
grant execute on function public.request_financial_refresh(uuid,text[],timestamptz,timestamptz) to service_role;
comment on function public.request_financial_refresh(uuid,text[],timestamptz,timestamptz) is
  'Enqueues only a validated Mercado Livre financial refresh in marketplace_activities; service_role only.';

-- Financial imports run in a background worker task and renew their lease.
-- Give a killed importer enough time to hit its fixed 45-minute process timeout
-- before the existing queue recovers the request; keep all other leases at 10m.
drop function if exists public.claim_marketplace_activity_queue(integer);
create function public.claim_marketplace_activity_queue(
  p_limit integer default 10,
  p_include_financial_refresh boolean default false
)
returns setof public.marketplace_activities
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
begin
  update public.marketplace_activities
     set status = 'error',
         processing_error = coalesce(processing_error, 'Webhook payments interrompido; requer ação explícita.'),
         processed_at = null,
         processing_started_at = null,
         locked_at = null
   where status = 'processing'
     and locked_at < now() - interval '10 minutes'
     and marketplace = 'mercado_livre'
     and coalesce(
       coalesce(raw_payload->'notification', raw_payload)->>'topic',
       coalesce(raw_payload->'notification', raw_payload)->>'type'
     ) = 'payments';

  return query
  with candidates as (
    select id
      from public.marketplace_activities
     where ((status in ('queued', 'retry') and next_attempt_at <= now())
            and (p_include_financial_refresh or coalesce(event_type, '') <> 'financial_refresh'))
        or (status = 'processing' and (p_include_financial_refresh or coalesce(event_type, '') <> 'financial_refresh')
            and locked_at < now() -
            case when event_type = 'financial_refresh' then interval '50 minutes' else interval '10 minutes' end
            and not (marketplace = 'mercado_livre'
              and coalesce(
                coalesce(raw_payload->'notification', raw_payload)->>'topic',
                coalesce(raw_payload->'notification', raw_payload)->>'type'
              ) = 'payments'))
     order by (event_type = 'case_reconcile') nulls first, received_at, id
     for update skip locked
     limit greatest(1, least(coalesce(p_limit, 10), 50))
  )
  update public.marketplace_activities activity
     set status = 'processing',
         attempt_count = activity.attempt_count + 1,
         processing_started_at = now(),
         locked_at = now(),
         processing_error = null
    from candidates
   where activity.id = candidates.id
  returning activity.*;
end;
$$;

revoke all on function public.claim_marketplace_activity_queue(integer,boolean) from public, anon, authenticated;
grant execute on function public.claim_marketplace_activity_queue(integer,boolean) to service_role;
