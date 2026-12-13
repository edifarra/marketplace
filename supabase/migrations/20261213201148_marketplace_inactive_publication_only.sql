-- Commercial active only gates new listing publication; preserve invoker, ACLs, leases and operator authorization.
create or replace function public.claim_marketplace_case_checks(p_owner uuid,p_limit integer default 20) returns jsonb
language plpgsql security invoker set search_path=public,pg_temp as $$
declare c record; acquired uuid; results jsonb:='[]';
begin
  for c in select mc.id,mc.marketplace,mc.marketplace_account_id,mc.external_case_id,mc.order_id,mc.case_type,to_jsonb(a) account
    from marketplace_cases mc join config_marketplace_accounts a on a.id=mc.marketplace_account_id
    left join marketplace_case_sync_control s on s.case_id=mc.id
    where ((mc.marketplace='mercado_livre' and mc.case_type='claim' and mc.status in ('open','opened','reopened'))
      or (mc.marketplace='shopee' and mc.case_type='return' and mc.status in ('REQUESTED','PROCESSING','ACCEPTED','JUDGING','SELLER_DISPUTE')))
    and (s.next_due_at is null or s.next_due_at<=now()) and (s.lease_until is null or s.lease_until<now())
    and not exists(select 1 from marketplace_activities q where q.source_key='case_reconcile:'||mc.id::text and q.status in ('queued','retry','processing'))
    and not marketplace_case_has_pending_event(mc.id)
    order by coalesce(s.next_due_at,'-infinity'),mc.id limit greatest(1,least(p_limit,20)) for update of mc skip locked
  loop
    acquired:=null;
    insert into marketplace_case_sync_control(case_id,lease_owner,lease_until) values(c.id,p_owner,now()+interval '10 minutes')
      on conflict(case_id) do update set lease_owner=excluded.lease_owner,lease_until=excluded.lease_until
      where marketplace_case_sync_control.lease_until is null or marketplace_case_sync_control.lease_until<now()
      returning case_id into acquired;
    if acquired is not null then results:=results||jsonb_build_array(to_jsonb(c)); end if;
  end loop;
  return results;
end $$;

create or replace function public.enqueue_shopee_conversation_action(
  p_conversation_id uuid, p_action text, p_last_message_id text, p_operator_id uuid, p_operator_name text
) returns uuid language plpgsql security invoker set search_path = public as $$
declare c public.marketplace_conversations%rowtype; existing public.outgoing_marketplace_activities%rowtype; activity_id uuid;
begin
  if p_action is null or p_last_message_id is null or p_action not in ('conversation_read','conversation_delete') or p_last_message_id !~ '^[1-9][0-9]{0,19}$' then
    raise exception 'Ação ou ID de mensagem inválido.';
  end if;
  if not exists (select 1 from public.app_users where id = p_operator_id and active) then
    raise exception 'Operador não autorizado.';
  end if;
  select * into c from public.marketplace_conversations where id = p_conversation_id for update;
  if not found or c.marketplace <> 'shopee' or c.conversation_type <> 'chat' or c.shopee_deleted_at is not null then
    raise exception 'Conversa Shopee indisponível.';
  end if;
  if not exists (select 1 from public.config_marketplace_accounts where id = c.marketplace_account_id) then
    raise exception 'Conta Shopee nao encontrada.';
  end if;
  select * into existing from public.outgoing_marketplace_activities
  where source_id = c.id::text and destination = 'shopee' and activity_type in ('conversation_read','conversation_delete')
    and status in ('queued','processing','retry') limit 1;
  if found then
    if existing.activity_type = p_action then return existing.id; end if;
    raise exception 'Outra ação deste chat já está na fila.';
  end if;
  if c.shopee_last_message_id is distinct from p_last_message_id then
    raise exception 'O chat foi atualizado. Atualize a tela antes de solicitar a ação.';
  end if;
  insert into public.outgoing_marketplace_activities(destination,activity_type,sku,product_name,marketplace_account_id,
    requested_data,source_type,source_id)
  values ('shopee',p_action,coalesce(c.sku,c.external_conversation_id),coalesce(c.product_title,'Conversa Shopee'),c.marketplace_account_id,
    jsonb_build_object('conversationId',c.id,'externalConversationId',c.external_conversation_id,'lastMessageId',p_last_message_id,
      'operatorId',p_operator_id,'operatorName',p_operator_name,'requestedAt',now()),'marketplace_conversation',c.id::text)
  returning id into activity_id;
  insert into public.outgoing_marketplace_activity_history(activity_id,attempt,stage,status,details)
  values (activity_id,0,'queued','queued',jsonb_build_object('action',p_action,'operatorId',p_operator_id));
  return activity_id;
end;
$$;
