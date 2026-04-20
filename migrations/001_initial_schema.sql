-- Email Platform — Initial Schema
-- Run in order against the emailplatform database.
-- Idempotent: all objects use IF NOT EXISTS.

BEGIN;

-- ── campaigns ─────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS campaigns (
  id                     BIGSERIAL PRIMARY KEY,
  event_id               BIGINT NOT NULL,
  mailout_type           TEXT NOT NULL,
  state                  TEXT NOT NULL DEFAULT 'DRAFT',
  scheduled_at           TIMESTAMPTZ,
  -- Step Functions task token stored while waiting for human approval
  approval_token         TEXT,
  -- ARN of the active Step Functions execution for this campaign
  sfn_execution_arn      TEXT,
  -- S3 key provided by the CRM for the source template
  content_s3_key         TEXT,
  -- S3 key for the approved, immutable baked template (set at snapshot time)
  baked_content_s3_key   TEXT,
  -- Test recipients: JSON array of email strings
  test_recipients        JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- Audience rule: JSON object from CRM (contact_ids, exclude_ce_status, etc.)
  audience_rule          JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Email metadata
  from_address           TEXT,
  subject                TEXT,
  -- Actors
  created_by             TEXT NOT NULL,
  approved_by            TEXT,
  -- Timestamps
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_at            TIMESTAMPTZ,
  snapshot_completed_at  TIMESTAMPTZ,
  send_started_at        TIMESTAMPTZ,
  send_completed_at      TIMESTAMPTZ,
  -- Idempotency key from the Create Campaign API call
  idempotency_key        TEXT UNIQUE,

  CONSTRAINT campaigns_state_check CHECK (state IN (
    'DRAFT','CONTENT_READY','AUDIENCE_READY','SNAPSHOTTING','SNAPSHOT_COMPLETE',
    'TESTING','TEST_SENT','APPROVED','SCHEDULED','SENDING','PAUSED',
    'COMPLETE','CANCELLED','FAILED'
  ))
);

CREATE INDEX IF NOT EXISTS campaigns_state_idx ON campaigns (state);
CREATE INDEX IF NOT EXISTS campaigns_event_id_idx ON campaigns (event_id);
CREATE INDEX IF NOT EXISTS campaigns_scheduled_at_idx ON campaigns (scheduled_at)
  WHERE scheduled_at IS NOT NULL;

-- Auto-update updated_at
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgname = 'campaigns_updated_at'
  ) THEN
    CREATE TRIGGER campaigns_updated_at
      BEFORE UPDATE ON campaigns
      FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
  END IF;
END $$;


-- ── recipients_snapshot ───────────────────────────────────────────────────────
-- Materialised at snapshot time. Immutable after creation.
-- status: PENDING | CANCELLED (cancelled by campaign cancel before send)
CREATE TABLE IF NOT EXISTS recipients_snapshot (
  campaign_id   BIGINT NOT NULL REFERENCES campaigns(id),
  recipient_id  BIGINT NOT NULL,
  email         TEXT NOT NULL,
  salutation    TEXT,
  variant       TEXT NOT NULL DEFAULT 'main',
  unsub_token   TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'PENDING',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),

  PRIMARY KEY (campaign_id, recipient_id),
  CONSTRAINT rs_status_check CHECK (status IN ('PENDING','CANCELLED'))
);

-- Efficient lookups: campaign sends query by (campaign_id, status)
CREATE INDEX IF NOT EXISTS rs_campaign_status_idx
  ON recipients_snapshot (campaign_id, status);

-- Enqueue Lambda uses cursor-based pagination on recipient_id
CREATE INDEX IF NOT EXISTS rs_enqueue_cursor_idx
  ON recipients_snapshot (campaign_id, recipient_id)
  WHERE status = 'PENDING';


-- ── send_log ──────────────────────────────────────────────────────────────────
-- One row per (campaign_id, recipient_id) attempt. UNIQUE enforces idempotency.
-- status: PENDING | SENT | BOUNCED | COMPLAINED | FAILED
CREATE TABLE IF NOT EXISTS send_log (
  id              BIGSERIAL PRIMARY KEY,
  campaign_id     BIGINT NOT NULL,
  recipient_id    BIGINT NOT NULL,
  ses_message_id  TEXT,
  status          TEXT NOT NULL DEFAULT 'PENDING',
  attempted_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at         TIMESTAMPTZ,
  delivered_at    TIMESTAMPTZ,
  bounced_at      TIMESTAMPTZ,
  complained_at   TIMESTAMPTZ,
  failed_at       TIMESTAMPTZ,

  UNIQUE (campaign_id, recipient_id),
  CONSTRAINT sl_status_check CHECK (status IN (
    'PENDING','SENT','BOUNCED','COMPLAINED','FAILED'
  ))
);

CREATE INDEX IF NOT EXISTS sl_ses_msg_id_idx
  ON send_log (ses_message_id)
  WHERE ses_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS sl_campaign_status_idx
  ON send_log (campaign_id, status);


-- ── suppression ───────────────────────────────────────────────────────────────
-- Global suppression list. Checked at snapshot time and enforced by SES account suppression.
-- reason: HARD_BOUNCE | COMPLAINT | ONE_CLICK | MANUAL | REPEATED_SOFT | CBS_LEGACY
CREATE TABLE IF NOT EXISTS suppression (
  email              TEXT PRIMARY KEY,
  reason             TEXT NOT NULL,
  source_campaign_id BIGINT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT suppression_reason_check CHECK (reason IN (
    'HARD_BOUNCE','COMPLAINT','ONE_CLICK','MANUAL','REPEATED_SOFT','CBS_LEGACY'
  ))
);

CREATE INDEX IF NOT EXISTS suppression_created_at_idx ON suppression (created_at);


-- ── audit_log ─────────────────────────────────────────────────────────────────
-- Append-only record of all state transitions and admin actions.
CREATE TABLE IF NOT EXISTS audit_log (
  id           BIGSERIAL PRIMARY KEY,
  campaign_id  BIGINT,              -- NULL for admin actions (emergency stop, etc.)
  actor        TEXT NOT NULL,
  action       TEXT NOT NULL,
  from_state   TEXT,
  to_state     TEXT,
  metadata     JSONB,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS audit_log_campaign_id_idx ON audit_log (campaign_id)
  WHERE campaign_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS audit_log_created_at_idx ON audit_log (created_at);
CREATE INDEX IF NOT EXISTS audit_log_actor_idx ON audit_log (actor);

COMMIT;
