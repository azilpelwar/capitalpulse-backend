-- =============================================================================
-- Migration 009: Plaid investment transactions (real net worth history).
--
-- Purpose: store up to 24 months of buys, sells, dividends, contributions,
-- withdrawals and fees from Plaid Investments, so net worth history can be
-- rebuilt from what was actually held on each day instead of assuming today's
-- holdings were held all year.
--
--   investment_transactions   one row per Plaid investment transaction
--   plaid_items               + investment_tx_since, investment_tx_synced_at
--
-- quantity follows Plaid: positive for buys and transfers in, negative for
-- sells and transfers out. symbol is stored exactly as the holdings sync
-- stores it for the same account, so a transaction joins its holding on
-- (plaid_account_id, symbol). security_id is filled by the nightly
-- market-data sync (also for positions that were sold since).
--
-- investment_tx_since is the earliest transaction date Plaid returned for the
-- item. History on or after it is rebuilt from transactions; before it, it is
-- still an estimate.
--
-- Additive only. Idempotent: safe to run twice.
--
-- Manual rollback (dev only, after owner approval):
--   DROP TABLE IF EXISTS investment_transactions;
--   ALTER TABLE plaid_items
--     DROP COLUMN IF EXISTS investment_tx_since,
--     DROP COLUMN IF EXISTS investment_tx_synced_at;
-- =============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS investment_transactions (
    id                BIGSERIAL     PRIMARY KEY,
    user_id           VARCHAR(255)  NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    plaid_item_id     INTEGER       NOT NULL REFERENCES plaid_items(id) ON DELETE CASCADE,
    plaid_account_id  INTEGER       NOT NULL REFERENCES plaid_accounts(id) ON DELETE CASCADE,
    external_id       TEXT          NOT NULL,
    trade_date        DATE          NOT NULL,
    type              VARCHAR(20)   NOT NULL,
    subtype           VARCHAR(40),
    name              TEXT,
    symbol            VARCHAR(50),
    security_name     TEXT,
    isin              VARCHAR(50),
    currency          VARCHAR(3),
    quantity          NUMERIC(24, 8) NOT NULL DEFAULT 0,
    price             NUMERIC(24, 8),
    amount            NUMERIC(18, 2),
    fees              NUMERIC(18, 2),
    amount_currency   VARCHAR(3),
    security_id       INTEGER       REFERENCES securities(id) ON DELETE SET NULL,
    created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
    updated_at        TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_investment_transactions_user_external
    ON investment_transactions (user_id, external_id);

CREATE INDEX IF NOT EXISTS idx_investment_transactions_user_date
    ON investment_transactions (user_id, trade_date);

CREATE INDEX IF NOT EXISTS idx_investment_transactions_account_symbol
    ON investment_transactions (plaid_account_id, symbol);

CREATE INDEX IF NOT EXISTS idx_investment_transactions_unmapped
    ON investment_transactions (symbol, currency)
    WHERE security_id IS NULL AND symbol IS NOT NULL;

ALTER TABLE plaid_items
    ADD COLUMN IF NOT EXISTS investment_tx_since DATE;

ALTER TABLE plaid_items
    ADD COLUMN IF NOT EXISTS investment_tx_synced_at TIMESTAMPTZ;

COMMIT;
