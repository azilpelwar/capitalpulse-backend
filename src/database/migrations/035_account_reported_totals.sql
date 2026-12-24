-- Migration 035: evidence for the accuracy checks.
--
--   account_reported_totals   one row per user, source and account
--   holdings.price_as_of      the day the holding's price is from, when known
--
-- A holdings sync stores the account total the institution reports next to
-- the positions it returns. The accuracy checks (GET /analytics/summary,
-- docs/ACCURACY.md) compare that figure with the sum of the stored holdings of
-- the same account, so a holding that was dropped, counted twice or valued
-- wrongly shows up as a difference instead of a silently wrong net worth.
--
-- account_ref is the source's own key for the account (plaid: plaid_accounts.id
-- as text). Any source can write here; nothing is specific to one institution.
--
-- price_as_of lets the newer of two prices win: the nightly job replaces a
-- holding's price with the market close only when that close is not older
-- than the price the holding's own source gave. NULL = the source gave no date.
--
-- Apply BEFORE deploying the backend and BEFORE pushing the market-data image:
-- the nightly job reads holdings.price_as_of. Idempotent. Rollback:
--   DROP TABLE IF EXISTS account_reported_totals;
--   ALTER TABLE holdings DROP COLUMN IF EXISTS price_as_of;

CREATE TABLE IF NOT EXISTS account_reported_totals (
    user_id        VARCHAR(255)  NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    source         VARCHAR(50)   NOT NULL,
    account_ref    VARCHAR(255)  NOT NULL,
    label          VARCHAR(255),
    currency       VARCHAR(10),
    reported_value NUMERIC(18,2) NOT NULL,
    reported_at    TIMESTAMPTZ   NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, source, account_ref)
);

ALTER TABLE holdings ADD COLUMN IF NOT EXISTS price_as_of DATE;
