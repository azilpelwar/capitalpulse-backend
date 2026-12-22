-- =============================================================================
-- Migration 029: how far back each fund's NAV history has been filled.
--
--   mf_nav_backfill   one row per fund (ISIN): the oldest date the backfill has
--                     asked AMFI for. Written by src/agent/cas/navBackfill.ts,
--                     which fills mf_nav_history (migration 026) backwards for
--                     about a year so a fund's price line is not empty until
--                     the daily job has run for a year. Without this marker a
--                     fund younger than a year would be asked for again on
--                     every run.
--
-- Market data, not user data: nothing in it names a user.
-- The job only adds missing rows to mf_nav_history; it never changes a stored
-- NAV. Until this migration is applied the backfill skips itself and the daily
-- NAV job runs as before.
--
-- Idempotent: safe to run twice.
--
-- Manual rollback (dev only, after owner approval):
--   DROP TABLE IF EXISTS mf_nav_backfill;
-- =============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS mf_nav_backfill (
    isin          VARCHAR(12)  PRIMARY KEY,
    covered_from  DATE         NOT NULL,
    updated_at    TIMESTAMPTZ  NOT NULL DEFAULT now()
);

COMMIT;
