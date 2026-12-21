-- =============================================================================
-- Migration 015: India CAS (Consolidated Account Statement) import.
-- docs/INDIA_CAS.md.
--
-- One PAN per CapitalPulse user. Statements come from the user's Gmail
-- (CDSL / NSDL / CAMS / KFintech senders) or an upload, are parsed by the
-- casParser Lambda (casparser, no model), and only that PAN's data is kept.
--
--   india_identities      PAN (+ optional DOB, CAMS password), AES-256-GCM
--                         encrypted by the app (src/shared/token-crypto.js)
--   cas_imports           one row per statement looked at; upload PDFs are
--                         cleared as soon as they are processed
--   india_demat_accounts  each demat account (and the "Mutual Fund Folios"
--                         section) found, and whether a broker connection
--                         (Kite) already covers it
--   cas_positions         positions per import (history + rebuilding holdings)
--   mf_folios             latest units per folio + scheme (any source)
--   mf_transactions       folio transactions from CAMS / KFintech detailed CAS
--   holdings            + rows with broker_source = 'cas'
--
-- Idempotent: safe to run twice.
--
-- Manual rollback (dev only, after owner approval):
--   DELETE FROM holdings WHERE broker_source = 'cas';
--   DROP TABLE IF EXISTS mf_transactions;
--   DROP TABLE IF EXISTS mf_folios;
--   DROP TABLE IF EXISTS cas_positions;
--   DROP TABLE IF EXISTS india_demat_accounts;
--   DROP TABLE IF EXISTS cas_imports;
--   DROP TABLE IF EXISTS india_identities;
-- =============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS india_identities (
    user_id                  VARCHAR(255) PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
    pan_encrypted            TEXT         NOT NULL,
    pan_last4                CHAR(4)      NOT NULL,
    dob_encrypted            TEXT,
    cams_password_encrypted  TEXT,
    holds                    VARCHAR(10)  NOT NULL DEFAULT 'unknown',
    gmail_backfill_done      BOOLEAN      NOT NULL DEFAULT false,
    created_at               TIMESTAMPTZ  NOT NULL DEFAULT now(),
    updated_at               TIMESTAMPTZ  NOT NULL DEFAULT now(),
    CONSTRAINT chk_india_identities_holds CHECK (holds IN ('mf', 'demat', 'both', 'unknown'))
);

CREATE TABLE IF NOT EXISTS cas_imports (
    id                      UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id                 VARCHAR(255) NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    source                  VARCHAR(10)  NOT NULL,
    gmail_message_id        VARCHAR(64),
    file_hash               CHAR(64),
    file_name               VARCHAR(200),
    sender                  VARCHAR(254),
    received_at             TIMESTAMPTZ,
    issuer                  VARCHAR(10),
    cas_type                VARCHAR(10),
    period_from             DATE,
    period_to               DATE,
    status                  VARCHAR(16)  NOT NULL DEFAULT 'queued',
    error_code              VARCHAR(40),
    password_used           VARCHAR(10),
    warnings                INTEGER      NOT NULL DEFAULT 0,
    accounts_count          INTEGER      NOT NULL DEFAULT 0,
    positions_count         INTEGER      NOT NULL DEFAULT 0,
    skipped_other_investor  INTEGER      NOT NULL DEFAULT 0,
    pdf                     BYTEA,
    upload_password_encrypted TEXT,
    created_at              TIMESTAMPTZ  NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ  NOT NULL DEFAULT now(),
    CONSTRAINT chk_cas_imports_source CHECK (source IN ('gmail', 'upload')),
    CONSTRAINT chk_cas_imports_status CHECK (status IN (
        'queued', 'running', 'imported', 'history', 'not_mine', 'wrong_password', 'not_cas', 'failed'))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_cas_imports_gmail
    ON cas_imports (user_id, gmail_message_id) WHERE gmail_message_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_cas_imports_file
    ON cas_imports (user_id, file_hash) WHERE file_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cas_imports_user ON cas_imports (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS india_demat_accounts (
    id                   SERIAL       PRIMARY KEY,
    user_id              VARCHAR(255) NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    account_key          VARCHAR(40)  NOT NULL,
    kind                 VARCHAR(10)  NOT NULL,
    depository           VARCHAR(20),
    dp_id                VARCHAR(16),
    client_id            VARCHAR(16),
    broker_name          VARCHAR(200),
    covered_by           VARCHAR(10)  NOT NULL DEFAULT 'pending',
    suggested            VARCHAR(10),
    last_statement_date  DATE,
    last_import_id       UUID REFERENCES cas_imports(id) ON DELETE SET NULL,
    created_at           TIMESTAMPTZ  NOT NULL DEFAULT now(),
    updated_at           TIMESTAMPTZ  NOT NULL DEFAULT now(),
    CONSTRAINT uq_india_demat_accounts UNIQUE (user_id, account_key),
    CONSTRAINT chk_india_demat_accounts_kind CHECK (kind IN ('demat', 'mf_folios')),
    CONSTRAINT chk_india_demat_accounts_covered CHECK (covered_by IN ('cas', 'kite', 'pending'))
);

CREATE TABLE IF NOT EXISTS cas_positions (
    id            BIGSERIAL     PRIMARY KEY,
    import_id     UUID          NOT NULL REFERENCES cas_imports(id) ON DELETE CASCADE,
    user_id       VARCHAR(255)  NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    account_key   VARCHAR(40)   NOT NULL,
    as_of         DATE          NOT NULL,
    kind          VARCHAR(6)    NOT NULL,
    isin          VARCHAR(12),
    name          VARCHAR(300),
    symbol        VARCHAR(50),
    exchange      VARCHAR(10),
    amfi_code     VARCHAR(10),
    folio         VARCHAR(40),
    units         NUMERIC(24, 6) NOT NULL,
    price         NUMERIC(18, 6),
    value         NUMERIC(18, 2),
    cost          NUMERIC(18, 2),
    CONSTRAINT chk_cas_positions_kind CHECK (kind IN ('EQ', 'MF', 'BOND'))
);

CREATE INDEX IF NOT EXISTS idx_cas_positions_import ON cas_positions (import_id, account_key);
CREATE INDEX IF NOT EXISTS idx_cas_positions_user_date ON cas_positions (user_id, as_of);

CREATE TABLE IF NOT EXISTS mf_folios (
    user_id      VARCHAR(255)  NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    folio        VARCHAR(40)   NOT NULL,
    isin         VARCHAR(12)   NOT NULL,
    amc          VARCHAR(200),
    scheme       VARCHAR(300),
    amfi_code    VARCHAR(10),
    units        NUMERIC(24, 6) NOT NULL,
    nav          NUMERIC(18, 6),
    nav_date     DATE,
    cost         NUMERIC(18, 2),
    value        NUMERIC(18, 2),
    as_of        DATE          NOT NULL,
    import_id    UUID REFERENCES cas_imports(id) ON DELETE SET NULL,
    updated_at   TIMESTAMPTZ   NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, folio, isin)
);

CREATE TABLE IF NOT EXISTS mf_transactions (
    id           BIGSERIAL     PRIMARY KEY,
    user_id      VARCHAR(255)  NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    folio        VARCHAR(40)   NOT NULL,
    isin         VARCHAR(12)   NOT NULL,
    txn_date     DATE          NOT NULL,
    txn_type     VARCHAR(24)   NOT NULL,
    description  VARCHAR(300),
    amount       NUMERIC(18, 2),
    units        NUMERIC(24, 6),
    nav          NUMERIC(18, 6),
    balance      NUMERIC(24, 6),
    import_id    UUID REFERENCES cas_imports(id) ON DELETE SET NULL
);

-- The same transaction arrives again in every later detailed CAS.
CREATE UNIQUE INDEX IF NOT EXISTS uq_mf_transactions
    ON mf_transactions (user_id, folio, isin, txn_date, txn_type,
                        COALESCE(units, 0), COALESCE(amount, 0), COALESCE(balance, 0));

CREATE INDEX IF NOT EXISTS idx_holdings_user_source_account
    ON holdings (user_id, broker_source, broker_account_id);

COMMIT;
