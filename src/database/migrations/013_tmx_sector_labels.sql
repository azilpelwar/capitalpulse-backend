-- Migration 013: map the sector labels the live TMX listed-issuers workbook uses.
--
-- Migration 003 seeded GICS-style TMX labels, but the workbook fetched on
-- 2026-12-21 uses TMX's own sector names, so TSX stocks stayed Unclassified.
-- Only one-to-one labels are mapped here. Left Unclassified on purpose
-- (ambiguous, or not an operating company): Utilities & Pipelines,
-- Consumer Products & Services, Clean Technology & Renewable Energy,
-- CDR, CPC, SPAC, Closed-End Funds.
--
-- Rollback:
--   DELETE FROM sector_map WHERE source = 'tmx' AND raw_label IN (
--     'Technology', 'Mining', 'Oil & Gas', 'Financial Services',
--     'Life Sciences', 'Comm. & Media', 'Industrial Products & Services');

BEGIN;

INSERT INTO sector_map (source, raw_label, sector) VALUES
    ('tmx', 'Technology', 'Information Technology'),
    ('tmx', 'Mining', 'Materials'),
    ('tmx', 'Oil & Gas', 'Energy'),
    ('tmx', 'Financial Services', 'Financials'),
    ('tmx', 'Life Sciences', 'Health Care'),
    ('tmx', 'Comm. & Media', 'Communication Services'),
    ('tmx', 'Industrial Products & Services', 'Industrials')
ON CONFLICT (source, raw_label) DO NOTHING;

COMMIT;
