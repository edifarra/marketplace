-- Expenses are independent of provider evidence and sales. All writes are atomic.
create table public.finance_expense_categories (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(btrim(name)) between 1 and 120),
  description text not null default '' check (length(description)<=1000),
  created_at timestamptz not null default now()
);
create unique index finance_expense_categories_name on public.finance_expense_categories(lower(btrim(name)));
create table public.finance_expenses (
  id uuid primary key default gen_random_uuid(),
  category_id uuid not null references public.finance_expense_categories(id),
  description text not null default '' check(length(description)<=1000),
  amount_cents bigint not null check(amount_cents between 1 and 99999999999),
  installments integer not null check(installments between 1 and 12),
  divide_total boolean not null default true,
  first_due date not null,
  updated_at timestamptz not null default now()
);
create table public.finance_expense_entries (
  expense_id uuid not null references public.finance_expenses(id) on delete cascade,
  installment integer not null check(installment between 1 and 12),
  due_date date not null,
  amount_cents bigint not null check(amount_cents>0),
  primary key(expense_id,installment)
);
create index finance_expense_entries_due on public.finance_expense_entries(due_date);
alter table public.finance_expense_categories enable row level security;
alter table public.finance_expense_categories force row level security;
alter table public.finance_expenses enable row level security;
alter table public.finance_expenses force row level security;
alter table public.finance_expense_entries enable row level security;
alter table public.finance_expense_entries force row level security;
revoke all on public.finance_expense_categories, public.finance_expenses, public.finance_expense_entries from public,anon,authenticated,service_role;
grant select,insert on public.finance_expense_categories to service_role;
grant select,insert,update,delete on public.finance_expenses,public.finance_expense_entries to service_role;

create function public.save_finance_expense(p_id uuid,p_category uuid,p_description text,p_amount bigint,p_installments integer,p_divide boolean,p_first_due date,p_version timestamptz)
returns uuid language plpgsql security invoker set search_path=public,pg_temp as $$
declare expense_id uuid; prior timestamptz;
begin
  if p_category is null or p_amount is null or p_amount not between 1 and 99999999999 or p_installments is null or p_installments not between 1 and 12 or p_divide is null or p_first_due is null or (p_divide and p_amount<p_installments) then
    raise exception 'Despesa inválida';
  end if;
  if p_id is null then
    insert into public.finance_expenses(category_id,description,amount_cents,installments,divide_total,first_due)
      values(p_category,coalesce(btrim(p_description),''),p_amount,p_installments,p_divide,p_first_due) returning id into expense_id;
  else
    select updated_at into strict prior from public.finance_expenses where id=p_id for update;
    if prior is distinct from p_version then raise exception 'Despesa modificada; recarregue a tela'; end if;
    update public.finance_expenses set category_id=p_category,description=coalesce(btrim(p_description),''),amount_cents=p_amount,installments=p_installments,divide_total=p_divide,first_due=p_first_due,updated_at=clock_timestamp() where id=p_id;
    expense_id:=p_id;
    delete from public.finance_expense_entries where finance_expense_entries.expense_id=p_id;
  end if;
  insert into public.finance_expense_entries(expense_id,installment,due_date,amount_cents)
    select expense_id,i,(p_first_due+make_interval(months=>i-1))::date,
      case when p_divide then p_amount/p_installments+case when i<=p_amount%p_installments then 1 else 0 end else p_amount end
    from generate_series(1,p_installments) i;
  return expense_id;
end $$;
create function public.delete_finance_expense(p_id uuid,p_installment integer,p_version timestamptz)
returns void language plpgsql security invoker set search_path=public,pg_temp as $$
declare prior timestamptz;
begin
  select updated_at into strict prior from public.finance_expenses where id=p_id for update;
  if prior is distinct from p_version then raise exception 'Despesa modificada; recarregue a tela'; end if;
  if p_installment is null then delete from public.finance_expenses where id=p_id;
  else
    delete from public.finance_expense_entries where expense_id=p_id and installment=p_installment;
    if not found then raise exception 'Parcela inexistente'; end if;
    if not exists(select 1 from public.finance_expense_entries where expense_id=p_id) then delete from public.finance_expenses where id=p_id;
    else update public.finance_expenses set updated_at=clock_timestamp() where id=p_id; end if;
  end if;
end $$;
revoke all on function public.save_finance_expense(uuid,uuid,text,bigint,integer,boolean,date,timestamptz),public.delete_finance_expense(uuid,integer,timestamptz) from public,anon,authenticated;
grant execute on function public.save_finance_expense(uuid,uuid,text,bigint,integer,boolean,date,timestamptz),public.delete_finance_expense(uuid,integer,timestamptz) to service_role;

-- Read current statement observations; no reprocessing or mutation of sales/evidence.
-- A newer official report replaces the older report within its coverage, including absent rows.
create function public.finance_statement(p_start timestamptz,p_end timestamptz)
returns table(id uuid,account_id uuid,account_name text,source text,occurred_at timestamptz,signed_amount numeric,movement_type text,reference text,sale_code text,group_kind text,collected_at timestamptz)
language sql stable security invoker set search_path=public,pg_temp as $$
with reports as materialized (
  select a->>'account' as name, r.period_start as starts,r.period_end as ends,
    s->'selectedEntryIds' as ids,s->'reconciliation'->'income'->'pairs' as yield_pairs,
    (s->'selectedReport'->>'date_created')::timestamptz as generated,r.finished_at,r.id as run_id
  from financial_import_runs r cross join lateral jsonb_array_elements(r.summary->'accounts') a
  cross join lateral jsonb_array_elements(a->'sources') s
  where r.status in ('complete','partial') and r.period_start<p_end and r.period_end>p_start
    and s->>'source'='mp_settlement_report' and s->>'status'='complete'
    and jsonb_typeof(s->'selectedEntryIds')='array' and nullif(s->'selectedReport'->>'date_created','') is not null
), ml as (
  select e.*,chosen.yield_pairs from financial_statement_entries e
  cross join lateral (select r.* from reports r where replace(r.name,' ','-')=replace(e.account_name,' ','-')
    and e.occurred_at>=r.starts and e.occurred_at<r.ends order by r.generated desc,r.finished_at desc,r.run_id desc limit 1) chosen
  where e.source='mp_settlement_report' and e.semantic='account_transaction' and e.occurred_at>=p_start and e.occurred_at<p_end and chosen.ids ? e.id::text
), sp as (
  select distinct on (e.account_id,e.external_id) e.*,null::jsonb as yield_pairs from financial_statement_entries e
  where e.source='shopee_wallet' and e.semantic='wallet_movement' and e.occurred_at>=p_start and e.occurred_at<p_end
  order by e.account_id,e.external_id,e.collected_at desc,e.id desc
), movements as (select * from ml union all select * from sp), linked as (
 select m.*, coalesce(m.transaction_type,m.original_payload->>'TRANSACTION_TYPE',m.original_payload->>'transaction_type','—') as kind,
   case when m.source='mp_settlement_report' and nullif(m.original_payload->>'ORDER_ID','') is not null and v.order_code is distinct from m.original_payload->>'ORDER_ID' then null else v.order_code end as order_code
 from movements m
 left join lateral (
   select case when count(distinct candidates.id)=1 then min(candidates.order_id) end as order_code from (
   select v.id,v.order_id from venda v where v.raw_data->>'marketplace_account_id'=m.account_id::text
      and v.marketplace=case when m.source='mp_settlement_report' then 'mercado_livre' else 'shopee' end
      and v.order_id=case when m.source='mp_settlement_report' then nullif(m.original_payload->>'ORDER_ID','') else nullif(m.original_payload->>'order_sn','') end
   union
   select v.id,v.order_id from marketplace_payment_finance f join venda v on v.id=f.sale_id
     where m.source='mp_settlement_report' and f.account_id=m.account_id and f.payment_id=m.original_payload->>'SOURCE_ID'
       and v.marketplace='mercado_livre' and v.raw_data->>'marketplace_account_id'=m.account_id::text
       and v.order_id=f.order_id_official
   ) candidates
 ) v on true
)
select m.id,m.account_id,m.account_name,m.source,m.occurred_at,m.signed_amount,m.kind,m.external_id,
 case when m.source='mp_settlement_report' and nullif(m.original_payload->>'ORDER_ID','') is not null and m.order_code is distinct from m.original_payload->>'ORDER_ID' then null else m.order_code end,
 case
  when m.source='mp_settlement_report' and m.kind='SETTLEMENT' and exists(select 1 from jsonb_array_elements(coalesce(m.yield_pairs,'[]'::jsonb)) p where p->>'sourceId'=m.original_payload->>'SOURCE_ID' and p->>'date'=to_char(m.occurred_at at time zone 'America/Sao_Paulo','YYYY-MM-DD')) then 'yield'
  when m.source='mp_settlement_report' and m.kind='CASHBACK' then 'excluded'
  when m.source='mp_settlement_report' and m.kind='PAYOUTS' and upper(m.original_payload::text) like '%TMLOGISTICA%' then 'flex'
  when m.source='mp_settlement_report' and m.kind='PAYOUTS' then 'excluded'
  when m.order_code is not null and m.kind in ('REFUND','DISPUTE','DISPUTE_SHIPPING','SETTLEMENT_SHIPPING') then 'reversal'
  when m.order_code is not null and m.source='mp_settlement_report' and m.kind='SETTLEMENT' then 'sale'
  when m.order_code is not null and m.source='shopee_wallet' and m.kind ~* 'REFUND|RETURN|ADJUSTMENT' then 'reversal'
  when m.order_code is not null and m.source='shopee_wallet' and m.kind ~* 'ESCROW|ORDER|INCOME' then 'sale'
  else 'unclassified' end,m.collected_at
from linked m where p_end>p_start and p_end-p_start<=interval '32 days' order by m.occurred_at desc,m.id;
$$;
revoke all on function public.finance_statement(timestamptz,timestamptz) from public,anon,authenticated;
grant execute on function public.finance_statement(timestamptz,timestamptz) to service_role;

-- Observed, pending ML payment previews are not a bank balance or actual release.
create function public.finance_pending_ml(p_start timestamptz,p_end timestamptz)
returns table(account_id uuid,amount numeric,observed_at timestamptz)
language sql stable security invoker set search_path=public,pg_temp as $$
select f.account_id,sum(f.net_received_amount),min(f.observed_at)
from marketplace_payment_finance f
where f.currency='BRL' and f.status='approved' and f.current_snapshot->>'money_release_status'='pending'
  and f.effective_release_at is null and f.predicted_release_at>=p_start and f.predicted_release_at<p_end
  and f.net_received_amount>=0 and f.transaction_amount_refunded=0 and f.sale_id is not null
group by f.account_id;
$$;
revoke all on function public.finance_pending_ml(timestamptz,timestamptz) from public,anon,authenticated;
grant execute on function public.finance_pending_ml(timestamptz,timestamptz) to service_role;
