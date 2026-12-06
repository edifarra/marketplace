-- GMUD 4: candidate migration, apply only through the normal versioned deployment.
-- Preserve the October evidence baseline, append-only grants, RLS and movement identity.
alter table public.financial_import_runs
  drop constraint financial_import_runs_check,
  add constraint financial_import_runs_period_check check (period_start >= '2026-10-01T03:00:00Z'::timestamptz and period_end > period_start and period_end <= started_at);
alter table public.financial_statement_entries
  drop constraint financial_statement_entries_occurred_at_check,
  add constraint financial_statement_entries_event_time_check check (occurred_at >= '2026-10-01T03:00:00Z'::timestamptz and occurred_at <= collected_at),
  drop constraint financial_statement_entries_account_name_check,
  add constraint financial_statement_entries_account_name_nonempty check (length(btrim(account_name)) > 0);
-- Account identity is enforced by the existing FK to config_marketplace_accounts.
-- Do not relax or recreate any existing policies, grants or unique keys.
