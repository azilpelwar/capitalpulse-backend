-- Migration 014: logos for the banks, cards and brokers on "Add connection".
--
-- Same pipeline as security logos (migration 009): the market-data `logos`
-- job looks each row's `domain` up on Logo.dev, copies the PNG to the public
-- logo bucket and stores its URL here. The web app shows it next to the name.
--
-- logo_source = 'manual' rows are never touched by the job (set logo_url by
-- hand to override a wrong logo). Clearing domain stops lookups for a row.
--
-- Rollback:
--   ALTER TABLE institutions DROP COLUMN IF EXISTS domain, DROP COLUMN IF EXISTS logo_url,
--     DROP COLUMN IF EXISTS logo_source, DROP COLUMN IF EXISTS logo_etag,
--     DROP COLUMN IF EXISTS logo_checked_at;

BEGIN;

ALTER TABLE institutions
    ADD COLUMN IF NOT EXISTS domain          VARCHAR(120),
    ADD COLUMN IF NOT EXISTS logo_url        TEXT,
    ADD COLUMN IF NOT EXISTS logo_source     VARCHAR(20),
    ADD COLUMN IF NOT EXISTS logo_etag       VARCHAR(200),
    ADD COLUMN IF NOT EXISTS logo_checked_at TIMESTAMPTZ;

-- Only https URLs reach the browser.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'institutions_logo_url_https') THEN
        ALTER TABLE institutions
            ADD CONSTRAINT institutions_logo_url_https CHECK (logo_url IS NULL OR logo_url LIKE 'https://%');
    END IF;
END $$;

-- Website domains for the seeded rows. Only fills an empty domain, so an
-- edited one survives a re-run. us-broker covers several brokers: no logo.
UPDATE institutions AS i
   SET domain = d.domain, updated_at = CURRENT_TIMESTAMP
  FROM (VALUES
    ('rbc', 'rbc.com'),
    ('mbna', 'mbna.ca'),
    ('pcf', 'pcfinancial.ca'),
    ('td', 'td.com'),
    ('scotia', 'scotiabank.com'),
    ('bmo', 'bmo.com'),
    ('cibc', 'cibc.com'),
    ('tangerine', 'tangerine.ca'),
    ('simplii', 'simplii.com'),
    ('amex-ca', 'americanexpress.com'),
    ('ctfs', 'canadiantire.ca'),
    ('eq', 'eqbank.ca'),
    ('desjardins', 'desjardins.com'),
    ('ws-cash', 'wealthsimple.com'),
    ('sbi', 'sbi.co.in'),
    ('hdfc', 'hdfcbank.com'),
    ('icici', 'icicibank.com'),
    ('axis', 'axisbank.com'),
    ('kotak', 'kotak.com'),
    ('wealthsimple', 'wealthsimple.com'),
    ('questrade', 'questrade.com'),
    ('zerodha', 'zerodha.com'),
    ('rbc-di', 'rbc.com'),
    ('td-di', 'td.com'),
    ('ibkr', 'interactivebrokers.com'),
    ('nbdb', 'nbc.ca'),
    ('scotia-itrade', 'scotiabank.com'),
    ('cibc-io', 'cibc.com'),
    ('bmo-io', 'bmo.com')
  ) AS d(id, domain)
 WHERE i.id = d.id
   AND (i.domain IS NULL OR i.domain = '');

COMMIT;
