-- Migration 039: keep every account's balance per day.
--
--   account_balance_history   one row per user, account and day
--
-- bank_accounts.current_balance holds only the newest balance, so net worth on
-- a past day cannot include cash or card debt. From this migration on, the
-- balance of each day is kept.
--
-- A trigger on bank_accounts writes the row, not the nightly job: every writer
-- of a balance (Plaid cash and card sync, Questrade, any later source) is
-- covered with no code of its own, on weekends too, and nothing has to be
-- deployed. Several syncs in one day keep the last balance.
--
-- How to read it:
--   - A day without a row had no sync. Its balance is the newest row before it.
--   - is_active = false: the account was closed, disconnected or removed that
--     day. Do not carry its balance forward.
--   - Card balances are what is owed, as in bank_accounts: positive = debt.
--   - Amounts are in `currency`. Convert before adding currencies together.
--   - One real account linked twice has two account_refs. Drop the second one
--     as getCashAccounts (src/database/models/analytics.js) does; the columns
--     it compares are in source_metadata, bank_name, account_type and last4.
--
-- balance_date is the Toronto date, like holding_snapshots and
-- portfolio_snapshots. account_ref is the source's own key (the Plaid account
-- id, else bank_accounts.id). There is no foreign key to bank_accounts:
-- history must survive an account being removed. Deleting the user deletes it.
--
-- Accounts with no balance (read from statements or email alerts) get no rows.
--
-- A failure to write history never fails the sync that caused it: it is
-- raised as a database warning.
--
-- Can be applied at any time, before or after a deploy. Idempotent. Rollback:
--   DROP TRIGGER IF EXISTS record_account_balance ON bank_accounts;
--   DROP FUNCTION IF EXISTS record_account_balance();
--   DROP TABLE IF EXISTS account_balance_history;   -- loses the history

BEGIN;

CREATE TABLE IF NOT EXISTS account_balance_history (
    user_id               VARCHAR(255)  NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    account_ref           VARCHAR(255)  NOT NULL,
    balance_date          DATE          NOT NULL,
    balance               NUMERIC(18,2) NOT NULL,
    currency              VARCHAR(3)    NOT NULL,
    account_type          VARCHAR(50)   NOT NULL,
    bank_name             VARCHAR(255)  NOT NULL,
    account_number_last4  VARCHAR(4),
    source                VARCHAR(50)   NOT NULL,
    source_metadata       JSONB,
    is_active             BOOLEAN       NOT NULL DEFAULT true,
    recorded_at           TIMESTAMPTZ   NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, account_ref, balance_date)
);

CREATE INDEX IF NOT EXISTS idx_account_balance_history_user_date
    ON account_balance_history (user_id, balance_date);

CREATE OR REPLACE FUNCTION record_account_balance()
RETURNS TRIGGER AS $$
DECLARE
    acc     bank_accounts%ROWTYPE;
    active  BOOLEAN;
BEGIN
    IF TG_OP = 'DELETE' THEN
        acc := OLD;
        active := false;
        -- The user is being deleted: their history goes with them.
        IF NOT EXISTS (SELECT 1 FROM users WHERE user_id = acc.user_id) THEN
            RETURN NULL;
        END IF;
    ELSE
        acc := NEW;
        active := COALESCE(acc.is_active, true);
    END IF;

    IF acc.current_balance IS NULL THEN
        RETURN NULL;
    END IF;

    INSERT INTO account_balance_history (
        user_id, account_ref, balance_date, balance, currency, account_type,
        bank_name, account_number_last4, source, source_metadata, is_active, recorded_at
    ) VALUES (
        acc.user_id, COALESCE(acc.plaid_account_id, acc.id),
        (now() AT TIME ZONE 'America/Toronto')::date,
        acc.current_balance, acc.currency, acc.account_type,
        acc.bank_name, acc.account_number_last4, acc.source, acc.source_metadata, active, now()
    )
    ON CONFLICT (user_id, account_ref, balance_date) DO UPDATE SET
        balance              = EXCLUDED.balance,
        currency             = EXCLUDED.currency,
        account_type         = EXCLUDED.account_type,
        bank_name            = EXCLUDED.bank_name,
        account_number_last4 = EXCLUDED.account_number_last4,
        source               = EXCLUDED.source,
        source_metadata      = EXCLUDED.source_metadata,
        is_active            = EXCLUDED.is_active,
        recorded_at          = EXCLUDED.recorded_at;
    RETURN NULL;
EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'account_balance_history not written: %', SQLERRM;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

-- UPDATE OF fires when a sync sets the column, also to the same value, so a
-- day with an unchanged balance is recorded as seen.
DROP TRIGGER IF EXISTS record_account_balance ON bank_accounts;
CREATE TRIGGER record_account_balance
    AFTER INSERT OR UPDATE OF current_balance, is_active OR DELETE ON bank_accounts
    FOR EACH ROW EXECUTE FUNCTION record_account_balance();

-- Start with the balances known now, on the day each was last read.
-- last_synced and updated_at are UTC without a time zone.
INSERT INTO account_balance_history (
    user_id, account_ref, balance_date, balance, currency, account_type,
    bank_name, account_number_last4, source, source_metadata
)
SELECT user_id, COALESCE(plaid_account_id, id),
       (COALESCE(last_synced, updated_at, created_at) AT TIME ZONE 'UTC' AT TIME ZONE 'America/Toronto')::date,
       current_balance, currency, account_type,
       bank_name, account_number_last4, source, source_metadata
  FROM bank_accounts
 WHERE is_active AND current_balance IS NOT NULL
   AND COALESCE(last_synced, updated_at, created_at) IS NOT NULL
ON CONFLICT (user_id, account_ref, balance_date) DO NOTHING;

COMMIT;
