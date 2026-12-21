-- =============================================================================
-- Migration 018: logos for Indian mutual funds, and CAS name/link cleanup.
--
-- Mutual funds have no ticker, so Logo.dev can't find them as securities and
-- the market-data sync never creates a securities row for MF:<amfi> holdings.
-- A fund shows its AMC's logo instead (HDFC, Nippon India, Mirae Asset...):
--
--   mf_amcs  one row per fund house. name_pattern (case-insensitive POSIX
--            regex) is matched against the AMFI AMC name and the scheme name.
--            The market-data `logos` job looks `domain` up on Logo.dev, like
--            institutions (migration 016). Adding an AMC is an INSERT here.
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
--   DROP TABLE IF EXISTS mf_amcs;
--   (name cleanup and security links are not reverted; the next CAS import
--    rebuilds those holdings anyway)
-- =============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS mf_amcs (
    id               VARCHAR(40)  PRIMARY KEY CHECK (id ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
    name             VARCHAR(120) NOT NULL,
    name_pattern     TEXT         NOT NULL,
    domain           VARCHAR(120),
    logo_url         TEXT         CHECK (logo_url IS NULL OR logo_url LIKE 'https://%'),
    logo_source      VARCHAR(20),
    logo_etag        VARCHAR(200),
    logo_checked_at  TIMESTAMPTZ,
    sort_order       INTEGER      NOT NULL DEFAULT 100,
    created_at       TIMESTAMPTZ  NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ  NOT NULL DEFAULT now()
);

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
ON CONFLICT (id) DO NOTHING;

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
