-- =============================================================================
-- Migration 018: logos for Indian mutual funds, and CAS name/link cleanup.
--
-- Mutual funds have no ticker, so Logo.dev can't find them as securities and
-- the market-data sync never creates a securities row for MF:<amfi> holdings.
-- A fund shows its fund house's (AMC's) logo instead. Nothing here is a fixed
-- list: every fund house and scheme comes from AMFI's daily NAV file.
--
--   mf_schemes  one row per held scheme ISIN: AMFI scheme name and the fund
--               house it is listed under. Written by the daily AMFI NAV job.
--   mf_amcs     one row per fund house. The NAV job adds any house it sees;
--               the market-data `logos` job looks each up on Logo.dev by
--               domain when one is known, else by its name. The rows seeded
--               below only add website domains (better matches) for the
--               largest houses; name_pattern matches scheme names for funds
--               the NAV job hasn't seen yet. Neither is required.
--
-- Company names: securities.name_source (below) lets the nightly sync store
-- the exchange's own name for any Indian stock it prices, so a share never
-- shows a statement's depository description ("AFTER SUB DIVISION ...").
--
-- Also, for rows that already exist:
--   * strips the CAS scheme-code prefix from MF holding names
--     ("ACG1G - HDFC Flexi Cap Fund" -> "HDFC Flexi Cap Fund"); new imports
--     and the daily AMFI NAV job now write clean names themselves.
--   * clears logo_checked_at on Indian securities with no logo, so the logos
--     job retries them with its new company-name fallback.
--   * links CAS equity holdings to their securities row by ISIN, so their
--     logo and official name show without waiting for the nightly sync.
--
-- Idempotent: safe to run twice. Seed rows use ON CONFLICT DO NOTHING.
--
-- Manual rollback (dev only, after owner approval):
--   ALTER TABLE securities DROP COLUMN IF EXISTS name_source;
--   DROP TABLE IF EXISTS mf_schemes;
--   DROP TABLE IF EXISTS mf_amcs;
--   (name cleanup and security links are not reverted; the next CAS import
--    rebuilds those holdings anyway)
-- =============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS mf_amcs (
    id               VARCHAR(60)  PRIMARY KEY CHECK (id ~ '^[a-z0-9][a-z0-9-]{0,59}$'),
    name             VARCHAR(200) NOT NULL,
    name_pattern     TEXT,
    domain           VARCHAR(120),
    logo_url         TEXT         CHECK (logo_url IS NULL OR logo_url LIKE 'https://%'),
    logo_source      VARCHAR(20),
    logo_etag        VARCHAR(200),
    logo_checked_at  TIMESTAMPTZ,
    sort_order       INTEGER      NOT NULL DEFAULT 100,
    created_at       TIMESTAMPTZ  NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- Where securities.name came from: 'bhavcopy' (exchange instrument name, set
-- by the nightly sync for every traded NSE/BSE stock), 'nse_list' (NSE's
-- company list, set by classify), 'manual' (never overwritten). NULL = the
-- name a holding brought in, which either job may replace.
ALTER TABLE securities ADD COLUMN IF NOT EXISTS name_source VARCHAR(20);

CREATE UNIQUE INDEX IF NOT EXISTS uq_mf_amcs_name ON mf_amcs (lower(name));

CREATE TABLE IF NOT EXISTS mf_schemes (
    isin        VARCHAR(12)  PRIMARY KEY,
    amfi_code   VARCHAR(10),
    name        VARCHAR(255),
    amc         VARCHAR(200),
    nav_date    DATE,
    updated_at  TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- Optional hints for the largest houses (names as AMFI lists them).
-- Patterns are anchored: AMFI AMC names and scheme names start with the brand.
-- \M is a word end, so '^quant\M' does not match Quantum.
INSERT INTO mf_amcs (id, name, name_pattern, domain, sort_order) VALUES
    ('hdfc',            'HDFC Mutual Fund',                 '^hdfc\M',                        'hdfcfund.com',               10),
    ('nippon',          'Nippon India Mutual Fund',         '^(nippon|reliance)\M',           'nipponindiaim.com',          10),
    ('mirae',           'Mirae Asset Mutual Fund',          '^mirae\M',                       'miraeassetmf.co.in',         10),
    ('canara-robeco',   'Canara Robeco Mutual Fund',        '^canara robeco\M',               'canararobeco.com',           10),
    ('sbi',             'SBI Mutual Fund',                  '^sbi\M',                         'sbimf.com',                  10),
    ('icici',           'ICICI Prudential Mutual Fund',     '^icici\M',                       'icicipruamc.com',            10),
    ('axis',            'Axis Mutual Fund',                 '^axis\M',                        'axismf.com',                 10),
    ('kotak',           'Kotak Mahindra Mutual Fund',       '^kotak\M',                       'kotakmf.com',                10),
    ('aditya-birla',    'Aditya Birla Sun Life Mutual Fund','^aditya birla\M',                'adityabirlacapital.com',     10),
    ('uti',             'UTI Mutual Fund',                  '^uti\M',                         'utimf.com',                  10),
    ('dsp',             'DSP Mutual Fund',                  '^dsp\M',                         'dspim.com',                  10),
    ('franklin',        'Franklin Templeton Mutual Fund',   '^franklin\M',                    'franklintempletonindia.com', 10),
    ('ppfas',           'PPFAS Mutual Fund',                '^(parag parikh|ppfas)\M',        'ppfas.com',                  10),
    ('tata',            'Tata Mutual Fund',                 '^tata\M',                        'tatamutualfund.com',         10),
    ('motilal',         'Motilal Oswal Mutual Fund',        '^motilal\M',                     'motilaloswalmf.com',         10),
    ('quant',           'Quant Mutual Fund',                '^quant\M',                       'quantmutual.com',            10),
    ('quantum',         'Quantum Mutual Fund',              '^quantum\M',                     'quantumamc.com',             10),
    ('edelweiss',       'Edelweiss Mutual Fund',            '^edelweiss\M',                   'edelweissmf.com',            10),
    ('invesco',         'Invesco Mutual Fund',              '^invesco\M',                     'invescomutualfund.com',      10),
    ('hsbc',            'HSBC Mutual Fund',                 '^(hsbc|l ?& ?t)\M',              'hsbc.co.in',                 10),
    ('bandhan',         'Bandhan Mutual Fund',              '^(bandhan|idfc)\M',              'bandhanmutual.com',          10),
    ('sundaram',        'Sundaram Mutual Fund',             '^sundaram\M',                    'sundarammutual.com',         10),
    ('pgim',            'PGIM India Mutual Fund',           '^pgim\M',                        'pgimindiamf.com',            10),
    ('union',           'Union Mutual Fund',                '^union\M',                       'unionmf.com',                10),
    ('baroda-bnp',      'Baroda BNP Paribas Mutual Fund',   '^baroda\M',                      'barodabnpparibasmf.in',      10),
    ('lic',             'LIC Mutual Fund',                  '^lic\M',                         'licmf.com',                  10),
    ('mahindra',        'Mahindra Manulife Mutual Fund',    '^mahindra\M',                    'mahindramanulife.com',       10),
    ('whiteoak',        'WhiteOak Capital Mutual Fund',     '^white ?oak\M',                  'whiteoakamc.com',            10),
    ('navi',            'Navi Mutual Fund',                 '^navi\M',                        'navi.com',                   10),
    ('jm',              'JM Financial Mutual Fund',         '^jm\M',                          'jmfinancialmf.com',          10)
ON CONFLICT DO NOTHING;

-- CAS scheme names carry an RTA scheme code: "ACG1G - HDFC Flexi Cap Fund".
UPDATE holdings
   SET company_name = regexp_replace(company_name, '^[A-Z0-9]{2,10}\s+-\s+', ''),
       updated_at = now()
 WHERE broker_source = 'cas'
   AND product = 'MF'
   AND company_name ~ '^[A-Z0-9]{2,10}\s+-\s+';

-- Link CAS equities to an existing securities row (the nightly sync does the
-- same on weekdays; a CAS re-import used to drop the link until then).
UPDATE holdings h
   SET security_id = s.id
  FROM securities s
 WHERE h.broker_source = 'cas'
   AND h.product = 'EQ'
   AND h.security_id IS NULL
   AND h.isin IS NOT NULL
   AND s.isin = h.isin;

-- Indian stocks Logo.dev missed get one more try now that the job also
-- looks them up by company name.
UPDATE securities
   SET logo_checked_at = NULL
 WHERE market = 'IN'
   AND logo_url IS NULL
   AND COALESCE(logo_source, '') <> 'manual'
   AND logo_checked_at IS NOT NULL;

COMMIT;
