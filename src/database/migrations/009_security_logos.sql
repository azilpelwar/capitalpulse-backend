-- =============================================================================
-- Migration 009: company logos on securities.
--
-- Purpose: the `logos` market-data job looks each security up on Logo.dev
-- once, copies the image to our own public S3 bucket, and stores the URL here.
-- The web app shows it next to the symbol and falls back to the letter tile
-- when logo_url is NULL or the image fails to load.
--
--   logo_url         public URL of our copy (NULL = no logo yet / none found)
--   logo_source      'logo.dev' or 'manual' (manual rows are never touched by the job)
--   logo_etag        Logo.dev etag of the image we copied (refresh only on change)
--   logo_checked_at  last lookup; drives retry (not found) and refresh (found)
--
-- Additive and idempotent: every column is nullable, safe to run twice.
--
-- Manual rollback (dev only, after owner approval):
--   ALTER TABLE securities
--     DROP COLUMN IF EXISTS logo_checked_at,
--     DROP COLUMN IF EXISTS logo_etag,
--     DROP COLUMN IF EXISTS logo_source,
--     DROP COLUMN IF EXISTS logo_url;
-- =============================================================================

BEGIN;

ALTER TABLE securities
    ADD COLUMN IF NOT EXISTS logo_url TEXT,
    ADD COLUMN IF NOT EXISTS logo_source VARCHAR(40),
    ADD COLUMN IF NOT EXISTS logo_etag TEXT,
    ADD COLUMN IF NOT EXISTS logo_checked_at TIMESTAMPTZ;

COMMIT;
