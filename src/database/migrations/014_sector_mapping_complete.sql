-- Migration 014: finish mapping every exchange sector label to the 11 GICS
-- sectors, plus per-symbol corrections where an exchange label puts a company
-- in a different sector than GICS does.
--
-- Label sets (apply after 013):
--   TSX workbook 2026-12 has 15 labels. 003 + 013 map Real Estate and 7 others.
--   Added here: Utilities & Pipelines, Consumer Products & Services,
--   Clean Technology & Renewable Energy, SPAC. Not mapped on purpose:
--     CPC (capital pool shells, no business yet) -> stays Unclassified.
--     CDR -> classify uses the US share's Nasdaq sector instead (code).
--     Closed-End Funds -> classify sets asset type FUND, shown as ETF / Fund (code).
--   NSE has 22 macro sectors. 003 maps 18. Added here: Consumer Services,
--   Textiles, Services, Diversified.
--   Nasdaq screener has 11 named sectors (all mapped by 003) plus
--   Miscellaneous and blank. Those stay Unclassified; known holdings are
--   fixed by symbol below.
--
-- Rollback:
--   DROP TABLE IF EXISTS sector_symbol_map;
--   DELETE FROM sector_map WHERE (source, raw_label) IN (
--     ('tmx','Utilities & Pipelines'), ('tmx','Consumer Products & Services'),
--     ('tmx','Clean Technology & Renewable Energy'), ('tmx','SPAC'),
--     ('nse','Consumer Services'), ('nse','Textiles'), ('nse','Services'),
--     ('nse','Diversified'));

BEGIN;

INSERT INTO sector_map (source, raw_label, sector) VALUES
    -- Default for the label; pipelines are moved to Energy by symbol below.
    ('tmx', 'Utilities & Pipelines', 'Utilities'),
    -- Mostly retail, restaurants, apparel, leisure; food and grocery moved to Staples below.
    ('tmx', 'Consumer Products & Services', 'Consumer Discretionary'),
    -- Mostly equipment and technology makers; power producers moved to Utilities below.
    ('tmx', 'Clean Technology & Renewable Energy', 'Industrials'),
    ('tmx', 'SPAC', 'Financials'),
    -- NSE: retail, hotels, e-commerce, education.
    ('nse', 'Consumer Services', 'Consumer Discretionary'),
    -- GICS puts textiles and apparel in Consumer Discretionary.
    ('nse', 'Textiles', 'Consumer Discretionary'),
    -- NSE: logistics, ports, commercial and professional services.
    ('nse', 'Services', 'Industrials'),
    -- NSE: conglomerates (GICS Industrial Conglomerates).
    ('nse', 'Diversified', 'Industrials')
ON CONFLICT (source, raw_label) DO NOTHING;

CREATE TABLE IF NOT EXISTS sector_symbol_map (
    source  TEXT NOT NULL,
    symbol  TEXT NOT NULL,
    sector  TEXT NOT NULL CHECK (sector IN (
        'Information Technology', 'Health Care', 'Financials',
        'Consumer Discretionary', 'Consumer Staples', 'Industrials', 'Energy',
        'Materials', 'Utilities', 'Real Estate', 'Communication Services',
        'Unclassified'
    )),
    note    TEXT,
    PRIMARY KEY (source, symbol)
);

COMMENT ON TABLE sector_symbol_map IS
    'Per-symbol GICS sector, checked before sector_map label mapping. Used where an exchange label disagrees with GICS.';

INSERT INTO sector_symbol_map (source, symbol, sector, note) VALUES
    -- TSX Utilities & Pipelines: midstream pipelines are GICS Energy.
    ('tmx', 'ENB',  'Energy', 'pipeline'),
    ('tmx', 'TRP',  'Energy', 'pipeline'),
    ('tmx', 'PPL',  'Energy', 'pipeline'),
    ('tmx', 'KEY',  'Energy', 'midstream'),
    ('tmx', 'SOBO', 'Energy', 'pipeline'),
    -- TSX Consumer Products & Services: food, beverage, grocery, dollar stores -> Staples.
    ('tmx', 'ATD',  'Consumer Staples', 'convenience/food retail'),
    ('tmx', 'L',    'Consumer Staples', 'grocery'),
    ('tmx', 'WN',   'Consumer Staples', 'grocery holding'),
    ('tmx', 'EMP',  'Consumer Staples', 'grocery'),
    ('tmx', 'MRU',  'Consumer Staples', 'grocery'),
    ('tmx', 'NWC',  'Consumer Staples', 'grocery'),
    ('tmx', 'DOL',  'Consumer Staples', 'dollar store (GICS 2023)'),
    ('tmx', 'SAP',  'Consumer Staples', 'food'),
    ('tmx', 'MFI',  'Consumer Staples', 'food'),
    ('tmx', 'PBH',  'Consumer Staples', 'food'),
    ('tmx', 'LAS',  'Consumer Staples', 'food'),
    ('tmx', 'HLF',  'Consumer Staples', 'food'),
    ('tmx', 'RSI',  'Consumer Staples', 'food'),
    ('tmx', 'AGTF', 'Consumer Staples', 'food'),
    ('tmx', 'CPKR', 'Consumer Staples', 'food'),
    ('tmx', 'SWP',  'Consumer Staples', 'food'),
    ('tmx', 'SUGR', 'Consumer Staples', 'food'),
    ('tmx', 'TPX',  'Consumer Staples', 'beverage'),
    ('tmx', 'CSW',  'Consumer Staples', 'beverage'),
    ('tmx', 'BR',   'Consumer Staples', 'beverage'),
    ('tmx', 'DWS',  'Consumer Staples', 'beverage'),
    ('tmx', 'TLRY', 'Health Care', 'cannabis (GICS pharmaceuticals)'),
    ('tmx', 'AC',   'Industrials', 'airline'),
    ('tmx', 'TRZ',  'Industrials', 'airline'),
    ('tmx', 'SXP',  'Materials', 'paper packaging'),
    -- TSX Clean Technology & Renewable Energy: power producers -> Utilities, materials makers -> Materials.
    ('tmx', 'AQN',  'Utilities', 'utility'),
    ('tmx', 'BEP',  'Utilities', 'renewable power'),
    ('tmx', 'BEPC', 'Utilities', 'renewable power'),
    ('tmx', 'BRF',  'Utilities', 'renewable power preferreds'),
    ('tmx', 'NPI',  'Utilities', 'renewable power'),
    ('tmx', 'PIF',  'Utilities', 'renewable power'),
    ('tmx', 'CSE',  'Utilities', 'power infrastructure'),
    ('tmx', 'LCFS', 'Energy', 'renewable fuels'),
    ('tmx', 'CAS',  'Materials', 'paper packaging'),
    ('tmx', 'KPT',  'Consumer Staples', 'household products'),
    ('tmx', 'VNP',  'Materials', 'specialty metals'),
    ('tmx', 'NANO', 'Materials', 'battery materials'),
    ('tmx', 'GRA',  'Materials', 'graphene'),
    ('tmx', 'ECO',  'Materials', 'chemicals'),
    -- Nasdaq labels that disagree with GICS for common US holdings.
    ('nasdaq', 'GOOG',  'Communication Services', 'GICS interactive media'),
    ('nasdaq', 'GOOGL', 'Communication Services', 'GICS interactive media'),
    ('nasdaq', 'META',  'Communication Services', 'GICS interactive media'),
    ('nasdaq', 'NFLX',  'Communication Services', 'GICS entertainment'),
    ('nasdaq', 'DIS',   'Communication Services', 'GICS entertainment'),
    ('nasdaq', 'AMZN',  'Consumer Discretionary', 'GICS broadline retail'),
    ('nasdaq', 'TSLA',  'Consumer Discretionary', 'GICS automobiles'),
    ('nasdaq', 'PYPL',  'Financials', 'payments (GICS 2023)'),
    ('nasdaq', 'V',     'Financials', 'payments (GICS 2023)'),
    ('nasdaq', 'MA',    'Financials', 'payments (GICS 2023)')
ON CONFLICT (source, symbol) DO NOTHING;

COMMIT;
