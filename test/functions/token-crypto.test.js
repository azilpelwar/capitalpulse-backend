/** src/shared/token-crypto.js: AES-256-GCM round trip, tamper detection, legacy passthrough. */
const { encryptToken, decryptToken, isEncrypted } = require('../../src/shared/token-crypto');

const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);
let savedKey;

beforeEach(() => {
  savedKey = process.env.TOKEN_ENCRYPTION_KEY;
  process.env.TOKEN_ENCRYPTION_KEY = KEY_A;
});
afterEach(() => {
  process.env.TOKEN_ENCRYPTION_KEY = savedKey;
});

test('round trip, and the stored value does not contain the token', async () => {
  const stored = await encryptToken('access-sandbox-abc123');
  expect(isEncrypted(stored)).toBe(true);
  expect(stored).toMatch(/^enc:v1:[^:]+:[^:]+:[^:]+$/);
  expect(stored).not.toContain('access-sandbox-abc123');
  await expect(decryptToken(stored)).resolves.toBe('access-sandbox-abc123');
});

test('a fresh IV each time: same token encrypts to different values', async () => {
  const a = await encryptToken('same-token');
  const b = await encryptToken('same-token');
  expect(a).not.toBe(b);
});

test('legacy plaintext is returned unchanged; encrypting twice does not double-wrap', async () => {
  await expect(decryptToken('access-sandbox-legacy')).resolves.toBe('access-sandbox-legacy');
  const once = await encryptToken('t');
  await expect(encryptToken(once)).resolves.toBe(once);
});

test('a tampered value or the wrong key fails, without echoing the input', async () => {
  const stored = await encryptToken('secret-token-value');
  const parts = stored.split(':');
  const ct = Buffer.from(parts[4], 'base64');
  ct[0] ^= 0xff;
  parts[4] = ct.toString('base64');
  await expect(decryptToken(parts.join(':'))).rejects.toThrow('decryptToken: authentication failed');

  process.env.TOKEN_ENCRYPTION_KEY = KEY_B;
  const err = await decryptToken(stored).catch((e) => e);
  expect(err.message).toBe('decryptToken: authentication failed');
  expect(err.message).not.toContain('secret-token-value');
});

test('malformed values and a bad key are rejected', async () => {
  await expect(decryptToken('enc:v1:only-two:parts')).rejects.toThrow('malformed');
  await expect(encryptToken('')).rejects.toThrow('non-empty');
  process.env.TOKEN_ENCRYPTION_KEY = 'too-short';
  await expect(encryptToken('x')).rejects.toThrow('64 hex characters');
});

describe('scripts/encrypt-plaid-tokens', () => {
  jest.mock('../../src/database/connection', () => ({ getPool: jest.fn(), closePool: jest.fn() }));
  const { run } = require('../../scripts/encrypt-plaid-tokens');

  function fakePool(rows) {
    return {
      rows,
      query: jest.fn(async (text, params) => {
        if (text.startsWith('SELECT')) return { rows: rows.map((r) => ({ ...r })) };
        const row = rows.find((r) => r.id === params[1] && r.access_token === params[2]);
        if (row) row.access_token = params[0];
        return { rowCount: row ? 1 : 0 };
      }),
    };
  }

  test('dry run writes nothing; --apply encrypts only plaintext rows and is idempotent', async () => {
    const already = await encryptToken('token-two');
    const pool = fakePool([
      { id: 1, access_token: 'token-one' },
      { id: 2, access_token: already },
    ]);
    const log = jest.fn();

    await expect(run({ apply: false, pool, log })).resolves.toEqual({ total: 2, plaintext: 1, updated: 0 });
    expect(pool.rows[0].access_token).toBe('token-one');

    await expect(run({ apply: true, pool, log })).resolves.toEqual({ total: 2, plaintext: 1, updated: 1 });
    expect(isEncrypted(pool.rows[0].access_token)).toBe(true);
    await expect(decryptToken(pool.rows[0].access_token)).resolves.toBe('token-one');
    expect(pool.rows[1].access_token).toBe(already);

    await expect(run({ apply: true, pool, log })).resolves.toEqual({ total: 2, plaintext: 0, updated: 0 });
    expect(JSON.stringify(log.mock.calls)).not.toContain('token-one');
  });
});
