-- Migration 003: generalise provider identifiers on send_log.
--
-- The delivery-attempt table is renamed in documentation to `delivery_attempts`
-- but the physical table name is retained for migration simplicity.
--
-- Changes:
--   * Add `provider` column (e.g. 'ses'), recorded on every attempt row.
--   * Rename `ses_message_id` → `provider_message_id`.
--
-- Safe to run on an existing install; idempotent via IF (NOT) EXISTS guards.

BEGIN;

-- 1. Add the provider column. Default 'ses' covers historical rows written
--    before this migration; all new code sets it explicitly.
ALTER TABLE send_log
  ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT 'ses';

-- 2. Rename ses_message_id → provider_message_id if not already renamed.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'send_log' AND column_name = 'ses_message_id'
  ) AND NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'send_log' AND column_name = 'provider_message_id'
  ) THEN
    ALTER TABLE send_log RENAME COLUMN ses_message_id TO provider_message_id;
  END IF;
END $$;

-- 3. Drop the old single-column indexes if present, replace with provider-aware ones.
DROP INDEX IF EXISTS sl_ses_msg_id_idx;
DROP INDEX IF EXISTS sl_ses_message_id_unique;

CREATE UNIQUE INDEX IF NOT EXISTS sl_provider_message_id_unique
  ON send_log (provider, provider_message_id)
  WHERE provider_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS sl_provider_message_id_idx
  ON send_log (provider_message_id)
  WHERE provider_message_id IS NOT NULL;

COMMIT;
