-- =============================================================================
-- Migration 034: evidence behind India statement (CAS) holdings.
--
--   cas_imports.total_check   per account in the statement: the value printed on
--                             it, the value read from its rows, and whether they
--                             agree. NULL = not checked yet (imported before this).
--   mf_folios.unconfirmed     still counted, but a newer statement does not list
--                             the folio and nothing proves it was redeemed.
--   holdings.statement_date   date of the statement a 'cas' holding comes from
--                             (the oldest one when several accounts add up).
--   holdings.unconfirmed      part of the holding is an unconfirmed folio.
--
-- Written by src/agent/cas. Adds columns only; no stored value changes here.
-- Idempotent: safe to run twice. Apply BEFORE deploying the backend.
--
-- Manual rollback (dev only, after owner approval):
--   ALTER TABLE cas_imports DROP COLUMN total_check;
--   ALTER TABLE mf_folios DROP COLUMN unconfirmed;
--   ALTER TABLE holdings DROP COLUMN statement_date, DROP COLUMN unconfirmed;
-- =============================================================================

BEGIN;

ALTER TABLE cas_imports ADD COLUMN IF NOT EXISTS total_check JSONB;
ALTER TABLE mf_folios ADD COLUMN IF NOT EXISTS unconfirmed BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE holdings ADD COLUMN IF NOT EXISTS statement_date DATE;
ALTER TABLE holdings ADD COLUMN IF NOT EXISTS unconfirmed BOOLEAN NOT NULL DEFAULT false;

COMMIT;
