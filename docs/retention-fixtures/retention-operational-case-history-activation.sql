-- GMUD_ACTIVATION_AFTER_HOMOLOGATION
-- Anexar à mesma migration candidata somente depois de homologar no banco de teste.
-- Não executar diretamente em produção.
SET LOCAL lock_timeout='1s';
SET LOCAL search_path=pg_catalog;
DO $$
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtextextended('marketplace-retention-archive',0)) THEN
    RAISE EXCEPTION 'Archive busy; retry later';
  END IF;
  IF NOT pg_try_advisory_xact_lock(hashtextextended('marketplace-operational-retention-7d',0)) THEN
    RAISE EXCEPTION 'Operational archive busy; retry later';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM private.retention_archive_config WHERE singleton AND archive_required)
    OR NOT EXISTS(SELECT 1 FROM private.retention_archive_rules WHERE rule_key='retention_messages_7_30d'
      AND enabled AND pending_batch IS NULL AND handler='private.run_message_retention_7_30d(integer)'::regprocedure)
    OR NOT EXISTS(SELECT 1 FROM private.retention_archive_rules WHERE rule_key='operational_7d' AND enabled AND pending_batch IS NULL AND handler='private.run_operational_retention_7d(integer)'::regprocedure)
    OR (SELECT count(*) FROM private.retention_archive_sources s JOIN pg_trigger t ON t.tgrelid=s.source_relation
      WHERE s.source_schema='public' AND s.source_table IN ('marketplace_case_observations','marketplace_case_actions','marketplace_case_deadlines')
      AND t.tgname='marketplace_retention_capture' AND t.tgenabled IN ('O','A')
      AND t.tgfoid='private.capture_retention_archive_row()'::regprocedure)<>3
  THEN RAISE EXCEPTION 'Archive preparation not verified'; END IF;
  UPDATE private.retention_archive_config SET case_history_enabled=true, stale_incoming_locks_enabled=true WHERE singleton;
END $$;
