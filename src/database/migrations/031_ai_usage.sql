-- =============================================================================
-- Migration 031: AI cost of features other than chat.
--
--   ai_usage   one row per model call made for a user outside the chat loop
--              (chat keeps its cost on messages.cost_usd). `feature` is a free
--              label chosen by the caller, so a new AI feature needs no schema
--              change. Written and read by src/agent/usage/aiUsage.ts, which
--              also checks each feature's per-user daily and monthly limit.
--
-- Until this migration is applied, recording skips itself and the limit check
-- lets the call through, so features keep working as before.
--
-- Idempotent: safe to run twice.
--
-- Manual rollback (dev only, after owner approval):
--   DROP TABLE IF EXISTS ai_usage;
-- =============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS ai_usage (
    id             BIGSERIAL     PRIMARY KEY,
    user_id        VARCHAR(255)  NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    feature        VARCHAR(40)   NOT NULL,
    model_id       VARCHAR(120)  NOT NULL,
    input_tokens   INTEGER       NOT NULL DEFAULT 0,
    output_tokens  INTEGER       NOT NULL DEFAULT 0,
    cost_usd       NUMERIC(10,6) NOT NULL DEFAULT 0,
    created_at     TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_usage_user_feature_created_idx
    ON ai_usage (user_id, feature, created_at);

COMMIT;
