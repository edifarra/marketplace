-- Apply message changes and the terminal state under the same conversation lock.
create function public.apply_pending_message_reconciliation(
  p_id uuid, p_account_id uuid, p_updated_at timestamptz, p_status text,
  p_external_status text, p_cutoff timestamptz, p_messages jsonb
)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_conversation public.marketplace_conversations%rowtype;
  v_latest public.marketplace_conversation_messages%rowtype;
  v_outgoing_at timestamptz;
  v_shopee_latest text;
begin
  if p_status is null or p_status not in ('answered', 'closed', 'review', 'blocked')
     or p_cutoff is null or jsonb_typeof(p_messages) is distinct from 'array' then
    raise exception 'Invalid message reconciliation';
  end if;

  select * into v_conversation
  from public.marketplace_conversations
  where id = p_id and marketplace_account_id = p_account_id and updated_at = p_updated_at
    and status = 'pending' and requires_response
    and (
      (marketplace = 'shopee' and conversation_type = 'chat' and shopee_deleted_at is null)
      or (marketplace = 'mercado_livre' and conversation_type = 'question' and external_status = 'UNANSWERED')
      or (marketplace = 'mercado_livre' and conversation_type = 'post_sale' and coalesce(external_status, 'active') = 'active')
    )
  for update;
  if not found then
    return false;
  end if;

  insert into public.marketplace_conversation_messages as existing (
    conversation_id, external_message_id, direction, message_type, text, sender_id,
    sender_name, sent_at, status, raw_data, marketplace_account_id, external_message_key
  )
  select p_id, m.external_message_id, m.direction, m.message_type, m.text, m.sender_id,
    m.sender_name, m.sent_at, m.status, m.raw_data,
    case when v_conversation.marketplace = 'mercado_livre' and v_conversation.conversation_type = 'post_sale' then p_account_id end,
    case when v_conversation.marketplace = 'mercado_livre' and v_conversation.conversation_type = 'post_sale' then 'ml-message:' || m.external_message_id end
  from jsonb_populate_recordset(null::public.marketplace_conversation_messages, p_messages) m
  where m.sent_at >= p_cutoff and m.sent_at <= clock_timestamp()
  on conflict (conversation_id, external_message_id) do update
    set message_type = excluded.message_type, text = excluded.text, raw_data = excluded.raw_data
    where existing.sent_at >= p_cutoff
      and (existing.message_type, existing.text, existing.raw_data)
          is distinct from (excluded.message_type, excluded.text, excluded.raw_data);

  select * into v_latest
  from jsonb_populate_recordset(null::public.marketplace_conversation_messages, p_messages) m
  where m.sent_at >= p_cutoff and m.sent_at <= clock_timestamp() and m.direction <> 'system'
  order by m.sent_at desc
  limit 1;

  select max(m.sent_at),
    max(case when m.external_message_id ~ '^[1-9][0-9]{0,19}$' then m.external_message_id::numeric end)::text
  into v_outgoing_at, v_shopee_latest
  from jsonb_populate_recordset(null::public.marketplace_conversation_messages, p_messages) m
  where m.sent_at >= p_cutoff and m.sent_at <= clock_timestamp() and m.direction = 'outgoing';

  update public.marketplace_conversations
  set status = p_status, external_status = p_external_status, requires_response = false, unread = false,
      last_outgoing_at = greatest(last_outgoing_at, v_outgoing_at),
      last_message_preview = case when v_latest.sent_at >= last_message_at then left(v_latest.text, 240) else last_message_preview end,
      last_message_at = greatest(last_message_at, v_latest.sent_at),
      shopee_last_message_id = case when marketplace = 'shopee' then coalesce(v_shopee_latest, shopee_last_message_id) else shopee_last_message_id end,
      updated_at = clock_timestamp()
  where id = p_id;
  return true;
end;
$$;

revoke all on function public.apply_pending_message_reconciliation(uuid, uuid, timestamptz, text, text, timestamptz, jsonb)
  from public, anon, authenticated;
grant execute on function public.apply_pending_message_reconciliation(uuid, uuid, timestamptz, text, text, timestamptz, jsonb)
  to service_role;

-- Aggregate explicitly so the PostgREST row limit cannot truncate the single round selection.
create function public.select_pending_message_reconciliation()
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select coalesce(jsonb_agg(to_jsonb(eligible) order by eligible.id), '[]'::jsonb)
  from (
    select c.id, c.marketplace, c.marketplace_account_id, c.conversation_type, c.external_conversation_id,
      c.external_status, c.conversation_path, c.pack_id, c.seller_id, c.updated_at, c.last_incoming_at,
      jsonb_build_object(
        'id', a.id, 'name', a.name, 'marketplace', a.marketplace, 'status', a.status,
        'account_id', a.account_id, 'seller_id', a.seller_id, 'shop_id', a.shop_id,
        'access_token', a.access_token, 'token_expires_at', a.token_expires_at,
        'client_id', a.client_id, 'client_secret', a.client_secret,
        'redirect_uri', a.redirect_uri, 'api_base_url', a.api_base_url
      ) as account
    from public.marketplace_conversations c
    join public.config_marketplace_accounts a on a.id = c.marketplace_account_id and a.marketplace::text = c.marketplace
    where c.status = 'pending' and c.requires_response
      and a.status is distinct from 'inactive' and a.status is distinct from 'disconnected'
      and (
        (c.marketplace = 'shopee' and c.conversation_type = 'chat' and c.shopee_deleted_at is null)
        or (c.marketplace = 'mercado_livre' and c.conversation_type = 'question' and c.external_status = 'UNANSWERED')
        or (c.marketplace = 'mercado_livre' and c.conversation_type = 'post_sale' and coalesce(c.external_status, 'active') = 'active')
      )
  ) eligible;
$$;

revoke all on function public.select_pending_message_reconciliation() from public, anon, authenticated;
grant execute on function public.select_pending_message_reconciliation() to service_role;
