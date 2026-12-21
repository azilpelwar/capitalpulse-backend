/**
 * Clerk `user.deleted` -> usersModel.deleteUserWithRelatedRecords: every row
 * the user owns goes, links are ended at the source, and the event is a
 * harmless no-op once the user is already gone (self-serve deletion).
 * Real SQL against the disposable CI Postgres; outbound calls are fakes.
 */

const shouldRun = process.env.CI === 'true' || process.env.RUN_DB_SMOKE === '1';

(shouldRun ? describe : describe.skip)('user deletion from the Clerk webhook (Postgres)', () => {
    const db = require('../../src/database/connection');
    const usersModel = require('../../src/database/models/users');
    const userData = require('../../src/shared/user-data');
    const { seedFullUser, seedSecurity, KNOWN_USER_TABLES, SECRET_MARK } = require('../agent/account/seedUser');
    const userId = 'user_webhook_delete_a';
    const otherUser = 'user_webhook_delete_b';
    const SYMBOL = 'ZWEBH.TO';
    let client;
    let seeded;
    let spies = [];

    function fakes({ fail = false } = {}) {
        const calls = { plaid: [], google: [] };
        return {
            calls,
            deps: {
                plaid: {
                    itemRemove: async ({ access_token }) => {
                        calls.plaid.push(access_token);
                        if (fail) throw new Error('plaid down');
                        return {};
                    },
                },
                fetch: async (url, init) => {
                    calls.google.push(new URLSearchParams(String(init.body)).get('token'));
                    if (fail) throw new Error('offline');
                    return new Response('{}', { status: 200 });
                },
            },
        };
    }

    beforeAll(async () => {
        client = await db.getPool().connect();
    });

    beforeEach(async () => {
        await client.query(`DELETE FROM users WHERE user_id = ANY($1::text[])`, [[userId, otherUser]]);
        const securityId = await seedSecurity(client, SYMBOL);
        seeded = await seedFullUser(client, userId, 'hook-a', securityId);
        await seedFullUser(client, otherUser, 'hook-b', securityId);
        spies = [jest.spyOn(console, 'log').mockImplementation(() => {}), jest.spyOn(console, 'error').mockImplementation(() => {})];
    });

    afterEach(() => {
        spies.forEach((s) => s.mockRestore());
    });

    afterAll(async () => {
        await client.query(`DELETE FROM users WHERE user_id = ANY($1::text[])`, [[userId, otherUser]]);
        await client.query(`DELETE FROM securities WHERE market = 'CA' AND symbol = $1`, [SYMBOL]);
        client.release();
        await db.closePool();
    });

    test('removes every per-user row and ends the links at the source', async () => {
        const before = await userData.countUserRows(client, otherUser);
        expect(Object.keys(await userData.countUserRows(client, userId)).sort()).toEqual([...KNOWN_USER_TABLES].sort());

        const { deps, calls } = fakes();
        const summary = await usersModel.deleteUserWithRelatedRecords(userId, deps);

        expect(summary.userId).toBe(userId);
        expect(summary.sources).toEqual({ plaid: { removed: 2, failed: 0 }, google: { revoked: 1, failed: 0 } });
        expect(summary.deletedRecords).toMatchObject({ user: true, holdings: 1, portfolios: 1, brokerConnections: 2, bank_transactions: 1, plaid_items: 2 });
        expect([...calls.plaid].sort()).toEqual([...seeded.plaidAccessTokens].sort());
        expect(calls.google).toEqual([seeded.googleRefreshToken]);

        expect(await userData.countUserRows(client, userId)).toEqual({});
        expect(await userData.countUserRows(client, otherUser)).toEqual(before);
        const logged = JSON.stringify(spies.flatMap((s) => s.mock.calls));
        expect(logged).not.toContain(SECRET_MARK);
    });

    test('still deletes everything when the third parties cannot be reached', async () => {
        const { deps } = fakes({ fail: true });
        const summary = await usersModel.deleteUserWithRelatedRecords(userId, deps);
        expect(summary.sources).toEqual({ plaid: { removed: 0, failed: 2 }, google: { revoked: 0, failed: 1 } });
        expect(summary.deletedRecords.user).toBe(true);
        expect(await userData.countUserRows(client, userId)).toEqual({});
    });

    test('is a no-op for a user that is already gone (after self-serve deletion)', async () => {
        await usersModel.deleteUserWithRelatedRecords(userId, fakes().deps);
        const before = await userData.countUserRows(client, otherUser);
        const again = fakes();
        const summary = await usersModel.deleteUserWithRelatedRecords(userId, again.deps);
        expect(summary.deletedRecords).toEqual({ brokerConnections: 0, holdings: 0, portfolios: 0, user: false });
        expect(summary.sources).toEqual({ plaid: { removed: 0, failed: 0 }, google: { revoked: 0, failed: 0 } });
        expect(again.calls).toEqual({ plaid: [], google: [] });
        expect(await userData.countUserRows(client, otherUser)).toEqual(before);
    });
});
