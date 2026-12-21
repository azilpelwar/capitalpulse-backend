-- Migration 017: remember connections the user disconnected.
--
-- Plaid links and Gmail are deleted on Disconnect (their tokens and synced
-- rows go). Ankur wants the Connections page to keep showing a
-- "Disconnected" row for anything that was connected once, so this table
-- keeps only what that row needs: a name and when. No tokens, no account
-- numbers. Kite and Questrade already keep their broker_connections row.
--
-- A row is removed when the same connection is added again.
--
-- Rollback:
--   DROP TABLE IF EXISTS disconnected_connections;

BEGIN;

CREATE TABLE IF NOT EXISTS disconnected_connections (
    id               BIGSERIAL    PRIMARY KEY,
    user_id          VARCHAR(255) NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    kind             VARCHAR(20)  NOT NULL CHECK (kind IN ('plaid', 'gmail')),
    -- plaid: '<purpose>:<Plaid institution id or name>'; gmail: 'gmail'.
    ref              VARCHAR(300) NOT NULL,
    name             VARCHAR(255) NOT NULL,
    -- plaid only: investments or spending (which section shows the row).
    purpose          VARCHAR(20)  CHECK (purpose IS NULL OR purpose IN ('investments', 'spending')),
    connected_at     TIMESTAMPTZ,
    disconnected_at  TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (user_id, kind, ref)
);

CREATE INDEX IF NOT EXISTS idx_disconnected_connections_user ON disconnected_connections (user_id);

COMMIT;
