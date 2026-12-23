export const GATE_SQL = `
SELECT 1 FROM job_runs
WHERE job_name = 'market_data_sync' AND run_date = $1
  AND status IN ('succeeded','partial')
ORDER BY started_at DESC LIMIT 1
`;

export const CLASSIFY_SQL = `
WITH mkt AS (
  SELECT s.market, max(lp.price_date) AS last_date
  FROM securities s
  JOIN latest_security_prices lp ON lp.security_id = s.id
  WHERE s.is_active
  GROUP BY s.market
)
SELECT
  h.id AS holding_id,
  h.user_id,
  h.security_id,
  h.symbol,
  h.currency,
  s.is_active,
  s.currency AS security_currency,
  lp.price_date::text AS price_date,
  mkt.last_date::text AS market_last_date
FROM holdings h
LEFT JOIN securities s ON s.id = h.security_id
LEFT JOIN latest_security_prices lp ON lp.security_id = h.security_id
LEFT JOIN mkt ON mkt.market = s.market
WHERE h.shares > 0
ORDER BY h.id
`;

export const UPDATE_HOLDINGS_SQL = `
WITH lp AS (SELECT * FROM latest_security_prices),
     mkt AS (SELECT s.market, max(lp.price_date) AS last_date
             FROM securities s JOIN lp ON lp.security_id = s.id
             WHERE s.is_active
             GROUP BY s.market)
UPDATE holdings h SET
  current_price      = lp.close,
  current_value      = h.shares * lp.close,
  pnl                = h.shares * lp.close - h.total_invested,
  day_change         = CASE WHEN lp.price_date = mkt.last_date AND lp.prev_close IS NOT NULL
                            THEN h.shares * (lp.close - lp.prev_close) ELSE 0 END,
  day_change_percent = CASE WHEN lp.price_date = mkt.last_date AND lp.prev_close > 0
                            THEN (lp.close - lp.prev_close) / lp.prev_close * 100 ELSE 0 END,
  price_as_of        = lp.price_date,
  updated_at         = now()
FROM securities s
JOIN lp  ON lp.security_id = s.id
JOIN mkt ON mkt.market = s.market
WHERE h.security_id = s.id AND h.shares > 0 AND s.currency = h.currency
  AND s.is_active
  -- Newer wins. When the holding's own source (broker, statement) priced it
  -- after the stored close, a close that has stopped updating must not put the
  -- older price back. price_as_of is NULL when the source gave no date.
  AND (h.price_as_of IS NULL OR lp.price_date >= h.price_as_of)
`;

export const DELETE_HOLDING_SNAPSHOTS_SQL = `
DELETE FROM holding_snapshots WHERE snapshot_date = $1
`;

export const INSERT_HOLDING_SNAPSHOTS_SQL = `
INSERT INTO holding_snapshots (
  snapshot_date, holding_id, user_id, security_id, symbol, currency, shares,
  price, price_date, market_value, cost_basis, broker_source, plaid_account_id
)
SELECT
  $1::date,
  h.id,
  h.user_id,
  h.security_id,
  h.symbol,
  h.currency,
  h.shares,
  CASE WHEN usable.ok THEN lp.close ELSE h.current_price END,
  CASE WHEN usable.ok THEN lp.price_date ELSE h.price_as_of END,
  h.shares * CASE WHEN usable.ok THEN lp.close ELSE h.current_price END,
  h.total_invested,
  h.broker_source,
  h.plaid_account_id
FROM holdings h
LEFT JOIN securities s ON s.id = h.security_id
LEFT JOIN latest_security_prices lp ON lp.security_id = h.security_id
CROSS JOIN LATERAL (
  SELECT (
    h.security_id IS NOT NULL
    AND s.is_active
    AND s.currency = h.currency
    AND lp.price_date IS NOT NULL
    AND (h.price_as_of IS NULL OR lp.price_date >= h.price_as_of)
  ) AS ok
) usable
WHERE h.shares > 0
`;

export const DELETE_PORTFOLIO_SNAPSHOTS_SQL = `
DELETE FROM portfolio_snapshots WHERE snapshot_date = $1
`;

export const INSERT_PORTFOLIO_SNAPSHOTS_SQL = `
INSERT INTO portfolio_snapshots (
  user_id, snapshot_date, currency, market_value, cost_basis, holdings_count, unpriced_count
)
SELECT
  user_id,
  snapshot_date,
  currency,
  COALESCE(SUM(market_value), 0),
  SUM(cost_basis),
  COUNT(*)::int,
  COUNT(*) FILTER (WHERE price_date IS NULL)::int
FROM holding_snapshots
WHERE snapshot_date = $1::date
GROUP BY user_id, snapshot_date, currency
`;
