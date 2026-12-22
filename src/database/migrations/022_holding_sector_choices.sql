-- =============================================================================
-- Migration 022: sectors the user picks for holdings no sector source covers.
--
--   holding_sector_choices   per user: the sector they set for one stock,
--                            keyed by its ISIN (or its symbol when the holding
--                            has no ISIN), so it survives statement
--                            re-imports that delete and rebuild holdings.
--
-- Used only when the securities classification gives no sector
-- (src/shared/holding-classification.js); a sector from an exchange list wins.
-- Set with PUT /portfolio/{symbol} { "sector": "<one of the 11 GICS sectors>" },
-- cleared with { "sector": null }.
--
-- Idempotent: safe to run twice.
--
-- Manual rollback (dev only, after owner approval):
--   DROP TABLE IF EXISTS holding_sector_choices;
-- =============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS holding_sector_choices (
    user_id      VARCHAR(255) NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    -- UPPER(COALESCE(NULLIF(holdings.isin, ''), holdings.symbol))
    holding_key  VARCHAR(50)  NOT NULL,
    sector       TEXT         NOT NULL,
    updated_at   TIMESTAMPTZ  NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, holding_key),
    CONSTRAINT chk_holding_sector_choices_sector CHECK (sector IN (
        'Communication Services', 'Consumer Discretionary', 'Consumer Staples',
        'Energy', 'Financials', 'Health Care', 'Industrials',
        'Information Technology', 'Materials', 'Real Estate', 'Utilities'
    ))
);

COMMIT;
