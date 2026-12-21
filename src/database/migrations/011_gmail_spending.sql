-- =============================================================================
-- Migration 011: Gmail bank alerts and statement import as spending sources.
--
-- Plaid stays the main source. Gmail covers banks Plaid can't link (RBC,
-- Indian banks); statement import fills past history. docs/GMAIL.md.
--
--   gmail_connections   + oauth_client_key, banks, extra_senders, sync and
--                         backfill state (tokens are AES-256-GCM encrypted
--                         by the app; legacy plaintext rows must reconnect)
--   gmail_oauth_states    single-use OAuth state, bound to the user (hash only)
--   gmail_messages        one row per bank email looked at: what the parser
--                         decided. Subject + sender only, never the body.
--   statement_jobs        PDF statements waiting for / read by the model
--   bank_transactions   + duplicate_of (row this one duplicates; with
--                         is_duplicate = true it is left out of totals)
--   capture_tokens        write-only tokens for iPhone Shortcuts (hash only)
--   capture_events        each Apple Pay tap / text alert received
--   statement_mappings    confirmed CSV column mappings per format
--   broker_connections  + api_server, last_error_code (Questrade API)
--
-- Idempotent: safe to run twice.
--
-- Manual rollback (dev only, after owner approval):
--   DROP TABLE IF EXISTS capture_events;
--   DROP TABLE IF EXISTS statement_mappings;
--   DROP TABLE IF EXISTS capture_tokens;
--   ALTER TABLE broker_connections DROP COLUMN IF EXISTS api_server,
--     DROP COLUMN IF EXISTS last_error_code;
--   DROP TABLE IF EXISTS statement_jobs;
--   DROP TABLE IF EXISTS gmail_messages;
--   DROP TABLE IF EXISTS gmail_oauth_states;
--   ALTER TABLE bank_transactions DROP COLUMN IF EXISTS duplicate_of;
--   ALTER TABLE gmail_connections
--     DROP COLUMN IF EXISTS oauth_client_key, DROP COLUMN IF EXISTS banks,
--     DROP COLUMN IF EXISTS extra_senders, DROP COLUMN IF EXISTS last_success_at,
--     DROP COLUMN IF EXISTS last_error_code, DROP COLUMN IF EXISTS sync_watermark,
--     DROP COLUMN IF EXISTS backfill_status, DROP COLUMN IF EXISTS backfill_page_token,
--     DROP COLUMN IF EXISTS backfill_processed, DROP COLUMN IF EXISTS backfill_started_at;
-- =============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- gmail_connections
-- ---------------------------------------------------------------------------
ALTER TABLE gmail_connections
    ADD COLUMN IF NOT EXISTS oauth_client_key VARCHAR(31) NOT NULL DEFAULT 'default';
ALTER TABLE gmail_connections
    ADD COLUMN IF NOT EXISTS banks TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE gmail_connections
    ADD COLUMN IF NOT EXISTS extra_senders TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE gmail_connections
    ADD COLUMN IF NOT EXISTS last_success_at TIMESTAMPTZ;
ALTER TABLE gmail_connections
    ADD COLUMN IF NOT EXISTS last_error_code VARCHAR(50);
-- Newest Gmail internalDate processed; the next search starts 2 days before it.
ALTER TABLE gmail_connections
    ADD COLUMN IF NOT EXISTS sync_watermark TIMESTAMPTZ;
ALTER TABLE gmail_connections
    ADD COLUMN IF NOT EXISTS backfill_status VARCHAR(10) NOT NULL DEFAULT 'pending';
ALTER TABLE gmail_connections
    ADD COLUMN IF NOT EXISTS backfill_page_token TEXT;
ALTER TABLE gmail_connections
    ADD COLUMN IF NOT EXISTS backfill_processed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE gmail_connections
    ADD COLUMN IF NOT EXISTS backfill_started_at TIMESTAMPTZ;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chk_gmail_connections_backfill_status'
    ) THEN
        ALTER TABLE gmail_connections
            ADD CONSTRAINT chk_gmail_connections_backfill_status
            CHECK (backfill_status IN ('pending', 'running', 'done', 'error'));
    END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- gmail_oauth_states
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS gmail_oauth_states (
    state_hash     CHAR(64)     PRIMARY KEY,
    user_id        VARCHAR(255) NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    client_key     VARCHAR(31)  NOT NULL,
    code_verifier  TEXT         NOT NULL,
    banks          TEXT[]       NOT NULL DEFAULT '{}',
    extra_senders  TEXT[]       NOT NULL DEFAULT '{}',
    expires_at     TIMESTAMPTZ  NOT NULL,
    created_at     TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_gmail_oauth_states_user ON gmail_oauth_states (user_id);

-- ---------------------------------------------------------------------------
-- gmail_messages
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS gmail_messages (
    user_id         VARCHAR(255) NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    message_id      VARCHAR(64)  NOT NULL,
    bank_id         VARCHAR(20),
    sender          VARCHAR(254) NOT NULL,
    subject         VARCHAR(300) NOT NULL DEFAULT '',
    received_at     TIMESTAMPTZ,
    status          VARCHAR(10)  NOT NULL,
    parser          VARCHAR(20),
    transaction_id  VARCHAR(50),
    created_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, message_id),
    CONSTRAINT chk_gmail_messages_status
        CHECK (status IN ('parsed', 'ignored', 'unmatched', 'dismissed'))
);

CREATE INDEX IF NOT EXISTS idx_gmail_messages_review
    ON gmail_messages (user_id, received_at DESC)
    WHERE status = 'unmatched';

-- ---------------------------------------------------------------------------
-- statement_jobs: a PDF statement waiting to be read by the model. The PDF
-- bytes are cleared as soon as the job finishes; rows stay in `result` until
-- the user imports or discards them (or for 7 days).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS statement_jobs (
    id          UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     VARCHAR(255) NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    status      VARCHAR(10)  NOT NULL DEFAULT 'queued',
    file_name   VARCHAR(200) NOT NULL DEFAULT '',
    pdf         BYTEA,
    result      JSONB,
    error_code  VARCHAR(40),
    created_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
    CONSTRAINT chk_statement_jobs_status CHECK (status IN ('queued', 'running', 'done', 'error'))
);

CREATE INDEX IF NOT EXISTS idx_statement_jobs_user ON statement_jobs (user_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- bank_transactions
-- ---------------------------------------------------------------------------
ALTER TABLE bank_transactions
    ADD COLUMN IF NOT EXISTS duplicate_of VARCHAR(50);

-- Reconciliation reads one user's recent rows by source.
CREATE INDEX IF NOT EXISTS idx_bank_transactions_user_source_date
    ON bank_transactions (user_id, source, transaction_date);

-- ---------------------------------------------------------------------------
-- capture_tokens: an iPhone Shortcut posts Apple Pay taps and bank text
-- alerts with one of these. Write-only (it can add a transaction, never read
-- one) and separate from the read-only widget tokens. SHA-256 hex only.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS capture_tokens (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id       VARCHAR(255) NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    label         VARCHAR(60)  NOT NULL,
    token_hash    CHAR(64)     NOT NULL UNIQUE,
    created_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
    last_used_at  TIMESTAMPTZ,
    revoked_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_capture_tokens_user ON capture_tokens (user_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- capture_events: one row per tap or text alert. `text` is kept only when
-- the alert could not be read (for the review list), cut to 500 characters.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS capture_events (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id         VARCHAR(255) NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    kind            VARCHAR(10)  NOT NULL,
    status          VARCHAR(10)  NOT NULL,
    fingerprint     CHAR(64)     NOT NULL,
    text            VARCHAR(500),
    transaction_id  VARCHAR(50),
    received_at     TIMESTAMPTZ  NOT NULL DEFAULT now(),
    CONSTRAINT chk_capture_events_kind CHECK (kind IN ('wallet', 'sms')),
    CONSTRAINT chk_capture_events_status CHECK (status IN ('parsed', 'unmatched', 'dismissed'))
);

CREATE INDEX IF NOT EXISTS idx_capture_events_user ON capture_events (user_id, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_capture_events_fingerprint ON capture_events (user_id, fingerprint, received_at DESC);

-- ---------------------------------------------------------------------------
-- broker_connections: Questrade's API returns the server to call with each
-- token refresh. Its refresh token is single-use and rotates on every refresh.
-- ---------------------------------------------------------------------------
ALTER TABLE broker_connections ADD COLUMN IF NOT EXISTS api_server VARCHAR(255);
ALTER TABLE broker_connections ADD COLUMN IF NOT EXISTS last_error_code VARCHAR(40);

-- statement_mappings: a CSV column mapping the user confirmed, per format
-- (format_key = hash of the normalised header row, made in the browser).
CREATE TABLE IF NOT EXISTS statement_mappings (
    user_id VARCHAR(255) NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    format_key VARCHAR(64) NOT NULL,
    bank_name VARCHAR(100) NOT NULL,
    mapping JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, format_key)
);

COMMIT;
