-- Migration 037: keep the balances read from each statement.
--
-- A PDF statement is checked by adding its rows to the printed opening balance
-- and comparing with the printed closing balance. When the reader puts the two
-- balances the wrong way round, or gives one the wrong sign, the check fails
-- although every row is right. With both balances kept, the statement before
-- and the one after settle which reading is true: a closing balance is the
-- next statement's opening balance (src/agent/spending/balanceChain.ts).
--
-- Review data only: no account balance or total uses these columns.
-- Idempotent. Apply BEFORE deploying the backend that uses it.
--
-- Manual rollback (dev only, after owner approval):
--   ALTER TABLE statement_import_parts DROP COLUMN IF EXISTS opening_balance;
--   ALTER TABLE statement_import_parts DROP COLUMN IF EXISTS closing_balance;

ALTER TABLE statement_import_parts ADD COLUMN IF NOT EXISTS opening_balance NUMERIC(18, 2);
ALTER TABLE statement_import_parts ADD COLUMN IF NOT EXISTS closing_balance NUMERIC(18, 2);
