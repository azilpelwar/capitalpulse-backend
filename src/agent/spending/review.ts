/**
 * What the Spending Overview needs beside the spending figures of a range
 * (GET /spending/review): what went into investments, the largest purchases,
 * how the investments moved, and which days of bank accounts no statement
 * covers. Read only.
 *
 * `invested` and `largest` use the rows and rules of the transaction list
 * (transactions.ts), so they add up to what it shows, and follow `exclude`.
 * The investments themselves are not among those accounts and do not.
 *
 * Investments. The value on both ends is the one the net worth chart shows
 * (NET_WORTH_POSITIONS_SQL). `bought` and `sold` are trades, not deposits:
 * the value of what is held changes by trades and by prices, while a deposit
 * can sit as cash. `priceChange` is what remains, and only given when it is
 * certain: every holding must have a price history and trades back to the
 * start. Otherwise `unknownSources` names the ones that lack it, and past
 * values assume today's number of shares there.
 *
 * Everything is converted at the day's rate (fxRateSql: up to 5 days earlier).
 * An amount with no rate is left out and its currency is named.
 */
import { fxRateSql } from '../tools/shared/fx.js';
import { NET_WORTH_POSITIONS_SQL } from '../tools/get_net_worth_history.js';
import type { SpendingDb } from './db.js';
import { loadCountContext } from './countsAs.js';
import { merchantGroup } from './merchantGroup.js';
import { coverage, type AccountCoverage } from './imports.js';
import { daysBetween, merchantGroupKey } from './periods.js';
import { loadSpendData, type AccountFilter } from './rows.js';
import { addDays, cardLabel, primaryCurrency, type SummaryAccount } from './summary.js';
import { itemsOf, type TransactionItem } from './transactions.js';

export type ReviewRequest = {
  from: string;
  to: string;
  /** The range these dates are compared with. */
  compare?: { from: string; to: string } | null;
  exclude?: AccountFilter;
};
type Range = { from: string; to: string; currency: string };

export type InvestmentReview = {
  currency: string;
  /** The last valued day on or before each end; null when there is none near it. */
  start: { date: string; value: number } | null;
  end: { date: string; value: number } | null;
  change: number | null;
  bought: number;
  sold: number;
  /** Dividends and interest paid by investments. */
  income: number;
  /** Prices and exchange rates; null when it can't be told apart from trades. */
  priceChange: number | null;
  /** Change of the cash held at brokers, when the values include it. */
  cashChange: number;
  /** Holdings whose trades or prices do not reach back to `from`. */
  unknownSources: string[];
  /** Currencies with an amount that had no exchange rate. */
  missingRates: string[];
};

export type StatementHole = {
  accountId: string;
  label: string;
  /** Between two statements, or beyond the first or the last one. */
  kind: 'gap' | 'before_first' | 'after_last';
  from: string;
  to: string;
  /** The account stopped long before the others did, so it is likely no longer used: its days don't make a month incomplete. */
  dormant?: true;
};

export type SpendingReview = {
  from: string;
  to: string;
  currency: string;
  /** Moved from bank accounts into investments, less what came back. */
  invested: number;
  investedCount: number;
  /** The largest single purchases, largest first. */
  largest: (Pick<TransactionItem, 'id' | 'date' | 'merchant' | 'amount' | 'original' | 'category' | 'cardLabel'> & { merchantKey: string })[];
  /** Who paid the user, largest first. Adds up to the income of the period. */
  incomeSources: { key: string; name: string; total: number; count: number }[];
  investments: InvestmentReview | null;
  missingStatements: StatementHole[];
  /** False when statements are missing in the compared range: the comparison would be wrong. */
  compareComplete: boolean;
};

/** More than the page lists, because it leaves out payments that repeat. */
const LARGEST = 40;

/** A value this many days before the end of a range still stands for it (weekends, holidays). */
const VALUE_LOOKBACK = 7;
/** Statement periods rarely meet to the day. */
const SLACK_DAYS = 3;

const round = (n: number) => Math.round(n * 100) / 100;

type Account = SummaryAccount;

/** An account whose statements end this long before the newest one of any account is likely no longer used. */
const DORMANT_DAYS = 62;

/** The days of `from`..`to` that an account's statements do not cover. Pure. */
export function statementHoles(accounts: readonly Account[], covered: readonly AccountCoverage[], from: string, to: string): StatementHole[] {
  const byId = new Map(covered.map((c) => [c.accountId, c]));
  const out: StatementHole[] = [];
  const known = new Set(accounts.map((a) => a.id));
  const newest = covered.filter((c) => known.has(c.accountId)).reduce((m, c) => (c.to > m ? c.to : m), '');
  for (const a of accounts) {
    const c = byId.get(a.id);
    if (!c) continue;
    const lastSeen = c.latest && c.latest > c.to ? c.latest : c.to;
    const add = (kind: StatementHole['kind'], start: string, end: string) => {
      const f = start > from ? start : from;
      const t = end < to ? end : to;
      if (f > t || (kind !== 'gap' && daysBetween(f, t) <= SLACK_DAYS)) return;
      out.push({ accountId: a.id, label: cardLabel(a), kind, from: f, to: t, ...(kind === 'after_last' && addDays(lastSeen, DORMANT_DAYS) < newest ? { dormant: true as const } : {}) });
    };
    for (const g of c.gaps) add('gap', g.from, g.to);
    // A linked account is read up to today; one read from statements ends with the last file.
    if (a.source === 'statement') {
      add('before_first', from, addDays(c.from, -1));
      add('after_last', addDays(c.to, 1), to);
    }
  }
  return out.sort((x, y) => x.from.localeCompare(y.from) || x.label.localeCompare(y.label));
}

const CASH = `h.symbol LIKE 'CUR:%'`;

/** Trades and payouts of every source that records them, in their own currency. */
const FLOWS_SQL = `
flows AS (
  SELECT t.trade_date AS d, COALESCE(t.amount_currency, t.currency) AS currency,
         CASE WHEN t.type = 'buy' THEN 'bought'
              WHEN t.type = 'sell' THEN 'sold'
              -- Shares moved in or out without a sale count as bought or sold at their price.
              WHEN t.type = 'transfer' AND t.quantity > 0 AND t.price > 0 THEN 'bought'
              WHEN t.type = 'transfer' AND t.quantity < 0 AND t.price > 0 THEN 'sold'
              WHEN t.subtype ILIKE '%dividend%' OR t.subtype ILIKE '%interest%' THEN 'income' END AS kind,
         CASE WHEN t.type = 'transfer' THEN abs(t.quantity * t.price) ELSE abs(t.amount) END AS amount
    FROM investment_transactions t
   WHERE t.user_id = $1 AND t.trade_date BETWEEN $2::date AND $3::date
     AND NOT (t.type = 'fee') AND t.type <> 'cancel'
     AND COALESCE(t.symbol, '') NOT LIKE 'CUR:%'
  UNION ALL
  -- The sign of the units is the direction, whatever the statement calls the entry.
  SELECT m.txn_date, 'INR',
         CASE WHEN m.units > 0 THEN 'bought' WHEN m.units < 0 THEN 'sold'
              WHEN m.txn_type ILIKE '%dividend%' THEN 'income' END,
         abs(m.amount)
    FROM mf_transactions m
   WHERE m.user_id = $1 AND m.txn_date BETWEEN $2::date AND $3::date
)`;

async function loadValues(db: SpendingDb, userId: string, r: Range) {
  // Two points are needed, not a line: the last valued day at or before each end.
  const sql = `
WITH ${NET_WORTH_POSITIONS_SQL.trim()},
ends AS (
  SELECT 'start' AS which, max(d) AS d FROM nw WHERE d <= $3::date
  UNION ALL
  SELECT 'end', max(d) FROM nw WHERE d <= $4::date
)
SELECT e.which, e.d::text AS date, nw.currency,
       SUM(nw.value * ${fxRateSql('nw.currency', '$5::text', 'nw.d')}) AS value,
       bool_or(nw.kind = 'actual') AS actual
  FROM ends e JOIN nw ON nw.d = e.d
 GROUP BY e.which, e.d, nw.currency`;
  const start = addDays(r.from, -1);
  const rows = (await db.query(sql, [userId, addDays(start, -VALUE_LOOKBACK), start, r.to, r.currency])).rows as Array<Record<string, unknown>>;
  const missing = new Set<string>();
  const point = (which: string) => {
    const own = rows.filter((x) => x.which === which);
    if (own.length === 0) return null;
    const date = String(own[0]!.date);
    if (daysBetween(date, which === 'start' ? start : r.to) > VALUE_LOOKBACK + 1) return null;
    for (const x of own) if (x.value == null) missing.add(String(x.currency));
    // A total without one of its currencies would be wrong, not incomplete.
    if (own.some((x) => x.value == null)) return null;
    return { date, value: round(own.reduce((s, x) => s + Number(x.value), 0)), actual: own.some((x) => x.actual === true) };
  };
  return { start: point('start'), end: point('end'), missing };
}

/** Cash at brokers after `date`: what the trades and deposits after it added. */
async function cashSince(db: SpendingDb, userId: string, date: string, currency: string): Promise<number> {
  const r = await db.query(
    `SELECT COALESCE(SUM(-t.amount * ${fxRateSql('COALESCE(t.amount_currency, t.currency)', '$3::text', 't.trade_date')}), 0) AS v
       FROM investment_transactions t
      WHERE t.user_id = $1 AND t.trade_date > $2::date
        AND EXISTS (SELECT 1 FROM holdings h WHERE h.user_id = $1 AND h.plaid_account_id = t.plaid_account_id AND ${CASH})`,
    [userId, date, currency],
  );
  return Number((r.rows[0] as { v?: unknown } | undefined)?.v ?? 0);
}

async function loadInvestments(db: SpendingDb, userId: string, r: Range): Promise<InvestmentReview | null> {
  const values = await loadValues(db, userId, r);
  const flows = (
    await db.query(
      `WITH ${FLOWS_SQL}
       SELECT f.kind, f.currency, SUM(f.amount * ${fxRateSql('f.currency', '$4::text', 'f.d')}) AS value,
              count(*) FILTER (WHERE f.amount IS NOT NULL AND ${fxRateSql('f.currency', '$4::text', 'f.d')} IS NULL)::int AS no_rate
         FROM flows f WHERE f.kind IS NOT NULL
        GROUP BY f.kind, f.currency`,
      [userId, r.from, r.to, r.currency],
    )
  ).rows as Array<Record<string, unknown>>;
  if (!values.start && !values.end && flows.length === 0) return null;

  const missing = new Set(values.missing);
  for (const f of flows) if (Number(f.no_rate) > 0) missing.add(String(f.currency ?? 'unknown'));
  const total = (kind: string) => round(flows.filter((f) => f.kind === kind).reduce((s, f) => s + Number(f.value ?? 0), 0));
  const [bought, sold, income] = [total('bought'), total('sold'), total('income')];

  const unknown = (
    await db.query(
      `SELECT DISTINCT COALESCE(NULLIF(h.institution_name, ''), NULLIF(h.broker_source, ''), 'Added by hand') AS name
         FROM holdings h
         LEFT JOIN plaid_accounts pa ON pa.id = h.plaid_account_id
         LEFT JOIN plaid_items pi ON pi.id = pa.plaid_item_id
        WHERE h.user_id = $1 AND h.shares > 0 AND NOT (${CASH})
          AND (pi.investment_tx_since IS NULL OR pi.investment_tx_since > $2::date
               OR NOT EXISTS (SELECT 1 FROM security_prices p WHERE p.security_id = h.security_id AND p.price_date <= $2::date))
        ORDER BY 1`,
      [userId, r.from],
    )
  ).rows as Array<{ name: string }>;

  const { start, end } = values;
  // On a night that was saved, broker cash is what it was; on a rebuilt day it
  // is today's. Only the difference between the two ends matters.
  const cashAt = async (p: { date: string; actual: boolean }) => (p.actual ? -(await cashSince(db, userId, p.date, r.currency)) : 0);
  const cashChange = start && end ? round((await cashAt(end)) - (await cashAt(start))) : 0;
  const change = start && end ? round(end.value - start.value) : null;
  const certain = change !== null && unknown.length === 0 && missing.size === 0;
  return {
    currency: r.currency,
    start: start && { date: start.date, value: start.value },
    end: end && { date: end.date, value: end.value },
    change,
    bought,
    sold,
    income,
    priceChange: certain ? round(change - (bought - sold) - cashChange) : null,
    cashChange,
    unknownSources: unknown.map((u) => u.name),
    missingRates: [...missing].sort(),
  };
}

export async function loadSpendingReview(db: SpendingDb, userId: string, r: ReviewRequest): Promise<SpendingReview> {
  const data = await loadSpendData(db, userId, r.from, r.to, { exclude: r.exclude });
  const currency = primaryCurrency(data.accounts, data.pinnedCurrency);
  // A row with no exchange rate is in another currency still, and in no total.
  const items = itemsOf(data, await loadCountContext(db, userId, data.accounts)).filter((t) => t.currency === currency);
  const invested = items.filter((t) => t.countsAs === 'investment');
  const shown = data.accounts.filter((a) => !r.exclude?.has(a.id));
  const income = new Map<string, { key: string; name: string; total: number; count: number }>();
  for (const t of items) {
    if (t.countsAs !== 'income') continue;
    const group = merchantGroup(t.merchant);
    const source = income.get(group.key) ?? { key: group.key, name: group.display || t.merchant, total: 0, count: 0 };
    source.total = round(source.total + t.amount);
    source.count += 1;
    income.set(group.key, source);
  }
  const covered = await coverage(db, userId);
  return {
    from: r.from,
    to: r.to,
    currency,
    invested: round(invested.reduce((sum, t) => sum + (t.direction === 'out' ? t.amount : -t.amount), 0)),
    investedCount: invested.length,
    largest: items
      .filter((t) => t.countsAs === 'spending')
      .sort((a, b) => b.amount - a.amount || b.date.localeCompare(a.date))
      .slice(0, LARGEST)
      .map(({ id, date, merchant, amount, original, category, cardLabel: label }) => ({
        id, date, merchant, merchantKey: merchantGroupKey(merchant), amount, ...(original ? { original } : {}), category, cardLabel: label,
      })),
    incomeSources: [...income.values()].sort((a, b) => b.total - a.total || a.key.localeCompare(b.key)),
    investments: await loadInvestments(db, userId, { from: r.from, to: r.to, currency }),
    missingStatements: statementHoles(shown, covered, r.from, r.to),
    compareComplete: !r.compare || statementHoles(shown, covered, r.compare.from, r.compare.to).length === 0,
  };
}
