-- Restrict indexes to finance job lookups and the history stages read by status.
-- Existing queue and retention policies stay intact.
create index if not exists idx_marketplace_financial_refresh_status
 on public.marketplace_activities ((status in ('queued','retry','processing')) desc,received_at desc,id desc)
 where event_type='financial_refresh';

create index if not exists idx_marketplace_financial_refresh_history
 on public.marketplace_activity_history (activity_id,stage,created_at desc)
 where stage in ('financial_refresh_plan','financial_refresh_chunk','completed','financial_refresh_failure');
