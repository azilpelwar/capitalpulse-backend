-- =============================================================================
-- Migration 007: card spending (Plaid Transactions + card alert emails).
--
-- Purpose: daily credit-card spend for the Spending page and the home-screen
-- widget. Card spend reuses bank_accounts / bank_transactions so the chat
-- agent's get_transactions / search_transactions tools see it too. Every new
-- column is nullable or has a default, so existing readers are unaffected.
--
--   bank_accounts      + plaid_account_id (unique per user)
--   bank_transactions  + source, external_id, pending, merchant_name,
--                        category_source, spend_kind
--                        + unique (user_id, source, external_id)
--   plaid_items        + transactions_cursor, products
--   merchant_categories  per-user merchant -> category overrides
--   widget_tokens        hashed tokens for GET /spending/widget (flagged off)
--
-- spend_kind ('purchase' | 'refund' | 'payment' | 'other') is how the summary
-- leaves card payments and transfers out of spend totals. Legacy rows keep
-- NULL and are never counted.
--
-- Idempotent: safe to run twice.
--
-- Manual rollback (dev only, after owner approval):
--   DROP TABLE IF EXISTS widget_tokens;
--   DROP TABLE IF EXISTS merchant_categories;
--   DROP INDEX IF EXISTS uq_bank_transactions_user_source_external;
--   DROP INDEX IF EXISTS idx_bank_transactions_spend;
--   DROP INDEX IF EXISTS uq_bank_accounts_user_plaid_account;
--   ALTER TABLE bank_transactions
--     DROP COLUMN IF EXISTS source, DROP COLUMN IF EXISTS external_id,
--     DROP COLUMN IF EXISTS pending, DROP COLUMN IF EXISTS merchant_name,
--     DROP COLUMN IF EXISTS category_source, DROP COLUMN IF EXISTS spend_kind;
--   ALTER TABLE bank_accounts DROP COLUMN IF EXISTS plaid_account_id;
--   ALTER TABLE plaid_items
--     DROP COLUMN IF EXISTS transactions_cursor, DROP COLUMN IF EXISTS products;
-- =============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- bank_accounts
-- ---------------------------------------------------------------------------
ALTER TABLE bank_accounts
    ADD COLUMN IF NOT EXISTS plaid_account_id VARCHAR(255);

CREATE UNIQUE INDEX IF NOT EXISTS uq_bank_accounts_user_plaid_account
    ON bank_accounts (user_id, plaid_account_id)
    WHERE plaid_account_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- bank_transactions
-- ---------------------------------------------------------------------------
ALTER TABLE bank_transactions
    ADD COLUMN IF NOT EXISTS source VARCHAR(20);

ALTER TABLE bank_transactions
    ADD COLUMN IF NOT EXISTS external_id TEXT;

ALTER TABLE bank_transactions
    ADD COLUMN IF NOT EXISTS pending BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE bank_transactions
    ADD COLUMN IF NOT EXISTS merchant_name TEXT;

ALTER TABLE bank_transactions
    ADD COLUMN IF NOT EXISTS category_source VARCHAR(10);

ALTER TABLE bank_transactions
    ADD COLUMN IF NOT EXISTS spend_kind VARCHAR(10);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chk_bank_transactions_category_source'
    ) THEN
        ALTER TABLE bank_transactions
            ADD CONSTRAINT chk_bank_transactions_category_source
            CHECK (category_source IS NULL OR category_source IN ('plaid', 'rule', 'user'));
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chk_bank_transactions_spend_kind'
    ) THEN
        ALTER TABLE bank_transactions
            ADD CONSTRAINT chk_bank_transactions_spend_kind
            CHECK (spend_kind IS NULL OR spend_kind IN ('purchase', 'refund', 'payment', 'other'));
    END IF;
END
$$;

-- Idempotent upserts: Plaid transaction_id or Gmail message id per user+source.
CREATE UNIQUE INDEX IF NOT EXISTS uq_bank_transactions_user_source_external
    ON bank_transactions (user_id, source, external_id)
    WHERE external_id IS NOT NULL;

-- Summary / dedupe reads: one user's card rows by date.
CREATE INDEX IF NOT EXISTS idx_bank_transactions_spend
    ON bank_transactions (user_id, transaction_date)
    WHERE spend_kind IS NOT NULL;

-- ---------------------------------------------------------------------------
-- plaid_items
-- ---------------------------------------------------------------------------
ALTER TABLE plaid_items
    ADD COLUMN IF NOT EXISTS transactions_cursor TEXT;

-- NULL means a legacy investments-only item (created before 007).
ALTER TABLE plaid_items
    ADD COLUMN IF NOT EXISTS products TEXT[];

-- ---------------------------------------------------------------------------
-- merchant_categories: user overrides win over Plaid and keyword rules.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS merchant_categories (
    user_id       VARCHAR(255) NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    merchant_key  VARCHAR(100) NOT NULL,
    category      VARCHAR(20)  NOT NULL,
    updated_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, merchant_key)
);

-- ---------------------------------------------------------------------------
-- widget_tokens: only the SHA-256 hex of the token is stored.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS widget_tokens (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id       VARCHAR(255) NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    label         VARCHAR(60)  NOT NULL,
    token_hash    CHAR(64)     NOT NULL UNIQUE,
    created_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
    last_used_at  TIMESTAMPTZ,
    revoked_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_widget_tokens_user
    ON widget_tokens (user_id, created_at DESC);

COMMIT;
