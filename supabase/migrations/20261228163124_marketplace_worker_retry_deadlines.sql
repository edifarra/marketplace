-- A future deadline must emit a wake-up signal when recorded or changed.
-- The listener receives no row identifiers, dates or business payloads.
create or replace function public.notify_marketplace_worker_queue()
returns trigger language plpgsql security invoker set search_path=pg_catalog as $$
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
$$;
revoke all on function public.notify_marketplace_worker_queue() from public;

-- Only when a notified lane has drained, including startup/reconnection.
-- Relative delay based on the database clock, not the VPS clock.
-- Include due rows to handle a concurrent change between claim and lookup.
create function public.marketplace_queue_next_delay_ms(p_queue text)
returns bigint language plpgsql stable security invoker set search_path=public,pg_temp as $$
declare
  due_at timestamptz;
begin
  if p_queue='incoming' then
    select min(next_attempt_at) into due_at from public.marketplace_activities
    where status in ('queued','retry');
  elsif p_queue='outgoing' then
    select min(next_attempt_at) into due_at from public.outgoing_marketplace_activities
    where status in ('queued','retry');
  else
    raise exception 'invalid queue';
  end if;
  if due_at is null then return null; end if;
  return greatest(0,ceil(extract(epoch from (due_at-now()))*1000)::bigint);
end;
$$;
revoke all on function public.marketplace_queue_next_delay_ms(text) from public,anon,authenticated;
grant execute on function public.marketplace_queue_next_delay_ms(text) to service_role;
create or replace function public.finance_refresh_status(p_id uuid default null)
returns jsonb language sql stable security invoker set search_path=public,pg_temp as $$
 with a as (
  select id,status,raw_payload,received_at,processed_at,next_attempt_at from public.marketplace_activities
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
  'accounts',a.raw_payload->'accounts','processedAt',a.processed_at,'nextAttemptAt',case when a.status='retry' then a.next_attempt_at end,'checkedAt',now(),
  'work',coalesce((select jsonb_agg(jsonb_build_object('account',w->>'account','source',w->>'source','status',c.details->>'sourceStatus','failureKind',c.details->>'failureKind','warning',c.details->>'warning'))
    from plan cross join lateral jsonb_array_elements(plan.work) w
    left join chunks c on c.details->>'account'=w->>'account' and c.details->>'source'=w->>'source' and c.details->'period'=w->'period'),'[]'::jsonb))
 from a
$$;

revoke all on function public.finance_refresh_status(uuid) from public,anon,authenticated;
grant execute on function public.finance_refresh_status(uuid) to service_role;
