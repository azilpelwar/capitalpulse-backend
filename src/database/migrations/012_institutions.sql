-- =============================================================================
-- Migration 012: institutions, the list behind "Add connection".
--
-- One row per bank, card or broker a user can pick. The web app reads it from
-- GET /connections/catalog; the Gmail sync reads the gmail_* columns. Adding a
-- bank, an alias, a statement how-to or a Gmail sender is an INSERT/UPDATE here,
-- with no deploy. docs/INSTITUTIONS.md.
--
-- What still needs code:
--   gmail_parser   names a rule-based parser in src/agent/spending/gmail/parsers.ts
--                  (rbc_v1, mbna_v1, sbi_v1). A bank with senders but no parser
--                  (NULL) is still searched; its emails go to the review list.
--                  A new email format needs a new parser.
--   statement_profile  names a built-in CSV reader in the web app (rbc, mbna,
--                  pcf). NULL is fine: the column-mapping screen handles any
--                  CSV and remembers the mapping.
--
-- Idempotent: safe to run twice. Seed rows use ON CONFLICT DO NOTHING, so a
-- re-run never overwrites edits made on the live database.
--
-- Also in this migration (Gmail review list, docs/GMAIL.md):
--   bank_transactions.spend_kind  + 'transfer' and 'income'
--   bank_transactions.paired_with  the other half of a card payment or an
--                                 own-account transfer (both left out of spend)
--   gmail_messages.parse_revision  emails in review from an older parser
--                                 revision are fetched and parsed again
--   gmail_review_rules            "ignore emails like this" per user
--
-- Manual rollback (dev only, after owner approval):
--   DROP TABLE IF EXISTS gmail_review_rules;
--   ALTER TABLE gmail_messages DROP COLUMN IF EXISTS parse_revision;
--   ALTER TABLE bank_transactions DROP COLUMN IF EXISTS paired_with;
--   (spend_kind: UPDATE rows with 'transfer'/'income' to 'other', then restore
--    the 007 CHECK constraint)
--   DROP TABLE IF EXISTS institutions;
-- =============================================================================

CREATE TABLE IF NOT EXISTS institutions (
    id                  VARCHAR(40) PRIMARY KEY CHECK (id ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
    name                VARCHAR(120) NOT NULL,
    group_key           VARCHAR(20) NOT NULL CHECK (group_key IN ('ca-banks', 'in-banks', 'brokers')),
    connect_method      VARCHAR(30) NOT NULL
                        CHECK (connect_method IN ('plaid-investments', 'plaid-spending', 'alerts', 'kite')),
    country             CHAR(2) NOT NULL DEFAULT 'CA' CHECK (country IN ('CA', 'IN', 'US')),
    currency            CHAR(3) NOT NULL DEFAULT 'CAD',
    aliases             TEXT[] NOT NULL DEFAULT '{}',
    hint                VARCHAR(200),
    investment_fallback VARCHAR(20) CHECK (investment_fallback IS NULL OR investment_fallback IN ('questrade')),
    statement_profile   VARCHAR(20),
    statement_steps     TEXT[] NOT NULL DEFAULT '{}',
    statement_note      VARCHAR(300),
    gmail_senders       TEXT[] NOT NULL DEFAULT '{}',
    gmail_parser        VARCHAR(20),
    -- Subject phrases (case-insensitive, plain text, not regex) that mark this
    -- bank's non-transaction mail (OTP, KYC, maintenance...). Matching emails
    -- are ignored instead of going to the review list. Edit with no deploy.
    gmail_ignore_subjects TEXT[] NOT NULL DEFAULT '{}',
    sort_order          INTEGER NOT NULL DEFAULT 100,
    enabled             BOOLEAN NOT NULL DEFAULT true,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_institutions_enabled ON institutions (enabled, group_key, sort_order);
ALTER TABLE institutions ADD COLUMN IF NOT EXISTS gmail_ignore_subjects TEXT[] NOT NULL DEFAULT '{}';

INSERT INTO institutions
    (id, name, group_key, connect_method, country, currency, aliases, hint, investment_fallback,
     statement_profile, statement_steps, statement_note, gmail_senders, gmail_parser, sort_order)
VALUES
    ('rbc', 'RBC Royal Bank', 'ca-banks', 'plaid-spending', 'CA', 'CAD',
     ARRAY['royal bank', 'rbc visa', 'avion'], NULL, NULL, 'rbc',
     ARRAY['Sign in to RBC Online Banking on a computer (the mobile app has no download).',
           'Open the account or credit card.',
           'Select Download above the transactions list.',
           'Choose CSV, pick the date range, and select Continue.'],
     'RBC downloads only reach back a few months. For older history, upload your monthly e-statement PDFs.',
     ARRAY['rbcroyalbankalerts@alerts.rbc.com'], 'rbc_v1', 10),
    ('mbna', 'MBNA', 'ca-banks', 'plaid-spending', 'CA', 'CAD',
     ARRAY['mbna mastercard', 'amazon mastercard', 'amazon.ca rewards'], NULL, NULL, 'mbna',
     ARRAY['Sign in to MBNA online banking on a computer.',
           'Open your credit card and go to its transactions or statements.',
           'Choose the download option and pick CSV.'],
     'We couldn''t confirm MBNA''s exact menu names; look for Download next to the transactions or on a statement.',
     ARRAY['noreply@mbna.ca'], 'mbna_v1', 20),
    ('pcf', 'PC Financial', 'ca-banks', 'plaid-spending', 'CA', 'CAD',
     ARRAY['pc mastercard', 'president', 'loblaw', 'pc optimum'], NULL, NULL, 'pcf',
     ARRAY['Sign in at pcfinancial.ca on a computer.',
           'Select Transactions.',
           'Select Export CSV. The file has about the last year of transactions.'],
     'Older history: upload PDF statements.',
     '{}', NULL, 30),
    ('td', 'TD Canada Trust', 'ca-banks', 'plaid-spending', 'CA', 'CAD', ARRAY['td bank', 'toronto dominion'], NULL, NULL, NULL, '{}', NULL, '{}', NULL, 40),
    ('scotia', 'Scotiabank', 'ca-banks', 'plaid-spending', 'CA', 'CAD', ARRAY['bank of nova scotia'], NULL, NULL, NULL, '{}', NULL, '{}', NULL, 50),
    ('bmo', 'BMO', 'ca-banks', 'plaid-spending', 'CA', 'CAD', ARRAY['bank of montreal'], NULL, NULL, NULL, '{}', NULL, '{}', NULL, 60),
    ('cibc', 'CIBC', 'ca-banks', 'plaid-spending', 'CA', 'CAD', '{}', NULL, NULL, NULL, '{}', NULL, '{}', NULL, 70),
    ('tangerine', 'Tangerine', 'ca-banks', 'plaid-spending', 'CA', 'CAD', '{}', NULL, NULL, NULL, '{}', NULL, '{}', NULL, 80),
    ('simplii', 'Simplii Financial', 'ca-banks', 'plaid-spending', 'CA', 'CAD', '{}', NULL, NULL, NULL, '{}', NULL, '{}', NULL, 90),
    ('amex-ca', 'American Express', 'ca-banks', 'plaid-spending', 'CA', 'CAD', ARRAY['amex'], NULL, NULL, NULL, '{}', NULL, '{}', NULL, 100),
    ('ctfs', 'Canadian Tire Triangle', 'ca-banks', 'plaid-spending', 'CA', 'CAD', ARRAY['triangle', 'canadian tire'], NULL, NULL, NULL, '{}', NULL, '{}', NULL, 110),
    ('eq', 'EQ Bank', 'ca-banks', 'plaid-spending', 'CA', 'CAD', '{}', NULL, NULL, NULL, '{}', NULL, '{}', NULL, 120),
    ('desjardins', 'Desjardins', 'ca-banks', 'plaid-spending', 'CA', 'CAD', '{}', NULL, NULL, NULL, '{}', NULL, '{}', NULL, 130),
    ('ws-cash', 'Wealthsimple Cash / chequing', 'ca-banks', 'plaid-spending', 'CA', 'CAD', ARRAY['wealthsimple chequing'], NULL, NULL, NULL, '{}', NULL, '{}', NULL, 140),

    ('sbi', 'State Bank of India (SBI)', 'in-banks', 'alerts', 'IN', 'INR', ARRAY['sbi', 'state bank'], NULL, NULL, NULL, '{}', NULL,
     ARRAY['cbsalerts.sbi@alerts.sbi.bank.in', 'neftinfo.itps@alerts.sbi.bank.in'], 'sbi_v1', 200),
    ('hdfc', 'HDFC Bank', 'in-banks', 'alerts', 'IN', 'INR', '{}', NULL, NULL, NULL, '{}', NULL,
     ARRAY['alerts@hdfcbank.bank.in', 'alerts@hdfcbank.net'], 'hdfc_v1', 210),
    ('icici', 'ICICI Bank', 'in-banks', 'alerts', 'IN', 'INR', '{}', NULL, NULL, NULL, '{}', NULL,
     ARRAY['alerts@icici.bank.in', 'alerts@icicibank.com'], NULL, 220),
    ('axis', 'Axis Bank', 'in-banks', 'alerts', 'IN', 'INR', '{}', NULL, NULL, NULL, '{}', NULL,
     ARRAY['alerts@axis.bank.in', 'alerts@axisbank.com'], 'axis_v1', 230),
    ('kotak', 'Kotak Mahindra Bank', 'in-banks', 'alerts', 'IN', 'INR', ARRAY['kotak'], NULL, NULL, NULL, '{}', NULL, '{}', NULL, 240),

    ('wealthsimple', 'Wealthsimple', 'brokers', 'plaid-investments', 'CA', 'CAD', ARRAY['ws', 'tfsa', 'rrsp', 'fhsa'], NULL, NULL, NULL, '{}', NULL, '{}', NULL, 300),
    ('questrade', 'Questrade', 'brokers', 'plaid-investments', 'CA', 'CAD', '{}', NULL, 'questrade', NULL, '{}', NULL, '{}', NULL, 310),
    ('zerodha', 'Zerodha', 'brokers', 'kite', 'IN', 'INR', ARRAY['kite', 'india stocks'], 'You''ll sign in on Zerodha''s Kite page.', NULL, NULL, '{}', NULL, '{}', NULL, 320),
    ('rbc-di', 'RBC Direct Investing', 'brokers', 'plaid-investments', 'CA', 'CAD', '{}', NULL, NULL, NULL, '{}', NULL, '{}', NULL, 330),
    ('td-di', 'TD Direct Investing', 'brokers', 'plaid-investments', 'CA', 'CAD', ARRAY['td webbroker', 'webbroker'], NULL, NULL, NULL, '{}', NULL, '{}', NULL, 340),
    ('ibkr', 'Interactive Brokers', 'brokers', 'plaid-investments', 'CA', 'CAD', ARRAY['ibkr'], NULL, NULL, NULL, '{}', NULL, '{}', NULL, 350),
    ('nbdb', 'National Bank Direct Brokerage', 'brokers', 'plaid-investments', 'CA', 'CAD', ARRAY['nbdb'], NULL, NULL, NULL, '{}', NULL, '{}', NULL, 360),
    ('scotia-itrade', 'Scotia iTRADE', 'brokers', 'plaid-investments', 'CA', 'CAD', ARRAY['itrade'], NULL, NULL, NULL, '{}', NULL, '{}', NULL, 370),
    ('cibc-io', 'CIBC Investor’s Edge', 'brokers', 'plaid-investments', 'CA', 'CAD', ARRAY['investors edge'], NULL, NULL, NULL, '{}', NULL, '{}', NULL, 380),
    ('bmo-io', 'BMO InvestorLine', 'brokers', 'plaid-investments', 'CA', 'CAD', ARRAY['investorline'], NULL, NULL, NULL, '{}', NULL, '{}', NULL, 390),
    ('us-broker', 'Fidelity, Schwab, Robinhood and other US brokers', 'brokers', 'plaid-investments', 'US', 'USD',
     ARRAY['fidelity', 'schwab', 'robinhood', 'vanguard', 'etrade', 'e*trade'], NULL, NULL, NULL, '{}', NULL, '{}', NULL, 400)
ON CONFLICT (id) DO NOTHING;

-- Parsers added after the first seed (no-op when the row was edited by hand).
UPDATE institutions SET gmail_parser = 'axis_v1' WHERE id = 'axis' AND gmail_parser IS NULL;
UPDATE institutions SET gmail_parser = 'hdfc_v1' WHERE id = 'hdfc' AND gmail_parser IS NULL;

-- Non-transaction subjects seen in real Axis / HDFC / RBC inboxes. Only filled
-- while the column is empty, so later edits on the live table are kept.
UPDATE institutions SET gmail_ignore_subjects = ARRAY[
    'otp', 'ckyc', 'kyc', 'scheduled maintenance', 'applicable charges', 'whatsapp',
    'ready for apple pay', 'dispatched', 'delivered', 'query reference', 'account status',
    'notification from axis bank', 'login', 'password', 'mpin', 'e-statement'
] WHERE id = 'axis' AND gmail_ignore_subjects = '{}';
UPDATE institutions SET gmail_ignore_subjects = ARRAY[
    'account update', 'login pin', 'validate your email', 'otp', 'kyc', 'netbanking',
    'smart statement', 'e-statement', 'password'
] WHERE id = 'hdfc' AND gmail_ignore_subjects = '{}';
UPDATE institutions SET gmail_ignore_subjects = ARRAY[
    'low balance', 'balance alert', 'password', 'sign-in', 'sign in', 'profile'
] WHERE id = 'rbc' AND gmail_ignore_subjects = '{}';

-- ---------------------------------------------------------------------------
-- spend_kind: add 'transfer' and 'income'
-- ---------------------------------------------------------------------------
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conname = 'chk_bank_transactions_spend_kind'
           AND pg_get_constraintdef(oid) LIKE '%income%'
    ) THEN
        ALTER TABLE bank_transactions DROP CONSTRAINT IF EXISTS chk_bank_transactions_spend_kind;
        ALTER TABLE bank_transactions
            ADD CONSTRAINT chk_bank_transactions_spend_kind
            CHECK (spend_kind IS NULL OR spend_kind IN
                   ('purchase', 'refund', 'payment', 'other', 'transfer', 'income'));
    END IF;
END
$$;

ALTER TABLE bank_transactions ADD COLUMN IF NOT EXISTS paired_with VARCHAR(50);

-- ---------------------------------------------------------------------------
-- gmail_messages.parse_revision, gmail_review_rules
-- ---------------------------------------------------------------------------
ALTER TABLE gmail_messages ADD COLUMN IF NOT EXISTS parse_revision SMALLINT NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS gmail_review_rules (
    id           BIGSERIAL    PRIMARY KEY,
    user_id      VARCHAR(255) NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    sender       VARCHAR(254) NOT NULL,
    -- parsers.subjectKey(): lower-cased subject with numbers replaced by '#'
    subject_key  VARCHAR(200) NOT NULL,
    action       VARCHAR(10)  NOT NULL DEFAULT 'ignore' CHECK (action IN ('ignore')),
    created_at   TIMESTAMPTZ  NOT NULL DEFAULT now(),
    UNIQUE (user_id, sender, subject_key)
);
