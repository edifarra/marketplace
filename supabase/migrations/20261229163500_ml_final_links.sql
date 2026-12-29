-- Persist the decision independently of moderation history retention.
alter table public.product_marketplaces add column ml_finalized_at timestamptz;
-- Keep the claim-operation state and the existing retention criteria unchanged.
alter table public.outgoing_marketplace_activities add column ml_dispatch_started_at timestamptz;

-- Bootstrap before installing the new guards. 048 already prevents operational
-- reattachment, but does not persist the decision beyond moderation retention.
-- Fail closed on scope drift. Historical protection must not clean live links.
do $$
begin
  lock table public.marketplace_listing_moderations, public.listings,
    public.product_marketplace_variations in share row exclusive mode;
  if exists (
    select from public.marketplace_listing_moderations m
    left join public.product_marketplaces p on p.marketplace_account_id=m.marketplace_account_id
      and p.marketplace_product_id=m.listing_id
    where m.marketplace='mercado_livre' and m.classification='final'
      and (m.marketplace_account_id is null or btrim(m.listing_id)=''
        or p.marketplace <> m.marketplace or p.product_id is not null or p.existe_no_marketplace
        or exists (select from public.listings l where l.marketplace=m.marketplace
          and l.marketplace_account_id=m.marketplace_account_id and l.external_listing_id=m.listing_id)
        or exists (select from public.product_marketplace_variations v where v.marketplace=m.marketplace
          and v.marketplace_account_id=m.marketplace_account_id and v.parent_listing_id=m.listing_id))
  ) then
    raise exception 'Historical ML moderation has an ambiguous or operational link. Review before migrating.';
  end if;

  insert into public.product_marketplaces as p
    (marketplace,marketplace_account_id,marketplace_product_id,sku,status_anuncio,existe_no_marketplace,ml_finalized_at)
  select m.marketplace,m.marketplace_account_id,m.listing_id,coalesce(m.sku,''),m.status,false,m.event_at
    from public.marketplace_listing_moderations m
    where m.marketplace='mercado_livre' and m.classification='final'
  on conflict (marketplace_account_id,marketplace_product_id) do update
    set ml_finalized_at=excluded.ml_finalized_at
    where p.marketplace=excluded.marketplace and p.ml_finalized_at is null;

  if exists (
    select from public.marketplace_listing_moderations m
    where m.marketplace='mercado_livre' and m.classification='final' and not exists (
      select from public.product_marketplaces p where p.marketplace=m.marketplace
        and p.marketplace_account_id=m.marketplace_account_id and p.marketplace_product_id=m.listing_id
        and p.ml_finalized_at is not null and not p.existe_no_marketplace and p.product_id is null)
  ) then raise exception 'Incomplete ML final marker initialization'; end if;
end $$;

-- The previous stock worker deletes unseen rows by primary key.
create function public.keep_ml_final_marker() returns trigger
language plpgsql set search_path = pg_catalog, public as $$
begin
  if old.ml_finalized_at is not null and exists (
    select from public.config_marketplace_accounts where id=old.marketplace_account_id
  ) then return null; end if;
  return old;
end $$;
create trigger keep_ml_final_marker before delete on public.product_marketplaces
for each row when (old.ml_finalized_at is not null) execute function public.keep_ml_final_marker();

create function public.guard_ml_final_link() returns trigger
language plpgsql set search_path = pg_catalog, public as $$
declare
  listing text;
  account uuid := new.marketplace_account_id;
begin
  if account is null then return new; end if;
  if tg_table_name = 'outgoing_marketplace_activities' then
    if new.destination <> 'mercado_livre' or new.activity_type not in ('stock_update','listing_update')
       or (new.status not in ('queued','retry') and not
         (new.status='processing' and new.ml_dispatch_started_at is not null
          and tg_op='UPDATE' and old.status='processing'
          and old.processing_started_at is not distinct from new.processing_started_at
          and old.ml_dispatch_started_at is distinct from new.ml_dispatch_started_at)) then return new; end if;
    listing := new.listing_id;
  else
    if tg_table_name='product_marketplaces' and tg_op='UPDATE' then
      if old.ml_finalized_at is not null then return null; end if;
    end if;
    if new.marketplace <> 'mercado_livre' then return new; end if;
    case tg_table_name
      when 'product_marketplaces' then
        listing := new.marketplace_product_id;
      when 'listings' then listing := new.external_listing_id;
      when 'product_marketplace_variations' then listing := new.parent_listing_id;
      when 'marketplace_listing_moderations' then listing := new.listing_id;
    end case;
  end if;
  if listing is null then return new; end if;
  perform pg_advisory_xact_lock(hashtextextended('ml:' || account || ':' || listing, 0));
  if exists (select from public.product_marketplaces p where p.marketplace='mercado_livre'
      and p.marketplace_account_id=account and p.marketplace_product_id=listing and p.ml_finalized_at is not null)
     or exists (select from public.marketplace_listing_moderations m where m.marketplace='mercado_livre'
      and m.marketplace_account_id=account and m.listing_id=listing and m.classification='final') then
    if tg_table_name='product_marketplaces' then
      if new.ml_finalized_at is not null then return new; end if;
    elsif tg_table_name='outgoing_marketplace_activities' then
      -- A previously accepted or uncertain request is never reported as skipped.
      if new.status='processing' then new.ml_dispatch_started_at := old.ml_dispatch_started_at; end if;
      if new.ml_dispatch_started_at is not null or new.remote_execution_state <> 'not_started' or new.confirmed_data ? 'itemUpdateAccepted' then
        new.status := 'error';
        new.processing_error := 'Anúncio finalizado após início da operação. Conferir resposta externa antes de qualquer reenvio.';
        new.processing_started_at := null;
        new.processed_at := now();
        return new;
      end if;
      new.status := 'completed';
      new.processed_at := now();
      new.processing_started_at := null;
      new.confirmed_data := coalesce(new.confirmed_data,'{}') || '{"skipped":true,"reason":"listing_finalized"}'::jsonb;
      return new;
    end if;
    return null;
  end if;
  return new;
end $$;

create trigger guard_ml_final before insert or update on public.product_marketplaces
for each row execute function public.guard_ml_final_link();
create trigger guard_ml_final before insert or update on public.listings
for each row execute function public.guard_ml_final_link();
create trigger guard_ml_final before insert or update on public.product_marketplace_variations
for each row execute function public.guard_ml_final_link();
create trigger guard_ml_final before insert or update on public.marketplace_listing_moderations
for each row execute function public.guard_ml_final_link();
create trigger guard_ml_final before insert or update of status,listing_id,marketplace_account_id,ml_dispatch_started_at on public.outgoing_marketplace_activities
for each row execute function public.guard_ml_final_link();

create function public.unlink_ml_final() returns trigger
language plpgsql set search_path = pg_catalog, public as $$
declare
  affected uuid[];
  account uuid := new.marketplace_account_id;
  listing text := new.listing_id;
begin
  select array_agg(product_id) into affected from (
    select product_id from public.product_marketplaces where marketplace='mercado_livre'
      and marketplace_account_id=account and marketplace_product_id=listing
    union select product_id from public.listings where marketplace='mercado_livre'
      and marketplace_account_id=account and external_listing_id=listing
    union select product_id from public.product_marketplace_variations where marketplace='mercado_livre'
      and marketplace_account_id=account and parent_listing_id=listing
  ) links where product_id is not null;

  insert into public.product_marketplaces as pm
    (marketplace,marketplace_account_id,marketplace_product_id,sku,status_anuncio,raw_data,existe_no_marketplace,ml_finalized_at)
    values ('mercado_livre',account,listing,coalesce(new.sku,''),new.status,new.raw_data,false,now())
    on conflict (marketplace_account_id,marketplace_product_id) do update
    set product_id=null, existe_no_marketplace=false, status_anuncio=new.status,
        raw_data=pm.raw_data || new.raw_data, ml_finalized_at=now(), updated_at=now()
    where pm.marketplace='mercado_livre';

  delete from public.listings where marketplace='mercado_livre'
    and marketplace_account_id=account and external_listing_id=listing;
  delete from public.product_marketplace_variations where marketplace='mercado_livre'
    and marketplace_account_id=account and parent_listing_id=listing;
  update public.outgoing_marketplace_activities
    set status='completed', processed_at=now(), updated_at=now(), processing_started_at=null,
        confirmed_data=coalesce(confirmed_data,'{}') || '{"skipped":true,"reason":"listing_finalized"}'::jsonb
    where destination='mercado_livre' and marketplace_account_id=account and listing_id=listing
      and activity_type in ('stock_update','listing_update') and status in ('queued','retry')
      and ml_dispatch_started_at is null and remote_execution_state='not_started' and not coalesce(confirmed_data ? 'itemUpdateAccepted',false);

  perform 1 from public.products where id=any(affected) order by id for update;
  update public.products p set mercado_livre_parent_listing_id=null, mercado_livre_variation_id=null
    where p.id=any(affected) and p.mercado_livre_parent_listing_id=listing
      and not exists (select from public.product_marketplace_variations v where v.product_id=p.id
        and v.marketplace='mercado_livre' and v.parent_listing_id=listing)
      and not exists (select from public.product_marketplaces m where m.product_id=p.id
        and m.marketplace='mercado_livre' and m.marketplace_product_id=listing and m.existe_no_marketplace);
  -- Transactional equivalent of reconcileProductIntegrationStatus, including remaining variations.
  update public.products p set status='draft',sent_target=null,sent_at=null,updated_at=now()
    where p.id=any(affected) and nullif(p.tiny_product_id::text,'') is null
      and not exists (select from public.product_marketplaces m where m.product_id=p.id and m.existe_no_marketplace)
      and not exists (select from public.listings l where l.product_id=p.id and l.external_listing_id is not null)
      and not exists (select from public.product_marketplace_variations v where v.product_id=p.id);
  return new;
end $$;
create trigger unlink_ml_final after insert or update on public.marketplace_listing_moderations
for each row when (new.marketplace='mercado_livre' and new.classification='final' and new.marketplace_account_id is not null)
execute function public.unlink_ml_final();
revoke execute on function public.keep_ml_final_marker(), public.guard_ml_final_link(), public.unlink_ml_final() from public, anon, authenticated;
