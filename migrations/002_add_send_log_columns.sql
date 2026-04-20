-- Migration 002: Add missing columns needed for application logic
-- Safe to run multiple times (uses IF NOT EXISTS / DO blocks)

BEGIN;

-- campaigns: store baked content key separately from source content key
ALTER TABLE campaigns
  ADD COLUMN IF NOT EXISTS baked_content_s3_key TEXT;

-- campaigns: variant for the campaign (from audience_rule)
ALTER TABLE campaigns
  ADD COLUMN IF NOT EXISTS default_variant TEXT NOT NULL DEFAULT 'main';

-- send_log: idempotency on SES message ID lookups
CREATE UNIQUE INDEX IF NOT EXISTS sl_ses_message_id_unique
  ON send_log (ses_message_id)
  WHERE ses_message_id IS NOT NULL;

COMMIT;
