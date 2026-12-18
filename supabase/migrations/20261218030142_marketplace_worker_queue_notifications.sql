-- A fixed empty payload lets PostgreSQL coalesce signals per queue and transaction.
create function public.notify_marketplace_worker_queue()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog
as $$
begin
  if new.status in ('queued', 'retry') and new.next_attempt_at <= now() then
    if tg_op = 'UPDATE' then
      if old.status in ('queued', 'retry') and old.next_attempt_at <= now() then
        return null;
      end if;
    end if;
    perform pg_notify(tg_argv[0], '');
  end if;
  return null;
end;
$$;

revoke all on function public.notify_marketplace_worker_queue() from public;

create trigger notify_marketplace_worker_incoming
after insert or update of status, next_attempt_at on public.marketplace_activities
for each row execute function public.notify_marketplace_worker_queue('marketplace_worker_incoming');

create trigger notify_marketplace_worker_outgoing
after insert or update of status, next_attempt_at on public.outgoing_marketplace_activities
for each row execute function public.notify_marketplace_worker_queue('marketplace_worker_outgoing');
