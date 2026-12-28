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
  if p_accounts is null or cardinality(p_accounts) not between 1 and 5 then raise exception 'one to five accounts required'; end if;
  if exists(select 1 from unnest(p_accounts) a where a is null or a not in ('ML-ED','ML-GI','ML-MEI','SP-ED','SP-GI')) then raise exception 'unsupported marketplace account'; end if;
  if cardinality(p_accounts) <> cardinality(array(select distinct unnest(p_accounts))) then raise exception 'duplicate account'; end if;
  if p_start is null and p_accounts && array['SP-ED','SP-GI'] then raise exception 'Shopee requires an explicit period'; end if;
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
  'Enqueues only a validated marketplace financial refresh in marketplace_activities; service_role only.';


-- Aggregate in Postgres; no raw financial rows cross the API for summaries.
create function public.finance_month_groups(p_start timestamptz,p_end timestamptz)
returns table(source text,group_kind text,amount_cents bigint,movement_count bigint,unknown_count bigint)
language sql stable security invoker set search_path=public,pg_temp as $$
 select m.source,m.group_kind,coalesce(sum(round(m.signed_amount*100)),0)::bigint,count(*),count(*) filter(where m.signed_amount is null or m.group_kind='unclassified')
 from public.finance_statement(p_start,p_end) m group by m.source,m.group_kind
$$;
create function public.finance_account_totals(p_start timestamptz,p_end timestamptz)
returns table(account_id uuid,credits bigint,debits bigint,movement_count bigint)
language sql stable security invoker set search_path=public,pg_temp as $$
 select m.account_id,coalesce(sum(round(m.signed_amount*100)) filter(where m.signed_amount>0),0)::bigint,
 coalesce(-sum(round(m.signed_amount*100)) filter(where m.signed_amount<0),0)::bigint,count(*)
 from public.finance_statement(p_start,p_end) m group by m.account_id
$$;
create function public.finance_expense_months()
returns table(month text,amount_cents bigint)
language sql stable security invoker set search_path=public,pg_temp as $$
 select to_char(e.due_date,'YYYY-MM'),sum(e.amount_cents)::bigint from public.finance_expense_entries e group by 1 order by 1
$$;
create function public.finance_expense_groups(p_start date,p_end date)
returns table(name text,amount_cents bigint)
language sql stable security invoker set search_path=public,pg_temp as $$
 select c.name,sum(e.amount_cents)::bigint from public.finance_expense_entries e
 join public.finance_expenses f on f.id=e.expense_id join public.finance_expense_categories c on c.id=f.category_id
 where e.due_date>=p_start and e.due_date<p_end group by c.name order by c.name
$$;
-- One compact status response, independent of statement/expense data.
create function public.finance_refresh_status(p_id uuid default null)
returns jsonb language sql stable security invoker set search_path=public,pg_temp as $$
 with a as (
  select id,status,raw_payload,received_at,processed_at from public.marketplace_activities
  where event_type='financial_refresh' and (p_id is null or id=p_id)
  order by (status in ('queued','retry','processing')) desc,received_at desc,id desc limit 1
 ), plan as (
  select h.details->'work' as work from public.marketplace_activity_history h join a on a.id=h.activity_id
  where h.stage='financial_refresh_plan' order by h.created_at limit 1
 ), chunks as (
  select distinct on (h.details->>'account',h.details->>'source',h.details->'period'->>'start',h.details->'period'->>'end')
    h.details from public.marketplace_activity_history h join a on a.id=h.activity_id
  where h.stage='financial_refresh_chunk'
  order by h.details->>'account',h.details->>'source',h.details->'period'->>'start',h.details->'period'->>'end',h.created_at desc
 ), result as (
  select h.details->>'status' as status from public.marketplace_activity_history h join a on a.id=h.activity_id
  where h.stage in ('completed','financial_refresh_failure') order by h.created_at desc limit 1
 )
 select jsonb_build_object('id',a.id,'status',a.status,'result',(select status from result),
  'accounts',a.raw_payload->'accounts','processedAt',a.processed_at,
  'work',coalesce((select jsonb_agg(jsonb_build_object('account',w->>'account','source',w->>'source','status',c.details->>'sourceStatus','failureKind',c.details->>'failureKind','warning',c.details->>'warning'))
    from plan cross join lateral jsonb_array_elements(plan.work) w
    left join chunks c on c.details->>'account'=w->>'account' and c.details->>'source'=w->>'source' and c.details->'period'=w->'period'),'[]'::jsonb))
 from a
$$;
revoke all on function public.finance_month_groups(timestamptz,timestamptz),public.finance_account_totals(timestamptz,timestamptz),public.finance_expense_months(),public.finance_expense_groups(date,date),public.finance_refresh_status(uuid) from public,anon,authenticated;
grant execute on function public.finance_month_groups(timestamptz,timestamptz),public.finance_account_totals(timestamptz,timestamptz),public.finance_expense_months(),public.finance_expense_groups(date,date),public.finance_refresh_status(uuid) to service_role;
