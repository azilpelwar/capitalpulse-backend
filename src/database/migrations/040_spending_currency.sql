-- Migration 040: settle the currency of a user's spending totals.
--
-- It was worked out on every read as the currency most accounts are in, so
-- linking two more accounts in another currency could turn every figure on the
-- Spending page into that currency. Now it is stored once and stays, unless
-- the user picks another one on the page.
--
-- Existing users keep the currency they see today: the same rule, applied
-- once. New users are settled by the daily spendingRules run.
--
-- Idempotent. Apply BEFORE deploying the backend that uses it. Rollback:
--   ALTER TABLE users DROP COLUMN IF EXISTS spending_currency;

BEGIN;

ALTER TABLE users ADD COLUMN IF NOT EXISTS spending_currency VARCHAR(3);

UPDATE users u
   SET spending_currency = c.currency
  FROM (
    SELECT DISTINCT ON (user_id) user_id, currency
      FROM (SELECT user_id, upper(currency) AS currency, count(*) AS n
              FROM bank_accounts
             WHERE is_active AND source IN ('plaid', 'gmail', 'statement', 'shortcut')
               AND source_metadata->>'feature' = 'spending' AND currency ~ '^[A-Za-z]{3}$'
             GROUP BY 1, 2) per_currency
     ORDER BY user_id, n DESC, (currency = 'CAD') DESC, currency
  ) c
 WHERE c.user_id = u.user_id AND u.spending_currency IS NULL;

COMMIT;
