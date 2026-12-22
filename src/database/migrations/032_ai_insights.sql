-- =============================================================================
-- Migration 032: AI-written insights ("Worth a look", "What stands out").
--
--   ai_insight_runs   one row per time a model wrote the insights of one page
--                     for one user (POST /insights/smart). The newest row of a
--                     (user, page) is what the page shows until the facts
--                     change AND enough time has passed; every row carries the
--                     cost of its model call, which counts toward the user's
--                     AI budget (src/agent/loop/caps.ts).
--
--                     `page` is a free label chosen by the web app, so a new
--                     page with insights needs no schema change. `result`
--                     holds only insights that passed the server's checks.
--
-- Until this migration is applied the endpoint answers "off" and the pages
-- keep their rule-based insights.
--
-- Idempotent: safe to run twice.
--
-- Manual rollback (dev only, after owner approval):
--   DROP TABLE IF EXISTS ai_insight_runs;
-- =============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS ai_insight_runs (
    id             BIGSERIAL     PRIMARY KEY,
    user_id        VARCHAR(255)  NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    page           VARCHAR(40)   NOT NULL,
    facts_hash     VARCHAR(64)   NOT NULL,
    -- Hash of the facts without the ones that move with prices alone. A run made
    -- before its day is over needs this to differ from the last run's.
    change_hash    VARCHAR(64),
    result         JSONB         NOT NULL,
    model_id       VARCHAR(120)  NOT NULL,
    input_tokens   INTEGER       NOT NULL DEFAULT 0,
    output_tokens  INTEGER       NOT NULL DEFAULT 0,
    cost_usd       NUMERIC(10,6) NOT NULL DEFAULT 0,
    created_at     TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_insight_runs_user_page_created_idx
    ON ai_insight_runs (user_id, page, created_at DESC);

CREATE INDEX IF NOT EXISTS ai_insight_runs_created_idx
    ON ai_insight_runs (created_at);

COMMIT;
