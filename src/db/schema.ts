// Database schema. Applied idempotently on first DB touch per cold start.
// src/db/schema.sql is a human-readable copy; a test keeps the two identical.

/** Bump when SCHEMA changes; cold starts skip DDL when the stored version matches. */
export const SCHEMA_VERSION = "7";

export const SCHEMA: string[] = [
  `CREATE TABLE IF NOT EXISTS app_meta (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS runs (
  id                    TEXT PRIMARY KEY,
  event_id              TEXT,
  event_name            TEXT,
  venue_capacity        INTEGER,
  host_email            TEXT,
  reminder_gap_minutes  INTEGER,
  rsvp_window_minutes   INTEGER,
  mode                  TEXT NOT NULL CHECK (mode IN ('live', 'direct')),
  status                TEXT NOT NULL CHECK (status IN ('INVALID', 'OPEN', 'CLOSED')),
  file_hash             TEXT,
  file_name             TEXT,
  validation            JSONB NOT NULL DEFAULT '{}',
  state                 JSONB,
  started_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  closes_at             TIMESTAMPTZ,
  closed_at             TIMESTAMPTZ,
  final_report          TEXT,
  lease_until           TIMESTAMPTZ,
  lease_owner           TEXT,
  sends_count           INTEGER NOT NULL DEFAULT 0,
  client_hash           TEXT,
  version               INTEGER NOT NULL DEFAULT 0
)`,
  `CREATE INDEX IF NOT EXISTS runs_open_idx ON runs (status, closes_at)`,
  `CREATE INDEX IF NOT EXISTS runs_started_idx ON runs (started_at DESC)`,

  `CREATE TABLE IF NOT EXISTS guests (
  run_id            TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  guest_id          TEXT NOT NULL,
  row_index         INTEGER NOT NULL,
  name              TEXT,
  email             TEXT,
  email_lc          TEXT,
  vip               BOOLEAN NOT NULL DEFAULT false,
  state             TEXT NOT NULL,
  final_label       TEXT,
  plus_ones         INTEGER NOT NULL DEFAULT 0,
  dietary           JSONB NOT NULL DEFAULT '{}',
  dietary_raw       TEXT,
  confirmed_at      TIMESTAMPTZ,
  reminders_sent    INTEGER NOT NULL DEFAULT 0,
  clarify_sent      BOOLEAN NOT NULL DEFAULT false,
  opted_out         BOOLEAN NOT NULL DEFAULT false,
  last_outbound_at  TIMESTAMPTZ,
  reply_token       TEXT UNIQUE,
  PRIMARY KEY (run_id, guest_id)
)`,
  `CREATE INDEX IF NOT EXISTS guests_email_idx ON guests (email_lc)`,

  // Every outbound email, queued before it is sent. (run_id, key) is the dedupe guard:
  // the engine gives each email a unique key, so the same email can never be queued twice.
  `CREATE TABLE IF NOT EXISTS outbox (
  id               BIGSERIAL PRIMARY KEY,
  run_id           TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  key              TEXT NOT NULL,
  kind             TEXT NOT NULL,
  guest_id         TEXT,
  to_addr          TEXT NOT NULL,
  subject          TEXT NOT NULL,
  body             TEXT,
  status           TEXT NOT NULL,
  simulated_reason TEXT,
  attempts         INTEGER NOT NULL DEFAULT 0,
  claimed_until    TIMESTAMPTZ,
  provider_msg_id  TEXT UNIQUE,
  error            TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at          TIMESTAMPTZ,
  UNIQUE (run_id, key)
)`,
  // One statement, so concurrent cold starts can't interleave the drop and the add.
  `ALTER TABLE outbox DROP CONSTRAINT IF EXISTS outbox_status_check, ADD CONSTRAINT outbox_status_check CHECK (status IN ('pending', 'sending', 'sent', 'simulated', 'throttled', 'failed', 'unknown', 'capped', 'cancelled'))`,
  `CREATE INDEX IF NOT EXISTS outbox_pending_idx ON outbox (status, created_at) WHERE status IN ('pending', 'sending')`,
  `CREATE INDEX IF NOT EXISTS outbox_created_idx ON outbox (created_at)`,
  `CREATE INDEX IF NOT EXISTS outbox_msgid_idx ON outbox (provider_msg_id)`,
  `CREATE INDEX IF NOT EXISTS runs_client_idx ON runs (client_hash)`,

  // Structural guard: an INVALID run can only ever queue a rejection notice to its host,
  // and only an INVALID run can queue one. Enforced by the database, not by convention.
  `CREATE OR REPLACE FUNCTION outbox_guard() RETURNS trigger AS $fn$
DECLARE r RECORD;
BEGIN
  SELECT status, host_email INTO r FROM runs WHERE id = NEW.run_id;
  IF r.status = 'INVALID' AND NEW.kind <> 'reject' THEN
    RAISE EXCEPTION 'outbox_guard: run % is INVALID; guest email is impossible', NEW.run_id;
  END IF;
  IF NEW.kind = 'reject' AND (r.status <> 'INVALID' OR NEW.to_addr IS DISTINCT FROM r.host_email) THEN
    RAISE EXCEPTION 'outbox_guard: rejection notices go only to the host of an INVALID run';
  END IF;
  RETURN NEW;
END
$fn$ LANGUAGE plpgsql`,
  `CREATE OR REPLACE TRIGGER outbox_guard_trg BEFORE INSERT OR UPDATE ON outbox FOR EACH ROW EXECUTE FUNCTION outbox_guard()`,

  // Every inbound reply (real email, test-harness simulation, or direct-mode row).
  // provider_msg_id UNIQUE: the same inbound message can never be processed twice.
  `CREATE TABLE IF NOT EXISTS inbound (
  id               BIGSERIAL PRIMARY KEY,
  provider_msg_id  TEXT UNIQUE,
  run_id           TEXT REFERENCES runs(id) ON DELETE CASCADE,
  guest_id         TEXT,
  source           TEXT NOT NULL CHECK (source IN ('email', 'simulated', 'direct')),
  from_addr        TEXT,
  to_addr          TEXT,
  subject          TEXT,
  body             TEXT,
  cleaned          TEXT,
  match_method     TEXT,
  classification   JSONB,
  outcome          TEXT,
  received_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at     TIMESTAMPTZ
)`,
  `CREATE INDEX IF NOT EXISTS inbound_pending_idx ON inbound (run_id, received_at) WHERE processed_at IS NULL`,
  // RFC Message-ID: the cross-channel dedupe key (a reply seen by both the Resend webhook and
  // Gmail IMAP is stored once).
  `ALTER TABLE inbound ADD COLUMN IF NOT EXISTS message_id TEXT`,
  `CREATE UNIQUE INDEX IF NOT EXISTS inbound_message_id_uq ON inbound (message_id) WHERE message_id IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS run_log (
  id          BIGSERIAL PRIMARY KEY,
  run_id      TEXT REFERENCES runs(id) ON DELETE CASCADE,
  level       TEXT NOT NULL CHECK (level IN ('info', 'warn', 'error')),
  message     TEXT NOT NULL,
  meta        JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
)`,
  `CREATE INDEX IF NOT EXISTS run_log_run_idx ON run_log (run_id, id)`,

  `CREATE TABLE IF NOT EXISTS rate_limits (
  bucket        TEXT PRIMARY KEY,
  count         INTEGER NOT NULL,
  window_start  TIMESTAMPTZ NOT NULL
)`,

  // Kill switch: global flags (sending_paused). Ticks, ingestion and classification keep
  // running while paused; only the outbox stops draining.
  `CREATE TABLE IF NOT EXISTS system_flags (
  key         TEXT PRIMARY KEY,
  value       JSONB NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by  TEXT
)`,
  // Per-run abort: queued guest emails are cancelled and no new ones are sent for the run.
  `ALTER TABLE runs ADD COLUMN IF NOT EXISTS guest_mail_aborted BOOLEAN NOT NULL DEFAULT false`,

  // Host overrides (audit trail) and the labelled corrections they produce for evals.
  `CREATE TABLE IF NOT EXISTS overrides (
  id              BIGSERIAL PRIMARY KEY,
  run_id          TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  guest_id        TEXT NOT NULL,
  actor           TEXT NOT NULL,
  from_state      TEXT NOT NULL,
  to_state        TEXT NOT NULL,
  from_plus_ones  INTEGER NOT NULL,
  to_plus_ones    INTEGER NOT NULL,
  classification  JSONB,
  reply_text      TEXT,
  note            TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
)`,
  `CREATE INDEX IF NOT EXISTS overrides_run_idx ON overrides (run_id, guest_id)`,
  `CREATE TABLE IF NOT EXISTS corrections (
  id                  BIGSERIAL PRIMARY KEY,
  override_id         BIGINT REFERENCES overrides(id) ON DELETE SET NULL,
  run_id              TEXT,
  guest_id            TEXT,
  reply_text          TEXT NOT NULL,
  expected_intent     TEXT NOT NULL,
  expected_plus_ones  INTEGER,
  expected_dietary    JSONB,
  predicted           JSONB,
  note                TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
)`,
];
