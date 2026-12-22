-- =============================================================================
-- Migration 021: recurring-charge cancel plans, insight preferences and
-- anonymous account-deletion feedback (UI redesign). docs/UI_REDESIGN_API.md.
--
--   recurring_cancel_plans      a recurring series the user plans to cancel
--                               (POST /spending/recurring/cancel-plan). A later
--                               charge on it raises `charged_after_cancel_plan`.
--   insight_preferences         per user: dismissed insight ids and muted rule
--                               kinds (GET/POST /insights/preferences)
--   account_deletion_feedback   optional reason and comment left when an
--                               account is deleted. Deliberately NO user id,
--                               email or timestamp: a reason code, a comment
--                               and the calendar date only.
--
-- Idempotent: safe to run twice.
--
-- Manual rollback (dev only, after owner approval):
--   DROP TABLE IF EXISTS account_deletion_feedback;
--   DROP TABLE IF EXISTS insight_preferences;
--   DROP TABLE IF EXISTS recurring_cancel_plans;
-- =============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS recurring_cancel_plans (
    user_id       VARCHAR(255)  NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    series_id     VARCHAR(40)   NOT NULL,
    -- Kept so a later charge is still matched if the series is no longer detected.
    merchant_key  VARCHAR(100)  NOT NULL,
    currency      VARCHAR(3)    NOT NULL,
    cadence       VARCHAR(10)   NOT NULL,
    amount        NUMERIC(15, 2) NOT NULL,
    planned_at    TIMESTAMPTZ   NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, series_id)
);

CREATE TABLE IF NOT EXISTS insight_preferences (
    user_id     VARCHAR(255) NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    kind        VARCHAR(10)  NOT NULL,
    key         VARCHAR(160) NOT NULL,
    created_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, kind, key),
    CONSTRAINT chk_insight_preferences_kind CHECK (kind IN ('dismissed', 'muted'))
);

CREATE TABLE IF NOT EXISTS account_deletion_feedback (
    id          BIGSERIAL    PRIMARY KEY,
    reason      VARCHAR(40),
    comment     VARCHAR(500),
    created_on  DATE         NOT NULL DEFAULT CURRENT_DATE
);

COMMIT;
