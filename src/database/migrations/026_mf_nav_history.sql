-- =============================================================================
-- Migration 026: daily NAV history of the mutual funds users hold.
--
--   mf_nav_history   one row per fund (ISIN) per NAV date. Written by the
--                    daily AMFI NAV job (src/agent/cas/nav.ts), which until now
--                    kept only the latest NAV. Read by GET /portfolio/sparklines
--                    for the 30-day line of fund holdings.
--
-- Forward only: rows start on the first job run after this migration, so a
-- fund's line fills in over the following weeks. No backfill is done here.
-- Market data, not user data: nothing in it names a user.
--
-- Idempotent: safe to run twice.
--
-- Manual rollback (dev only, after owner approval):
--   DROP TABLE IF EXISTS mf_nav_history;
-- =============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS mf_nav_history (
    isin        VARCHAR(12)   NOT NULL,
    nav_date    DATE          NOT NULL,
    nav         NUMERIC(18,6) NOT NULL CHECK (nav > 0),
    fetched_at  TIMESTAMPTZ   NOT NULL DEFAULT now(),
    PRIMARY KEY (isin, nav_date)
);

COMMIT;
