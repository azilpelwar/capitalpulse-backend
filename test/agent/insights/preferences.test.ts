/**
 * GET/POST /insights/preferences: fixed contract
 *   { dismissed: string[], muted: string[] }
 */
import type { Client } from 'pg';
import { handleInsightPreferences } from '../../../src/agent/handlers/insightPreferences';
import { MAX_DISMISSED, preferenceKeyError } from '../../../src/agent/insights/preferences';
import type { SpendingDb } from '../../../src/agent/spending/db';
import { httpEvent, noDb } from '../spending/httpEvent';
import { asDb, closeSpendingDb, openSpendingDb, shouldRunSpendingDb, SPEND_USER } from '../spending/spendingDb';

if (process.env.CI === 'true' && !shouldRunSpendingDb) {
  throw new Error('preferences.test: CI=true but DB gate is off');
}

const PATH = '/insights/preferences';

describe('insight preferences validation (no DB)', () => {
  const post = (body: unknown, userId: string | undefined = 'u') =>
    handleInsightPreferences(httpEvent({ method: 'POST', path: PATH, body, ...(userId ? { userId } : {}) }), { db: noDb });

  it('401 without the authorizer user', async () => {
    expect((await handleInsightPreferences(httpEvent({ method: 'GET', path: PATH }), { db: noDb })).statusCode).toBe(401);
    expect((await handleInsightPreferences(httpEvent({ method: 'POST', path: PATH, body: { action: 'dismiss', key: 'a' } }), { db: noDb })).statusCode).toBe(401);
  });

  it('400 for a bad action, key or body', async () => {
    for (const body of [
      {},
      { action: 'delete', key: 'price_increase:rec_1:2026-12-01' },
      { action: 'dismiss' },
      { action: 'dismiss', key: '' },
      { action: 'dismiss', key: 42 },
      { action: 'dismiss', key: 'a'.repeat(161) },
      { action: 'dismiss', key: 'has space' },
      { action: 'dismiss', key: "x'; DROP TABLE users; --" },
      { action: 'dismiss', key: '<script>' },
      { action: 'restore', key: ':leading' },
      { action: 'mute', key: 'Price Increase' },
      { action: 'mute', key: 'price_increase:rec_1' },
      { action: 'unmute', key: 'a'.repeat(65) },
    ]) {
      const res = await post(body);
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body)).toMatchObject({ error: { code: 'INVALID_INPUT' } });
    }
    const raw = await handleInsightPreferences(httpEvent({ method: 'POST', path: PATH, userId: 'u', rawBody: '{not json' }), { db: noDb });
    expect(raw.statusCode).toBe(400);
    const put = await handleInsightPreferences(httpEvent({ method: 'PUT', path: PATH, userId: 'u', body: {} }), { db: noDb });
    expect(put.statusCode).toBe(400);
  });

  it('accepts the ids the insight endpoints produce and any lower-case rule kind', () => {
    for (const id of [
      'price_increase:rec_0123456789abcdef:2026-11-05',
      'duplicate_charge:0123456789ab:2026-12-15:4210',
      'category_high:c_pets:2026-12',
      'fx_fee:CAD:2026-12',
      'a'.repeat(160),
    ]) {
      expect(preferenceKeyError('dismiss', id)).toBeNull();
      expect(preferenceKeyError('restore', id)).toBeNull();
    }
    expect(preferenceKeyError('mute', 'price_increase')).toBeNull();
    expect(preferenceKeyError('unmute', 'a_rule_added_next_year')).toBeNull();
  });
});

(shouldRunSpendingDb ? describe : describe.skip)('insight preferences (Postgres)', () => {
  let c: Client;
  let db: SpendingDb;

  const get = async (userId: string) => {
    const res = await handleInsightPreferences(httpEvent({ method: 'GET', path: PATH, userId }), { db });
    expect(res.statusCode).toBe(200);
    return JSON.parse(res.body) as unknown;
  };
  const post = async (userId: string, action: string, key: string) => {
    const res = await handleInsightPreferences(httpEvent({ method: 'POST', path: PATH, userId, body: { action, key } }), { db });
    expect(res.statusCode).toBe(200);
    return JSON.parse(res.body) as unknown;
  };

  beforeAll(async () => {
    c = await openSpendingDb();
    db = asDb(c);
  });

  beforeEach(async () => {
    await c.query(`DELETE FROM insight_preferences WHERE user_id = ANY($1::text[])`, [[SPEND_USER.A, SPEND_USER.B]]);
  });

  afterAll(async () => {
    await closeSpendingDb();
  });

  it('starts empty with exactly the two lists', async () => {
    expect(await get(SPEND_USER.A)).toEqual({ dismissed: [], muted: [] });
  });

  it('dismiss / restore and mute / unmute, idempotent, returning the same shape', async () => {
    const id = 'price_increase:rec_0123456789abcdef:2026-11-05';
    expect(await post(SPEND_USER.A, 'dismiss', id)).toEqual({ dismissed: [id], muted: [] });
    expect(await post(SPEND_USER.A, 'dismiss', id)).toEqual({ dismissed: [id], muted: [] });
    expect(await post(SPEND_USER.A, 'mute', 'renewal_due')).toEqual({ dismissed: [id], muted: ['renewal_due'] });
    // The same text can be both a dismissed id and a muted kind without clashing.
    expect(await post(SPEND_USER.A, 'dismiss', 'renewal_due')).toEqual({ dismissed: [id, 'renewal_due'], muted: ['renewal_due'] });
    expect(await post(SPEND_USER.A, 'restore', 'renewal_due')).toEqual({ dismissed: [id], muted: ['renewal_due'] });
    expect(await get(SPEND_USER.A)).toEqual({ dismissed: [id], muted: ['renewal_due'] });

    // Another user is unaffected and cannot remove A's entries.
    expect(await get(SPEND_USER.B)).toEqual({ dismissed: [], muted: [] });
    expect(await post(SPEND_USER.B, 'restore', id)).toEqual({ dismissed: [], muted: [] });
    expect(await post(SPEND_USER.B, 'unmute', 'renewal_due')).toEqual({ dismissed: [], muted: [] });
    expect(await get(SPEND_USER.A)).toEqual({ dismissed: [id], muted: ['renewal_due'] });

    expect(await post(SPEND_USER.A, 'unmute', 'renewal_due')).toEqual({ dismissed: [id], muted: [] });
    expect(await post(SPEND_USER.A, 'restore', id)).toEqual({ dismissed: [], muted: [] });
    expect(await post(SPEND_USER.A, 'restore', id)).toEqual({ dismissed: [], muted: [] });
  });

  it('keeps only the newest dismissals beyond the cap', async () => {
    await c.query(
      `INSERT INTO insight_preferences (user_id, kind, key, created_at)
       SELECT $1, 'dismissed', 'old:' || g, now() - interval '1 day' + g * interval '1 second'
         FROM generate_series(1, $2::int) g`,
      [SPEND_USER.A, MAX_DISMISSED],
    );
    const out = (await post(SPEND_USER.A, 'dismiss', 'new:1')) as { dismissed: string[] };
    expect(out.dismissed).toHaveLength(MAX_DISMISSED);
    expect(out.dismissed).toContain('new:1');
    expect(out.dismissed).not.toContain('old:1');
    expect(out.dismissed).toContain('old:2');
  });
});
