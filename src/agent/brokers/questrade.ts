/**
 * Questrade holdings via its official API, with a personal refresh token
 * (Questrade site: API Centre -> Personal app -> Generate new token).
 *
 * Token facts: the refresh token is exchanged at
 * login.questrade.com/oauth2/token for a 30-minute access token, a NEW
 * refresh token and the api_server to call. Each refresh token works once,
 * so the rotated one is stored (encrypted) before anything else, under a
 * row lock so two syncs can't spend the same token. Questrade doesn't
 * document how long an unused refresh token lasts (community reports say
 * about 7 days), so a daily schedule keeps it fresh. A refused token marks
 * the connection for reconnect.
 *
 * Read only: accounts, positions, balances, symbols. No orders. Positions
 * are summed per symbol across accounts and replace this user's
 * broker_source 'questrade' holdings in their default portfolio. Each
 * account's cash per currency replaces its bank_accounts rows
 * (source 'questrade', account_type 'brokerage_cash'), which the allocation
 * API returns in its cash section.
 */
import type { SpendingDb, SpendingPool } from '../spending/db.js';
import { withTransaction } from '../spending/db.js';
import { decryptToken, encryptToken } from '../tokenCrypto.js';
import { mergeAccountTypes } from '../tools/shared/classification.js';

export const QUESTRADE_LOGIN = 'https://login.questrade.com/oauth2/token';
const API_SERVER_RE = /^https:\/\/api\d{1,3}\.iq\.questrade\.com\/?$/;

export type QuestradeToken = { accessToken: string; refreshToken: string; apiServer: string };

export type QuestradeApi = {
  refresh: (refreshToken: string) => Promise<QuestradeToken>;
  get: (token: QuestradeToken, path: string) => Promise<unknown>;
};

export class QuestradeError extends Error {
  constructor(
    readonly code: 'TOKEN_INVALID' | 'UPSTREAM' | 'BAD_RESPONSE',
    message = code,
  ) {
    super(message);
    this.name = 'QuestradeError';
  }
}

/** Real API over fetch. Never logs tokens or response bodies. */
export function questradeHttp(fetchImpl: typeof fetch = fetch): QuestradeApi {
  return {
    async refresh(refreshToken) {
      const url = `${QUESTRADE_LOGIN}?grant_type=refresh_token&refresh_token=${encodeURIComponent(refreshToken)}`;
      const res = await fetchImpl(url, { method: 'GET', signal: AbortSignal.timeout(15_000) });
      if (res.status === 400 || res.status === 401) throw new QuestradeError('TOKEN_INVALID');
      if (!res.ok) throw new QuestradeError('UPSTREAM');
      const body = (await res.json()) as Record<string, unknown>;
      const apiServer = String(body.api_server ?? '').replace(/\\/g, '');
      if (typeof body.access_token !== 'string' || typeof body.refresh_token !== 'string' || !API_SERVER_RE.test(apiServer)) {
        throw new QuestradeError('BAD_RESPONSE');
      }
      return { accessToken: body.access_token, refreshToken: body.refresh_token, apiServer: apiServer.replace(/\/$/, '') };
    },
    async get(token, path) {
      if (!API_SERVER_RE.test(token.apiServer)) throw new QuestradeError('BAD_RESPONSE');
      const res = await fetchImpl(`${token.apiServer}/${path.replace(/^\//, '')}`, {
        headers: { Authorization: `Bearer ${token.accessToken}` },
        signal: AbortSignal.timeout(20_000),
      });
      if (res.status === 401) throw new QuestradeError('TOKEN_INVALID');
      if (!res.ok) throw new QuestradeError('UPSTREAM');
      return res.json();
    },
  };
}

/** Accept what Questrade shows the user: letters, digits, '-' and '_'. */
export function isPlausibleRefreshToken(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9_-]{20,200}$/.test(v.trim());
}

/** Questrade symbol -> CapitalPulse symbol (Yahoo-style suffixes). */
export function toAppSymbol(symbol: string): string {
  const s = symbol.trim().toUpperCase();
  if (s.endsWith('.VN')) return `${s.slice(0, -3)}.V`;
  if (s.endsWith('.CN')) return s; // CSE
  return s;
}

type Position = { symbol: string; symbolId: number; openQuantity: number; currentPrice: number | null; totalCost: number | null; averageEntryPrice: number | null };
export type AggregatedHolding = {
  symbol: string;
  companyName: string | null;
  shares: number;
  averagePrice: number;
  currentPrice: number | null;
  currency: string;
  accounts: string[];
};

function num(v: unknown): number | null {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Pure: sum positions per symbol across accounts. Skips options and zero rows. */
export function aggregatePositions(
  byAccount: Array<{ accountType: string; positions: unknown[] }>,
  symbols: Map<number, { currency: string; description: string | null; securityType: string | null }>,
): AggregatedHolding[] {
  const out = new Map<string, AggregatedHolding & { cost: number }>();
  for (const acct of byAccount) {
    for (const raw of acct.positions) {
      const p = raw as Record<string, unknown>;
      const pos: Position = {
        symbol: String(p.symbol ?? ''),
        symbolId: Number(p.symbolId),
        openQuantity: num(p.openQuantity) ?? 0,
        currentPrice: num(p.currentPrice),
        totalCost: num(p.totalCost),
        averageEntryPrice: num(p.averageEntryPrice),
      };
      if (!pos.symbol || pos.openQuantity <= 0) continue;
      const info = symbols.get(pos.symbolId);
      if (!info || info.securityType === 'Option' || /\s/.test(pos.symbol)) continue;
      const symbol = toAppSymbol(pos.symbol);
      const cost = pos.totalCost ?? (pos.averageEntryPrice ?? 0) * pos.openQuantity;
      const cur = out.get(symbol);
      if (cur) {
        cur.shares += pos.openQuantity;
        cur.cost += cost;
        cur.currentPrice = pos.currentPrice ?? cur.currentPrice;
        if (!cur.accounts.includes(acct.accountType)) cur.accounts.push(acct.accountType);
      } else {
        out.set(symbol, {
          symbol,
          companyName: info.description,
          shares: pos.openQuantity,
          cost,
          averagePrice: 0,
          currentPrice: pos.currentPrice,
          currency: info.currency,
          accounts: [acct.accountType],
        });
      }
    }
  }
  return [...out.values()]
    .map(({ cost, ...h }) => ({ ...h, averagePrice: Math.round((cost / h.shares) * 100) / 100 }))
    .sort((a, b) => a.symbol.localeCompare(b.symbol));
}

export type QuestradeCash = { accountNumber: string; accountType: string; currency: string; cash: number };

/** Pure: cash per account and currency from v1/accounts/:id/balances. Skips zero and bad rows. */
export function cashBalances(accountNumber: string, accountType: string, body: unknown): QuestradeCash[] {
  const rows = ((body as { perCurrencyBalances?: unknown[] } | null)?.perCurrencyBalances ?? []) as Array<Record<string, unknown>>;
  const out: QuestradeCash[] = [];
  for (const r of rows) {
    const currency = String(r.currency ?? '').toUpperCase();
    const cash = num(r.cash);
    if (!/^[A-Z]{3}$/.test(currency) || cash == null || Math.abs(cash) < 0.005) continue;
    out.push({ accountNumber, accountType, currency, cash: Math.round(cash * 100) / 100 });
  }
  return out;
}

type ConnRow = { id: number; refresh: string };

async function lockConnection(db: SpendingDb, userId: string): Promise<ConnRow | null> {
  const r = await db.query(
    `SELECT id, refresh_token_encrypted FROM broker_connections
      WHERE user_id = $1 AND broker_type = 'questrade' AND refresh_token_encrypted IS NOT NULL
      FOR UPDATE`,
    [userId],
  );
  const row = r.rows[0] as { id: number; refresh_token_encrypted: string } | undefined;
  return row ? { id: Number(row.id), refresh: String(row.refresh_token_encrypted) } : null;
}

async function markFailed(pool: SpendingPool, userId: string, code: string): Promise<void> {
  await pool.query(
    `UPDATE broker_connections
        SET last_error_code = $2::text, connected = CASE WHEN $2::text = 'TOKEN_INVALID' THEN false ELSE connected END,
            updated_at = CURRENT_TIMESTAMP
      WHERE user_id = $1 AND broker_type = 'questrade'`,
    [userId, code],
  );
}

/** Exchange + store the rotated token in one locked transaction. */
async function rotate(pool: SpendingPool, api: QuestradeApi, userId: string, firstToken?: string): Promise<QuestradeToken> {
  return withTransaction(pool, async (db) => {
    let refresh = firstToken;
    if (!refresh) {
      const conn = await lockConnection(db, userId);
      if (!conn) throw new QuestradeError('TOKEN_INVALID');
      refresh = await decryptToken(conn.refresh);
    }
    const token = await api.refresh(refresh);
    const encrypted = await encryptToken(token.refreshToken);
    await db.query(
      `INSERT INTO broker_connections (user_id, broker_type, connected, connected_at, refresh_token_encrypted, api_server, last_error_code)
       VALUES ($1, 'questrade', true, CURRENT_TIMESTAMP, $2, $3, NULL)
       ON CONFLICT (user_id, broker_type) DO UPDATE SET
         connected = true,
         connected_at = COALESCE(broker_connections.connected_at, CURRENT_TIMESTAMP),
         disconnected_at = NULL,
         refresh_token_encrypted = EXCLUDED.refresh_token_encrypted,
         api_server = EXCLUDED.api_server,
         last_error_code = NULL,
         updated_at = CURRENT_TIMESTAMP`,
      [userId, encrypted, token.apiServer],
    );
    return token;
  });
}

export type QuestradeSyncResult = { holdings: number; accounts: number };

/**
 * Connect (with `firstToken`) or refresh, then replace holdings.
 * Throws QuestradeError; the connection row records the error code.
 */
export async function syncQuestrade(
  pool: SpendingPool,
  api: QuestradeApi,
  userId: string,
  firstToken?: string,
): Promise<QuestradeSyncResult> {
  let token: QuestradeToken;
  try {
    token = await rotate(pool, api, userId, firstToken);
  } catch (error) {
    const code = error instanceof QuestradeError ? error.code : 'UPSTREAM';
    if (!firstToken) await markFailed(pool, userId, code);
    throw error instanceof QuestradeError ? error : new QuestradeError('UPSTREAM');
  }
  try {
    const accountsBody = (await api.get(token, 'v1/accounts')) as { accounts?: unknown[] };
    const accounts = (accountsBody.accounts ?? [])
      .map((a) => a as Record<string, unknown>)
      .filter((a) => String(a.status ?? 'Active') === 'Active' && a.number != null);
    const byAccount: Array<{ accountType: string; positions: unknown[] }> = [];
    const cash: QuestradeCash[] = [];
    for (const a of accounts) {
      const number = String(a.number);
      const accountType = String(a.type ?? 'Account').slice(0, 30);
      const body = (await api.get(token, `v1/accounts/${encodeURIComponent(number)}/positions`)) as { positions?: unknown[] };
      byAccount.push({ accountType, positions: body.positions ?? [] });
      cash.push(...cashBalances(number, accountType, await api.get(token, `v1/accounts/${encodeURIComponent(number)}/balances`)));
    }
    const ids = [...new Set(byAccount.flatMap((a) => a.positions.map((p) => Number((p as Record<string, unknown>).symbolId))))].filter(
      (n) => Number.isInteger(n) && n > 0,
    );
    const symbols = new Map<number, { currency: string; description: string | null; securityType: string | null }>();
    for (let i = 0; i < ids.length; i += 100) {
      const body = (await api.get(token, `v1/symbols?ids=${ids.slice(i, i + 100).join(',')}`)) as { symbols?: unknown[] };
      for (const raw of body.symbols ?? []) {
        const s = raw as Record<string, unknown>;
        const currency = String(s.currency ?? '').toUpperCase();
        if (!/^[A-Z]{3}$/.test(currency)) continue;
        symbols.set(Number(s.symbolId), {
          currency,
          description: s.description == null ? null : String(s.description).slice(0, 255),
          securityType: s.securityType == null ? null : String(s.securityType),
        });
      }
    }
    const holdings = aggregatePositions(byAccount, symbols);
    await replaceHoldings(pool, userId, holdings, cash);
    await pool.query(
      `UPDATE broker_connections SET last_sync_at = CURRENT_TIMESTAMP, last_error_code = NULL, updated_at = CURRENT_TIMESTAMP
        WHERE user_id = $1 AND broker_type = 'questrade'`,
      [userId],
    );
    return { holdings: holdings.length, accounts: accounts.length };
  } catch (error) {
    const code = error instanceof QuestradeError ? error.code : 'UPSTREAM';
    await markFailed(pool, userId, code);
    throw error instanceof QuestradeError ? error : new QuestradeError('UPSTREAM');
  }
}

async function replaceHoldings(
  pool: SpendingPool,
  userId: string,
  holdings: AggregatedHolding[],
  cash: QuestradeCash[],
): Promise<void> {
  await withTransaction(pool, async (db) => {
    const p = await db.query(`SELECT id FROM portfolios WHERE user_id = $1 ORDER BY created_at ASC LIMIT 1`, [userId]);
    let portfolioId = (p.rows[0] as { id: number } | undefined)?.id;
    if (portfolioId == null) {
      const created = await db.query(
        `INSERT INTO portfolios (user_id, name, description) VALUES ($1, 'My Portfolio', 'Default portfolio') RETURNING id`,
        [userId],
      );
      portfolioId = (created.rows[0] as { id: number }).id;
    }
    await db.query(
      `DELETE FROM holdings WHERE user_id = $1 AND broker_source = 'questrade' AND plaid_account_id IS NULL`,
      [userId],
    );
    for (const h of holdings) {
      // No cost from the broker: unknown (average_price 0, invested and pnl NULL), not "invested 0".
      const costKnown = h.averagePrice > 0;
      const invested = costKnown ? Math.round(h.shares * h.averagePrice * 100) / 100 : null;
      const value = Math.round(h.shares * (h.currentPrice ?? h.averagePrice) * 100) / 100;
      await db.query(
        `INSERT INTO holdings
           (user_id, portfolio_id, symbol, company_name, shares, average_price, current_price, currency,
            broker_source, account_name, institution_name, total_invested, current_value, pnl, account_type)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'questrade', $9, 'Questrade', $10, $11, $12, $13)`,
        [
          userId,
          portfolioId,
          h.symbol,
          h.companyName,
          h.shares,
          h.averagePrice,
          h.currentPrice,
          h.currency,
          `Questrade ${h.accounts.join(', ')}`.slice(0, 255),
          invested,
          value,
          invested != null ? Math.round((value - invested) * 100) / 100 : null,
          // The broker's own account type (TFSA, RRSP, Margin ...) as a key;
          // 'mixed' when the position adds up accounts of different types.
          mergeAccountTypes(h.accounts),
        ],
      );
    }
    await db.query(`DELETE FROM bank_accounts WHERE user_id = $1 AND source = 'questrade'`, [userId]);
    for (const c of cash) {
      await db.query(
        `INSERT INTO bank_accounts
           (id, user_id, bank_name, account_type, account_number_last4, currency, current_balance,
            source, source_metadata, is_active, last_synced)
         VALUES ($1, $2, 'Questrade', 'brokerage_cash', $3, $4, $5, 'questrade', $6::jsonb, true, CURRENT_TIMESTAMP)`,
        [
          `qt-${c.accountNumber}-${c.currency}`.slice(0, 50),
          userId,
          c.accountNumber.slice(-4),
          c.currency,
          c.cash,
          JSON.stringify({ feature: 'cash', accountName: `Questrade ${c.accountType} cash` }),
        ],
      );
    }
  });
}

/** Disconnect: forget tokens and remove Questrade holdings and cash. */
export async function disconnectQuestrade(pool: SpendingPool, userId: string): Promise<void> {
  await withTransaction(pool, async (db) => {
    await db.query(
      `UPDATE broker_connections
          SET connected = false, disconnected_at = CURRENT_TIMESTAMP, access_token_encrypted = NULL,
              refresh_token_encrypted = NULL, api_server = NULL, updated_at = CURRENT_TIMESTAMP
        WHERE user_id = $1 AND broker_type = 'questrade'`,
      [userId],
    );
    await db.query(`DELETE FROM holdings WHERE user_id = $1 AND broker_source = 'questrade' AND plaid_account_id IS NULL`, [userId]);
    await db.query(`DELETE FROM bank_accounts WHERE user_id = $1 AND source = 'questrade'`, [userId]);
  });
}

export async function questradeStatus(db: SpendingDb, userId: string) {
  const r = await db.query(
    `SELECT connected, last_sync_at, last_error_code, disconnected_at,
            (SELECT COUNT(*)::int FROM holdings h WHERE h.user_id = $1 AND h.broker_source = 'questrade') AS holdings
       FROM broker_connections WHERE user_id = $1 AND broker_type = 'questrade'`,
    [userId],
  );
  const row = r.rows[0] as Record<string, unknown> | undefined;
  if (!row) return { connected: false, needsReconnect: false, lastSyncAt: null, holdings: 0, disconnectedAt: null };
  return {
    connected: row.connected === true,
    needsReconnect: row.last_error_code === 'TOKEN_INVALID',
    lastSyncAt: row.last_sync_at ? new Date(String(row.last_sync_at)).toISOString() : null,
    holdings: Number(row.holdings ?? 0),
    // Set once the user disconnects: the web app keeps a "Disconnected" row.
    disconnectedAt:
      row.connected === true || !row.disconnected_at ? null : new Date(String(row.disconnected_at)).toISOString(),
  };
}

/** Every connected user, for the daily keep-alive sync. */
export async function connectedQuestradeUsers(db: SpendingDb): Promise<string[]> {
  const r = await db.query(
    `SELECT user_id FROM broker_connections
      WHERE broker_type = 'questrade' AND connected = true AND refresh_token_encrypted IS NOT NULL`,
  );
  return (r.rows as Array<{ user_id: string }>).map((x) => String(x.user_id));
}
