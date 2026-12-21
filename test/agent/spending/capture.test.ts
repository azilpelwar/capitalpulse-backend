/**
 * iPhone capture: Wallet/SMS parsing, shortcut dedupe tolerance, the token
 * ingest route and the Clerk setup routes. Pure cases need no DB; the rest
 * run on the CI Postgres. Synthetic data only.
 */
import type { APIGatewayProxyEvent } from 'aws-lambda';
import { handleCaptureTokens, shortcutUrl } from '../../../src/agent/handlers/captureTokens';
import { handleSpendingCapture, normalizeCaptureBody } from '../../../src/agent/handlers/spendingCapture';
import {
  captureFingerprint,
  ingestCapture,
  isIgnorableSms,
  parseMoney,
  parseSms,
  parseWallet,
} from '../../../src/agent/spending/capture';
import type { SpendingDb } from '../../../src/agent/spending/db';
import { rowsMatch, type ReconcileRow } from '../../../src/agent/spending/reconcile';
import { loadSpendingSummary } from '../../../src/agent/spending/summary';
import { asDb, closeSpendingDb, openSpendingDb, shouldRunSpendingDb, SPEND_USER } from './spendingDb';

if (process.env.CI === 'true' && !shouldRunSpendingDb) {
  throw new Error('capture.test: CI=true but DB gate is off');
}

const TZ = 'America/Toronto';
const NOW = new Date('2026-12-20T17:00:00Z');

function event(args: {
  method: string;
  path: string;
  userId?: string;
  body?: unknown;
  headers?: Record<string, string>;
  id?: string;
}): APIGatewayProxyEvent {
  return {
    body: args.body === undefined ? null : JSON.stringify(args.body),
    headers: args.headers ?? {},
    multiValueHeaders: {},
    httpMethod: args.method,
    isBase64Encoded: false,
    path: args.path,
    pathParameters: args.id ? { id: args.id } : null,
    queryStringParameters: null,
    multiValueQueryStringParameters: null,
    stageVariables: null,
    resource: args.path,
    requestContext: {
      authorizer: args.userId ? { userId: args.userId } : null,
      requestId: 'req-capture',
    },
  } as unknown as APIGatewayProxyEvent;
}

const noDb: SpendingDb = {
  query: async () => {
    throw new Error('DB must not be called');
  },
};
const ON = { SPENDING_CAPTURE_ENABLED: 'true' };
const GOOD_TOKEN = 'A'.repeat(43);

describe('capture parsing', () => {
  it('parses money in common formats', () => {
    expect(parseMoney('$12.34')).toEqual({ amount: 12.34, currency: null });
    expect(parseMoney('CA$1,234.50')).toEqual({ amount: 1234.5, currency: 'CAD' });
    expect(parseMoney('US$9.99')).toEqual({ amount: 9.99, currency: 'USD' });
    expect(parseMoney('₹ 1,00,000')).toEqual({ amount: 100000, currency: 'INR' });
    expect(parseMoney('12,34 €')).toEqual({ amount: 12.34, currency: 'EUR' });
    expect(parseMoney(7.5)).toEqual({ amount: 7.5, currency: null });
    expect(parseMoney('')).toBeNull();
    expect(parseMoney('free')).toBeNull();
    expect(parseMoney(0)).toBeNull();
  });

  it('reads a Wallet tap as a purchase, with last 4 from the card name', () => {
    const t = parseWallet(
      { kind: 'wallet', amount: '$14.62', merchant: ' Example Coffee ', card: 'Example Visa •••• 1234', date: '2026-12-19' },
      'CAD',
      TZ,
      NOW,
    );
    expect(t).toEqual({
      date: '2026-12-19',
      amount: 14.62,
      currency: 'CAD',
      direction: 'debit',
      merchant: 'Example Coffee',
      card: 'Example Visa •••• 1234',
      last4: '1234',
    });
    // Missing or bad date falls back to today in the caller's zone.
    expect(parseWallet({ kind: 'wallet', amount: '5', date: 'yesterday' }, 'CAD', TZ, NOW)?.date).toBe('2026-12-20');
    expect(parseWallet({ kind: 'wallet', amount: 'n/a' }, 'CAD', TZ, NOW)).toBeNull();
  });

  it('reads bank text alerts with simple rules', () => {
    const purchase = parseSms(
      { kind: 'sms', text: 'Example Bank: A purchase of $40.00 was made on card ending 1234 at EXAMPLE BOOKS on Dec 18.' },
      'CAD',
      TZ,
      NOW,
    );
    expect(purchase).toMatchObject({ amount: 40, direction: 'debit', merchant: 'EXAMPLE BOOKS', last4: '1234', currency: 'CAD' });

    const inr = parseSms(
      { kind: 'sms', text: 'Rs.1,250.00 debited from A/c XX9876 towards EXAMPLE MART on 19-12-26.' },
      'CAD',
      TZ,
      NOW,
    );
    expect(inr).toMatchObject({ amount: 1250, currency: 'INR', direction: 'debit', merchant: 'EXAMPLE MART', last4: '9876' });

    const refund = parseSms({ kind: 'sms', text: 'A refund of $12.00 from EXAMPLE STORE was credited to your card.' }, 'CAD', TZ, NOW);
    expect(refund?.direction).toBe('credit');

    expect(parseSms({ kind: 'sms', text: 'Your balance is low.' }, 'CAD', TZ, NOW)).toBeNull();
  });

  it('never keeps sign-in codes', () => {
    expect(isIgnorableSms('Your one-time passcode is 123456. Do not share it.')).toBe(true);
    expect(isIgnorableSms('A purchase of $5.00 was made at EXAMPLE')).toBe(false);
  });

  it('fingerprints identical posts the same', () => {
    const a = captureFingerprint({ kind: 'wallet', amount: '$5', merchant: 'X', date: '2026-12-20' });
    expect(a).toBe(captureFingerprint({ kind: 'wallet', amount: '$5', merchant: 'x', date: '2026-12-20' }));
    expect(a).not.toBe(captureFingerprint({ kind: 'wallet', amount: '$6', merchant: 'X', date: '2026-12-20' }));
  });
});

describe('reconcile: phone rows', () => {
  const base: ReconcileRow = {
    id: 's1',
    source: 'shortcut',
    date: '2026-12-10',
    amountCents: 2000,
    direction: 'debit',
    currency: 'CAD',
    last4: null,
    merchant: 'Example Diner',
    isDuplicate: false,
  };
  const plaid = (over: Partial<ReconcileRow>): ReconcileRow => ({ ...base, id: 'p1', source: 'plaid', merchant: 'EXAMPLE DINER #12', ...over });

  it('matches a tap to a posted charge that later grew by a tip, when merchants share a word', () => {
    expect(rowsMatch(base, plaid({ amountCents: 2000 }))).toBe(true);
    expect(rowsMatch(base, plaid({ amountCents: 2300 }))).toBe(true);
    expect(rowsMatch(base, plaid({ amountCents: 2600 }))).toBe(false); // > 20%
    expect(rowsMatch(base, plaid({ amountCents: 2300, merchant: 'OTHER PLACE' }))).toBe(false);
  });

  it('keeps exact matching for other sources', () => {
    const gmail = { ...base, id: 'g1', source: 'gmail' as const };
    expect(rowsMatch(gmail, plaid({ amountCents: 2300 }))).toBe(false);
  });
});

describe('capture handlers without a DB', () => {
  it('ingest is 404 unless SPENDING_CAPTURE_ENABLED is "true"', async () => {
    const r = await handleSpendingCapture(event({ method: 'POST', path: '/spending/capture' }), { db: noDb, env: {} });
    expect(r.statusCode).toBe(404);
  });

  it('ingest: missing or malformed token is 401', async () => {
    const body = { kind: 'wallet', amount: '1' };
    const none = await handleSpendingCapture(event({ method: 'POST', path: '/spending/capture', body }), { db: noDb, env: ON });
    expect(none.statusCode).toBe(401);
    const bad = await handleSpendingCapture(
      event({ method: 'POST', path: '/spending/capture', body, headers: { 'X-Capture-Token': 'short' } }),
      { db: noDb, env: ON },
    );
    expect(bad.statusCode).toBe(401);
  });

  it('ingest validates the body before touching the DB', async () => {
    const r = await handleSpendingCapture(
      event({ method: 'POST', path: '/spending/capture', body: { kind: 'email' }, headers: { 'x-capture-token': GOOD_TOKEN } }),
      { db: noDb, env: ON },
    );
    expect(r.statusCode).toBe(400);
  });

  it('ingest CORS allows the token header; 5xx never leaks error text', async () => {
    const boom: SpendingDb = { query: async () => { throw new Error('secret detail'); } };
    const r = await handleSpendingCapture(
      event({ method: 'POST', path: '/spending/capture', body: { kind: 'wallet', amount: '1' }, headers: { 'X-Capture-Token': GOOD_TOKEN } }),
      { db: boom, env: ON },
    );
    expect(r.statusCode).toBe(500);
    expect(r.body).not.toContain('secret');
    expect(String(r.headers?.['Access-Control-Allow-Headers'])).toContain('X-Capture-Token');
  });

  it('reads the shared Shortcut shape: tap, text, or a setup test', () => {
    expect(normalizeCaptureBody({ kind: 'auto', amount: '$4.50', merchant: 'Example Cafe', card: 'Visa', text: '' })).toEqual({
      kind: 'wallet',
      amount: '$4.50',
      merchant: 'Example Cafe',
      card: 'Visa',
    });
    expect(normalizeCaptureBody({ amount: '', merchant: '', text: 'Purchase of $5.00 at Example Shop' })).toEqual({
      kind: 'sms',
      text: 'Purchase of $5.00 at Example Shop',
    });
    expect(normalizeCaptureBody({ kind: 'auto', amount: '', text: ' ' })).toBe('ping');
    expect(normalizeCaptureBody({})).toBe('ping');
    expect(normalizeCaptureBody({ kind: 'wallet', amount: '1' })).toEqual({ kind: 'wallet', amount: '1' });
    expect(normalizeCaptureBody(null)).toBeNull();
  });

  it('passes on only iCloud Shortcut links', () => {
    expect(shortcutUrl({ CAPTURE_SHORTCUT_URL: 'https://www.icloud.com/shortcuts/abc123DEF' })).toBe(
      'https://www.icloud.com/shortcuts/abc123DEF',
    );
    expect(shortcutUrl({ CAPTURE_SHORTCUT_URL: 'https://evil.example/shortcuts/abc' })).toBeNull();
    expect(shortcutUrl({})).toBeNull();
  });

  it('a setup test with a bad token is still 401', async () => {
    const r = await handleSpendingCapture(
      event({ method: 'POST', path: '/spending/capture', body: { kind: 'auto' }, headers: { 'X-Capture-Token': 'short' } }),
      { db: noDb, env: ON },
    );
    expect(r.statusCode).toBe(401);
  });

  it('setup routes are 401 without a user and validate input', async () => {
    expect((await handleCaptureTokens(event({ method: 'GET', path: '/spending/capture-tokens' }), { db: noDb })).statusCode).toBe(401);
    const bad = await handleCaptureTokens(
      event({ method: 'POST', path: '/spending/capture-tokens', userId: 'u', body: { label: '' } }),
      { db: noDb },
    );
    expect(bad.statusCode).toBe(400);
    const badId = await handleCaptureTokens(
      event({ method: 'POST', path: '/spending/capture/review/{id}/dismiss', userId: 'u', id: 'nope' }),
      { db: noDb },
    );
    expect(badId.statusCode).toBe(400);
  });
});

(shouldRunSpendingDb ? describe : describe.skip)('capture (Postgres)', () => {
  afterAll(async () => {
    await closeSpendingDb();
  });

  it('token flow: create once, ingest for the owner only, revoke stops it', async () => {
    const c = await openSpendingDb();
    const db = asDb(c);
    const created = await handleCaptureTokens(
      event({ method: 'POST', path: '/spending/capture-tokens', userId: SPEND_USER.A, body: { label: 'My iPhone' } }),
      { db },
    );
    expect(created.statusCode).toBe(201);
    const { id, token } = JSON.parse(created.body) as { id: string; token: string };
    const stored = await c.query(`SELECT token_hash FROM capture_tokens WHERE id = $1`, [id]);
    expect(stored.rows[0].token_hash).not.toBe(token);

    const post = (body: unknown) =>
      handleSpendingCapture(event({ method: 'POST', path: '/spending/capture', body, headers: { 'X-Capture-Token': token } }), {
        db,
        env: ON,
        now: () => NOW,
      });
    const tap = { kind: 'wallet', amount: '$9.50', merchant: 'Example Bakery', card: 'Example Card', date: '2026-12-20' };
    // A manual run of the shared Shortcut is a setup test: 200, nothing stored, token marked used.
    const ping = await post({ kind: 'auto', amount: '', text: '' });
    expect(JSON.parse(ping.body)).toEqual({ status: 'connected' });
    const used = await c.query(`SELECT last_used_at FROM capture_tokens WHERE id = $1`, [id]);
    expect(used.rows[0].last_used_at).not.toBeNull();
    const first = await post(tap);
    expect(first.statusCode).toBe(201);
    expect(JSON.parse(first.body)).toEqual({ status: 'added', duplicate: false });
    // A Shortcut retry of the same tap is ignored.
    expect(JSON.parse((await post(tap)).body)).toMatchObject({ status: 'repeat' });
    // Codes are never stored.
    expect(JSON.parse((await post({ kind: 'sms', text: 'Your verification code is 111222' })).body)).toMatchObject({ status: 'ignored' });
    // Unreadable alerts go to the review list.
    expect(JSON.parse((await post({ kind: 'sms', text: 'Your statement is ready.' })).body)).toMatchObject({ status: 'unmatched' });

    // The shared Shortcut's tap shape lands as a wallet purchase.
    expect((await post({ kind: 'auto', amount: '$3.25', merchant: 'Example Kiosk', card: '', text: '' })).statusCode).toBe(201);

    const rows = await c.query(`SELECT user_id, source, amount::float AS amount FROM bank_transactions WHERE source = 'shortcut' AND user_id = ANY($1::text[]) ORDER BY amount DESC`, [
      [SPEND_USER.A, SPEND_USER.B],
    ]);
    expect(rows.rows).toEqual([
      { user_id: SPEND_USER.A, source: 'shortcut', amount: 9.5 },
      { user_id: SPEND_USER.A, source: 'shortcut', amount: 3.25 },
    ]);

    // Review list is the caller's only; dismiss clears the text.
    const other = await handleCaptureTokens(event({ method: 'GET', path: '/spending/capture/review', userId: SPEND_USER.B }), { db });
    expect(JSON.parse(other.body).items).toEqual([]);
    const review = await handleCaptureTokens(event({ method: 'GET', path: '/spending/capture/review', userId: SPEND_USER.A }), { db });
    const items = JSON.parse(review.body).items as Array<{ id: string; text: string }>;
    expect(items.map((i) => i.text)).toEqual(['Your statement is ready.']);
    const wrongUser = await handleCaptureTokens(
      event({ method: 'POST', path: '/spending/capture/review/{id}/dismiss', userId: SPEND_USER.B, id: items[0]!.id }),
      { db },
    );
    expect(wrongUser.statusCode).toBe(404);
    const dismissed = await handleCaptureTokens(
      event({ method: 'POST', path: '/spending/capture/review/{id}/dismiss', userId: SPEND_USER.A, id: items[0]!.id }),
      { db },
    );
    expect(dismissed.statusCode).toBe(200);

    // Another user can't revoke it; the owner can, and then ingest is 401.
    const notMine = await handleCaptureTokens(
      event({ method: 'DELETE', path: '/spending/capture-tokens/{id}', userId: SPEND_USER.B, id }),
      { db },
    );
    expect(notMine.statusCode).toBe(404);
    await handleCaptureTokens(event({ method: 'DELETE', path: '/spending/capture-tokens/{id}', userId: SPEND_USER.A, id }), { db });
    expect((await post({ kind: 'wallet', amount: '1' })).statusCode).toBe(401);
  });

  it('counts a purchase once when a tap, a Gmail alert and Plaid all see it', async () => {
    const c = await openSpendingDb();
    const db = asDb(c);
    const user = SPEND_USER.A;

    // Tap first (seconds after paying), $20 before tip.
    const tap = await ingestCapture(
      db,
      user,
      { kind: 'wallet', amount: '$20.00', merchant: 'Example Diner', card: 'Example Card', date: '2026-12-18' },
      { tz: TZ, now: NOW },
    );
    expect(tap).toEqual({ status: 'added', duplicate: false });

    // Gmail alert for the same charge with tip, then Plaid posts it a day later.
    await c.query(
      `INSERT INTO bank_accounts (id, user_id, bank_name, account_type, account_number_last4, currency, source, source_metadata)
       VALUES ('ba_gm_cap', $1, 'Example Bank', 'credit_card', '1234', 'CAD', 'gmail', '{"feature":"spending"}')`,
      [user],
    );
    await c.query(
      `INSERT INTO bank_transactions (id, bank_account_id, user_id, transaction_date, description, merchant_name, amount, transaction_type, category, source, external_id, spend_kind)
       VALUES ('bt_gm_cap', 'ba_gm_cap', $1, '2026-12-18', 'EXAMPLE DINER', 'EXAMPLE DINER', 23.00, 'debit', 'dining', 'gmail', 'gm_cap', 'purchase')`,
      [user],
    );
    await c.query(
      `INSERT INTO bank_accounts (id, user_id, bank_name, account_type, account_number_last4, currency, source, source_metadata, plaid_account_id)
       VALUES ('ba_pl_cap', $1, 'Example Bank', 'credit_card', '1234', 'CAD', 'plaid', '{"feature":"spending"}', 'acc_cap')`,
      [user],
    );
    await c.query(
      `INSERT INTO bank_transactions (id, bank_account_id, user_id, transaction_date, description, merchant_name, amount, transaction_type, category, source, external_id, spend_kind)
       VALUES ('bt_pl_cap', 'ba_pl_cap', $1, '2026-12-19', 'EXAMPLE DINER #12', 'EXAMPLE DINER #12', 23.00, 'debit', 'dining', 'plaid', 'pl_cap', 'purchase')`,
      [user],
    );
    // Re-run reconcile via another (unrelated) tap.
    await ingestCapture(db, user, { kind: 'wallet', amount: '3.00', merchant: 'Example Kiosk', date: '2026-12-19' }, { tz: TZ, now: NOW });

    const flags = await c.query(
      `SELECT source, is_duplicate, duplicate_of FROM bank_transactions
        WHERE user_id = $1 AND (merchant_name ILIKE '%diner%') ORDER BY source`,
      [user],
    );
    expect(flags.rows).toEqual([
      { source: 'gmail', is_duplicate: true, duplicate_of: 'bt_pl_cap' },
      { source: 'plaid', is_duplicate: false, duplicate_of: null },
      { source: 'shortcut', is_duplicate: true, duplicate_of: 'bt_pl_cap' },
    ]);

    const summary = await loadSpendingSummary(db, user, NOW, TZ);
    expect(summary.month.total).toBeCloseTo(26, 2); // 23 (Plaid) + 3 (kiosk tap)
    expect(summary.month.count).toBe(2);
  });
});
