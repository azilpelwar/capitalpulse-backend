-- =============================================================================
-- Migration 022: account type on every holding, and unknown cost stored as
-- unknown (redesign review fixes). docs/UI_REDESIGN_API.md.
--
-- 1. holdings.account_type: the kind of account a holding sits in, written by
--    whatever created the row (statement import: demat / mutual_fund_folio;
--    a broker's API: the broker's own account type; a holding typed in by
--    hand: manual). Plaid holdings keep using plaid_accounts.account_type.
--    NULL = not known. Before this, every holding without a Plaid account was
--    reported as account type "Manual".
--
-- 2. Unknown cost. The statement import wrote average_price = current price
--    for a position whose statement carries no cost (every share and bond,
--    and a fund lot with no cost), which read as a gain of exactly 0. The
--    convention Plaid holdings already use is average_price = 0 with
--    total_invested and pnl NULL; the rows the import wrote that way are
--    found here from the import's own tables (the statement's cost column),
--    never by comparing cost with price.
--
-- Idempotent: safe to run twice.
--
-- Manual rollback (dev only, after owner approval):
--   ALTER TABLE holdings DROP COLUMN IF EXISTS account_type;
--   (the cost change is undone by re-importing a statement with the old code)
-- =============================================================================

BEGIN;

ALTER TABLE holdings ADD COLUMN IF NOT EXISTS account_type VARCHAR(40);

-- ---- 1. account type of the rows that exist today -------------------------

-- Statement-imported holdings: the kind of the one account they sit in.
UPDATE holdings h
   SET account_type = CASE a.kind WHEN 'mf_folios' THEN 'mutual_fund_folio' ELSE 'demat' END
  FROM india_demat_accounts a
 WHERE h.account_type IS NULL
   AND h.broker_source = 'cas'
   AND a.user_id = h.user_id
   AND a.account_key = h.broker_account_id;

-- Held in several statement accounts: the import stored 'multiple'. All of
-- them demat (the row is a share or bond) -> demat; a fund can be in a demat
-- account and in a folio, which is 'mixed' until the next import says.
UPDATE holdings h
   SET account_type = CASE WHEN h.product IN ('EQ', 'BOND') THEN 'demat' ELSE 'mixed' END
 WHERE h.account_type IS NULL
   AND h.broker_source = 'cas'
   AND h.broker_account_id = 'multiple';

-- Kite holdings come from the user's demat account at the broker.
UPDATE holdings
   SET account_type = 'demat'
 WHERE account_type IS NULL AND broker_source = 'kite';

-- Questrade: the sync stored "Questrade <account type>[, <account type>...]"
-- in account_name. One type -> that type; several -> mixed.
UPDATE holdings
   SET account_type = CASE
         WHEN account_name LIKE '%,%' THEN 'mixed'
         ELSE NULLIF(btrim(lower(regexp_replace(substr(account_name, 11), '[^A-Za-z0-9]+', '_', 'g')), '_'), '')
       END
 WHERE account_type IS NULL
   AND broker_source = 'questrade'
   AND plaid_account_id IS NULL
   AND account_name LIKE 'Questrade %';

-- Everything else without a Plaid account was typed in through POST /portfolio
-- (the only other writer until now).
UPDATE holdings
   SET account_type = 'manual'
 WHERE account_type IS NULL
   AND plaid_account_id IS NULL
   AND COALESCE(broker_source, 'manual') NOT IN ('plaid', 'cas', 'kite', 'questrade');

-- ---- 2. statement holdings whose statement carries no cost ----------------

UPDATE holdings h
   SET average_price = 0, total_invested = NULL, pnl = NULL
 WHERE h.broker_source = 'cas'
   AND h.average_price <> 0
   AND (
        -- Shares and bonds: a depository statement has no cost column for them.
        h.product IN ('EQ', 'BOND')
        -- A fund lot in a folio with no cost.
        OR EXISTS (
            SELECT 1 FROM mf_folios f
             WHERE f.user_id = h.user_id AND f.isin = h.isin
               AND f.units > 0 AND COALESCE(f.cost, 0) <= 0
        )
        -- A fund lot in a demat account with no cost (newest statement of an
        -- account the statements cover).
        OR EXISTS (
            SELECT 1
              FROM india_demat_accounts a
              JOIN cas_positions p
                ON p.import_id = a.last_import_id
               AND p.user_id = a.user_id
               AND p.account_key = a.account_key
             WHERE a.user_id = h.user_id
               AND a.covered_by = 'cas'
               AND a.kind = 'demat'
               AND p.kind = 'MF'
               AND p.isin = h.isin
               AND p.units > 0
               AND COALESCE(p.cost, 0) <= 0
        )
   );

-- A broker sync that had no cost stored a cost of 0 as "invested 0", which
-- read as the whole value being gain.
UPDATE holdings
   SET total_invested = NULL, pnl = NULL
 WHERE average_price = 0
   AND (total_invested IS NOT NULL OR pnl IS NOT NULL);

COMMIT;
