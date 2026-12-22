-- =============================================================================
-- Migration 030: statement import batches and account kinds
-- =============================================================================
-- Adds:
--   account_kinds            reference data: the kinds of account a statement
--                            can belong to (chequing, mortgage, ...), the words
--                            that name each on a statement, and how it counts
--                            (treatment). A new kind is a new row here.
--   statement_imports        one import: any number of files dropped together,
--                            previewed, applied, and undoable as a whole
--   statement_import_files   each file of an import and how reading it went
--   statement_import_parts   each account found in a file: what was detected,
--                            the period it covers, and (until the import is
--                            applied or 7 days pass) its rows
--   bank_transactions      + import_id (the import that added the row)
--   cas_imports            + dismissed_at (a failed India statement the user
--                            cleared from the list; the row stays so the same
--                            email is not fetched again)
--
-- bank_accounts.account_type keeps holding the kind. It was only ever
-- 'checking', 'savings' or 'credit_card'; it can now be any account_kinds.kind.
--
-- Idempotent: safe to run twice. Apply BEFORE deploying the backend that uses it.
--
-- Manual rollback (dev only, after owner approval):
--   ALTER TABLE bank_transactions DROP COLUMN IF EXISTS import_id;
--   ALTER TABLE cas_imports DROP COLUMN IF EXISTS dismissed_at;
--   DROP TABLE IF EXISTS statement_import_parts;
--   DROP TABLE IF EXISTS statement_import_files;
--   DROP TABLE IF EXISTS statement_imports;
--   DROP TABLE IF EXISTS account_kinds;
-- =============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS account_kinds (
    kind        VARCHAR(40)  PRIMARY KEY,
    label       VARCHAR(80)  NOT NULL,
    treatment   VARCHAR(20)  NOT NULL,
    keywords    TEXT[]       NOT NULL DEFAULT '{}',
    sort_order  INTEGER      NOT NULL DEFAULT 100,
    is_active   BOOLEAN      NOT NULL DEFAULT true,
    CONSTRAINT chk_account_kinds_treatment
        CHECK (treatment IN ('bank', 'card', 'credit_line', 'loan', 'investment', 'none'))
);

-- Same list as BUILT_IN_KINDS in src/agent/spending/accountKinds.ts.
INSERT INTO account_kinds (kind, label, treatment, keywords, sort_order) VALUES
    ('checking',       'Chequing',               'bank',        ARRAY['chequing', 'checking', 'current account', 'everyday account'], 10),
    ('savings',        'Savings',                'bank',        ARRAY['savings', 'saving'], 20),
    ('credit_card',    'Credit card',            'card',        ARRAY['credit card', 'visa', 'mastercard', 'amex', 'american express', 'store card', 'charge card'], 30),
    ('line_of_credit', 'Line of credit',         'credit_line', ARRAY['line of credit', 'credit line', 'home equity', 'heloc', 'overdraft protection'], 40),
    ('prepaid',        'Prepaid card or wallet', 'bank',        ARRAY['prepaid', 'wallet', 'paypal'], 50),
    ('mortgage',       'Mortgage',               'loan',        ARRAY['mortgage'], 60),
    ('loan',           'Loan',                   'loan',        ARRAY['loan', 'auto finance', 'car finance', 'lease'], 70),
    ('bnpl',           'Buy now, pay later',     'loan',        ARRAY['pay later', 'instalment plan', 'installment plan', 'pay in 4'], 80),
    ('investment',     'Investment',             'investment',  ARRAY['investment', 'investing', 'brokerage', 'securities', 'mutual fund', 'self-directed', 'demat', 'portfolio', 'tfsa', 'tax free savings', 'rrsp', 'retirement savings', 'rrif', 'resp', 'education savings', 'fhsa', 'first home savings', 'gic', 'term deposit', 'retirement', 'pension', '401k', 'ira', 'isa'], 90),
    ('not_statement',  'Not a statement',        'none',        ARRAY['payslip', 'pay stub', 'pay statement', 'tax slip', 'receipt', 'invoice'], 100)
ON CONFLICT (kind) DO NOTHING;

CREATE TABLE IF NOT EXISTS statement_imports (
    id          UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     VARCHAR(255) NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    status      VARCHAR(12)  NOT NULL DEFAULT 'draft',
    -- What the import would do (preview) and did (result); see imports.ts.
    preview     JSONB,
    result      JSONB,
    -- What applying it changed on rows it did not add, so undo can put it back.
    changes     JSONB,
    error_code  VARCHAR(40),
    created_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
    applied_at  TIMESTAMPTZ,
    undone_at   TIMESTAMPTZ,
    CONSTRAINT chk_statement_imports_status
        CHECK (status IN ('draft', 'previewing', 'ready', 'applying', 'applied', 'undone'))
);

CREATE INDEX IF NOT EXISTS idx_statement_imports_user ON statement_imports (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS statement_import_files (
    id          UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
    import_id   UUID         NOT NULL REFERENCES statement_imports(id) ON DELETE CASCADE,
    user_id     VARCHAR(255) NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    file_name   VARCHAR(200) NOT NULL DEFAULT '',
    format      VARCHAR(4)   NOT NULL,
    status      VARCHAR(10)  NOT NULL DEFAULT 'queued',
    error_code  VARCHAR(40),
    -- Cleared as soon as the file has been read.
    pdf         BYTEA,
    -- A queued PDF that may not be read yet (a usage limit): when it may be tried again.
    paused_until TIMESTAMPTZ,
    created_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
    CONSTRAINT chk_statement_import_files_format CHECK (format IN ('csv', 'pdf')),
    CONSTRAINT chk_statement_import_files_status CHECK (status IN ('queued', 'reading', 'read', 'error'))
);

CREATE INDEX IF NOT EXISTS idx_statement_import_files_import ON statement_import_files (import_id);

CREATE TABLE IF NOT EXISTS statement_import_parts (
    id                 UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
    import_id          UUID          NOT NULL REFERENCES statement_imports(id) ON DELETE CASCADE,
    file_id            UUID          NOT NULL REFERENCES statement_import_files(id) ON DELETE CASCADE,
    user_id            VARCHAR(255)  NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    bank_name          VARCHAR(100),
    kind               VARCHAR(40),
    -- Who settled the kind: 'file' (the statement says so), 'remembered' (the
    -- account was imported before), 'user'. NULL: not settled, so it is asked.
    kind_source        VARCHAR(12),
    kind_suggestion    VARCHAR(40),
    last4              VARCHAR(4),
    currency           VARCHAR(3),
    period_from        DATE          NOT NULL,
    period_to          DATE          NOT NULL,
    -- True when the statement printed its period; false when it is the first and last row.
    period_printed     BOOLEAN       NOT NULL DEFAULT false,
    balance_check      VARCHAR(10),
    balance_difference NUMERIC(15, 2),
    row_count          INTEGER       NOT NULL DEFAULT 0,
    rows               JSONB,
    -- An existing account the user chose; otherwise matched or created on apply.
    target_account_id  VARCHAR(50),
    -- The account the rows went to once applied.
    account_id         VARCHAR(50),
    skipped            BOOLEAN       NOT NULL DEFAULT false,
    created_at         TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_statement_import_parts_import ON statement_import_parts (import_id);
CREATE INDEX IF NOT EXISTS idx_statement_import_parts_account ON statement_import_parts (user_id, account_id);

ALTER TABLE cas_imports ADD COLUMN IF NOT EXISTS dismissed_at TIMESTAMPTZ;

ALTER TABLE bank_transactions ADD COLUMN IF NOT EXISTS import_id UUID;
CREATE INDEX IF NOT EXISTS idx_bank_transactions_import
    ON bank_transactions (user_id, import_id) WHERE import_id IS NOT NULL;

COMMIT;
