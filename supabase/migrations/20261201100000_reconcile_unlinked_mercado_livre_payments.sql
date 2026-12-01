-- A per-account/order idempotency guard prevents duplicate official API
-- captures while multiple Orders_v2 deliveries are processed concurrently.
create table public.marketplace_payment_reconciliation_runs (
  account_id uuid not null references public.config_marketplace_accounts(id) on delete restrict,
  order_id text not null check (length(btrim(order_id)) > 0),
  owner_activity_id text not null check (length(btrim(owner_activity_id)) > 0),
  status text not null check (status in ('processing', 'completed', 'failed')),
  last_error text,
  started_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (account_id, order_id)
);

alter table public.marketplace_payment_reconciliation_runs enable row level security;
alter table public.marketplace_payment_reconciliation_runs force row level security;
revoke all on public.marketplace_payment_reconciliation_runs from public, anon, authenticated, service_role;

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
begin
  update public.marketplace_payment_reconciliation_runs
     set status = case when p_succeeded then 'completed' else 'failed' end,
         last_error = case when p_succeeded then null else left(coalesce(p_error, 'Falha financeira sem detalhe.'), 2000) end,
         updated_at = now()
   where account_id = p_account_id
     and order_id = p_order_id
     and owner_activity_id = p_owner_activity_id
     and status = 'processing';
  get diagnostics updated_count = row_count;
  if updated_count <> 1 then raise exception 'A reconciliacao financeira nao pertence a esta atividade'; end if;
  return jsonb_build_object('finished', true, 'status', case when p_succeeded then 'completed' else 'failed' end);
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
