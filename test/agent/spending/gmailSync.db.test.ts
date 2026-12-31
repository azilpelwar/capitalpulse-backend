/**
 * Gmail sync against the CI Postgres with a fake Gmail API: parse, store,
 * skip already-seen messages, backfill to done, and dedupe against Plaid
 * and statement rows. Synthetic data only.
 */
import type { GmailApi } from '../../../src/agent/spending/gmail/api';
import type { GmailMessage } from '../../../src/agent/spending/gmail/mime';
import type { APIGatewayProxyEvent } from 'aws-lambda';
import { handleGmail } from '../../../src/agent/handlers/gmail';
import { PARSE_REVISION } from '../../../src/agent/spending/gmail/parsers';
import { loadConnection, syncConnection } from '../../../src/agent/spending/gmail/sync';
import { importStatementRows } from '../../../src/agent/spending/statements';
import { loadSpendingSummary } from '../../../src/agent/spending/summary';
import { asDb, closeSpendingDb, openSpendingDb, shouldRunSpendingDb, SPEND_USER } from './spendingDb';

if (process.env.CI === 'true' && !shouldRunSpendingDb) {
  throw new Error('gmailSync.db.test: CI=true but DB gate is off');
}

const RBC_FROM = 'RBC Royal Bank Alerts <rbcroyalbankalerts@alerts.rbc.com>';

function alertHtml(amount: string, date: string, merchant: string): string {
  return `<html><body><p>As requested, we&rsquo;re letting you know that a purchase of $${amount} was made on your RBC Royal Bank credit card account ************1234 on ${date} towards ${merchant}.</p>
<table><tr><td><strong>Account:</strong></td><td>************1234</td></tr>
<tr><td><strong>Purchase Amount:</strong></td><td>$${amount}</td></tr>
<tr><td><strong>Transaction Date:</strong></td><td>${date}</td></tr>
<tr><td><strong>Transaction Description:</strong></td><td>${merchant}</td></tr></table></body></html>`;
}

function gmailEvent(method: string, path: string, userId: string, body?: unknown): APIGatewayProxyEvent {
  return {
    body: body === undefined ? null : JSON.stringify(body),
    headers: {},
    httpMethod: method,
    path,
    resource: path,
    pathParameters: null,
    queryStringParameters: null,
    requestContext: { authorizer: { userId }, requestId: 'req-gmail-db' },
  } as unknown as APIGatewayProxyEvent;
}

const RBC_AUTH =
  'mx.google.com; dkim=pass header.i=@alerts.rbc.com header.s=s1; spf=pass smtp.mailfrom=bounce@alerts.rbc.com; dmarc=pass (p=REJECT) header.from=alerts.rbc.com';

function message(
  id: string,
  subject: string,
  html: string,
  internalDate: number,
  opts: { auth?: string | null; labels?: string[]; extraHeaders?: Array<{ name: string; value: string }> } = {},
): GmailMessage {
  const auth = opts.auth === undefined ? RBC_AUTH : opts.auth;
  return {
    id,
    internalDate: String(internalDate),
    labelIds: opts.labels ?? ['INBOX'],
    payload: {
      mimeType: 'text/html',
      headers: [
        ...(auth ? [{ name: 'Authentication-Results', value: auth }] : []),
        ...(opts.extraHeaders ?? []),
        { name: 'From', value: RBC_FROM },
        { name: 'Subject', value: subject },
      ],
      body: { data: Buffer.from(html).toString('base64url') },
    },
  };
}

type FakeApi = GmailApi & { gets: string[]; queries: string[] };

function fakeApi(messages: GmailMessage[]): FakeApi {
  const byId = new Map(messages.map((m) => [m.id, m]));
  const ids = messages.map((m) => m.id);
  const api: FakeApi = {
    gets: [],
    queries: [],
    getProfile: async () => ({ emailAddress: 'someone@example.test' }),
    listMessages: async ({ q, pageToken }) => {
      api.queries.push(q);
      // Two pages so the resumable page-token path runs.
      if (!pageToken) return { ids: ids.slice(0, 2), nextPageToken: ids.length > 2 ? 'p2' : null };
      return { ids: ids.slice(2), nextPageToken: null };
    },
    getMessage: async (id) => {
      api.gets.push(id);
      const m = byId.get(id);
      if (!m) throw new Error('unknown id');
      return m;
    },
    getMetadata: async (id) => {
      const m = byId.get(id);
      if (!m) throw new Error('unknown id');
      return { ...m, payload: { headers: m.payload?.headers ?? [] } };
    },
    getAttachment: async () => ({ data: '' }),
  };
  return api;
}

(shouldRunSpendingDb ? describe : describe.skip)('gmail sync (Postgres)', () => {
  const NOW = Date.parse('2026-12-20T12:00:00Z');

  afterAll(async () => {
    await closeSpendingDb();
  });

  it('stores parsed alerts, queues unknown ones, skips seen ids, and dedupes against Plaid and statements', async () => {
    const c = await openSpendingDb();
    const db = asDb(c);
    const user = SPEND_USER.A;
    await c.query(
      `INSERT INTO gmail_connections (id, user_id, email_address, access_token, refresh_token, token_expiry, banks, sync_status)
       VALUES ('gc_test_a', $1, 'someone@example.test', 'x', 'y', now() + interval '1 hour', ARRAY['rbc'], 'active')`,
      [user],
    );
    // Plaid already has the coffee purchase (posted a day later).
    await c.query(
      `INSERT INTO bank_accounts (id, user_id, bank_name, account_type, account_number_last4, currency, source, source_metadata, plaid_account_id)
       VALUES ('ba_plaid_gm', $1, 'Example Bank', 'credit_card', '1234', 'CAD', 'plaid', '{"feature":"spending"}', 'acc_gm')`,
      [user],
    );
    await c.query(
      `INSERT INTO bank_transactions (id, bank_account_id, user_id, transaction_date, description, merchant_name, amount, transaction_type, category, category_source, source, external_id, spend_kind)
       VALUES ('bt_plaid_gm', 'ba_plaid_gm', $1, '2026-12-17', 'EXAMPLE COFFEE', 'EXAMPLE COFFEE', 14.62, 'debit', 'dining', 'rule', 'plaid', 'ext_gm', 'purchase')`,
      [user],
    );

    const api = fakeApi([
      message('m1', 'You made a purchase.', alertHtml('14.62', 'December 16, 2026', 'EXAMPLE COFFEE CO'), NOW - 3 * 86_400_000),
      message('m2', 'You made a purchase.', alertHtml('40.00', 'December 18, 2026', 'EXAMPLE BOOKS'), NOW - 86_400_000),
      message('m3', 'Something new from your bank', '<p>Unrecognised layout</p>', NOW - 3_600_000),
    ]);
    const fast = { api, now: () => NOW, sleep: async () => {}, minMsPerMessage: 0, deadline: NOW + 600_000 };

    const conn = await loadConnection(db, user);
    expect(conn).not.toBeNull();
    const first = await syncConnection(db, conn!, fast);
    expect(first).toMatchObject({ status: 'ok', fetched: 3, parsed: 2, unmatched: 1, backfill: 'done' });
    expect(api.queries[0]).toMatch(/^from:\(rbcroyalbankalerts@alerts\.rbc\.com\) after:\d+$/);

    const gmailRows = await c.query(
      `SELECT external_id, amount::float AS amount, is_duplicate, duplicate_of FROM bank_transactions
        WHERE user_id = $1 AND source = 'gmail' ORDER BY external_id`,
      [user],
    );
    expect(gmailRows.rows).toEqual([
      { external_id: 'm1', amount: 14.62, is_duplicate: true, duplicate_of: 'bt_plaid_gm' },
      { external_id: 'm2', amount: 40, is_duplicate: false, duplicate_of: null },
    ]);
    const seen = await c.query(`SELECT message_id, status FROM gmail_messages WHERE user_id = $1 ORDER BY message_id`, [user]);
    expect(seen.rows).toEqual([
      { message_id: 'm1', status: 'parsed' },
      { message_id: 'm2', status: 'parsed' },
      { message_id: 'm3', status: 'unmatched' },
    ]);

    // Second run: nothing is fetched again.
    api.gets.length = 0;
    const second = await syncConnection(db, (await loadConnection(db, user))!, fast);
    expect(second.fetched).toBe(0);
    expect(api.gets).toEqual([]);

    // A statement line for the books purchase outranks the Gmail alert; re-import is idempotent.
    const rows = [{ date: '2026-12-18', description: 'EXAMPLE BOOKS', amount: 40, direction: 'debit' as const }];
    const account = { bankName: 'RBC', accountType: 'credit_card' as const, last4: '1234', currency: 'CAD' };
    expect(await importStatementRows(db, user, account, rows)).toMatchObject({ imported: 1, skipped: 0 });
    expect(await importStatementRows(db, user, account, rows)).toMatchObject({ imported: 0, skipped: 1 });
    const m2 = await c.query(`SELECT is_duplicate FROM bank_transactions WHERE user_id = $1 AND external_id = 'm2'`, [user]);
    expect(m2.rows[0]).toEqual({ is_duplicate: true });

    // The month counts each purchase once: 14.62 (Plaid) + 40 (statement).
    const summary = await loadSpendingSummary(db, user, new Date(NOW), 'America/Toronto');
    expect(summary.month.total).toBeCloseTo(54.62, 2);
    expect(summary.month.count).toBe(2);
    expect(summary.recent.map((r) => r.amount).sort()).toEqual([14.62, 40]);
  });

  it('pairs card payments and own transfers, re-reads old review emails, and ignores a group', async () => {
    const c = await openSpendingDb();
    const db = asDb(c);
    const user = SPEND_USER.A;
    await c.query(
      `INSERT INTO gmail_connections (id, user_id, email_address, access_token, refresh_token, token_expiry, banks, sync_status, backfill_status)
       VALUES ('gc_test_b', $1, 'someone@example.test', 'x', 'y', now() + interval '1 hour', ARRAY['rbc'], 'active', 'done')`,
      [user],
    );
    const t = NOW - 86_400_000;
    const withdrawal = (amount: string) =>
      `<p>A withdrawal of $${amount} was debited from your bank account ********0001.</p><table><tr><td>Transaction Date:</td><td>December 19, 2026</td></tr></table>`;
    // An email an older parser left in review: re-read with the new one.
    await c.query(
      `INSERT INTO gmail_messages (user_id, message_id, bank_id, sender, subject, received_at, status, parse_revision)
       VALUES ($1, 'old1', 'rbc', 'rbcroyalbankalerts@alerts.rbc.com', 'Deposit Notice', now(), 'unmatched', 1),
              ($1, 'q1', 'rbc', 'rbcroyalbankalerts@alerts.rbc.com', 'Your request no. 11 is registered', now(), 'unmatched', $2),
              ($1, 'q2', 'rbc', 'rbcroyalbankalerts@alerts.rbc.com', 'Your request no. 12 is registered', now(), 'unmatched', $2)`,
      [user, PARSE_REVISION],
    );
    const api = fakeApi([
      message('w1', 'Withdrawal Warning', withdrawal('500.00'), t),
      message('p1', 'Payment Made', '<p>A payment for $500.00 has been made to your credit card ************1111.</p><table><tr><td>Transaction Date:</td><td>December 19, 2026</td></tr></table>', t),
      message('w2', 'Withdrawal Warning', withdrawal('75.00'), t),
      message('old1', 'Deposit Notice', '<p>A deposit of $75.00 was made to your bank account ********0002 on December 19, 2026.</p>', t),
      message('d2', 'Deposit Notice', '<p>A deposit of $900.00 was made to your bank account ********0002 on December 19, 2026.</p>', t),
    ]);
    // The search never returns old1; only the re-read fetches it.
    const list = api.listMessages;
    api.listMessages = async (args) => {
      const res = await list(args);
      return { ...res, ids: res.ids.filter((id) => id !== 'old1') };
    };
    const fast = { api, now: () => NOW, sleep: async () => {}, minMsPerMessage: 0, deadline: NOW + 600_000 };
    const out = await syncConnection(db, (await loadConnection(db, user))!, fast);
    expect(out.reparsed).toBe(1);

    const rows = await c.query(
      `SELECT external_id, spend_kind, paired_with IS NOT NULL AS paired FROM bank_transactions
        WHERE user_id = $1 AND source = 'gmail' ORDER BY external_id`,
      [user],
    );
    expect(rows.rows).toEqual([
      { external_id: 'd2', spend_kind: 'other', paired: false },
      { external_id: 'old1', spend_kind: 'transfer', paired: true },
      { external_id: 'p1', spend_kind: 'payment', paired: true },
      { external_id: 'w1', spend_kind: 'transfer', paired: true },
      { external_id: 'w2', spend_kind: 'transfer', paired: true },
    ]);
    const old = await c.query(`SELECT status, parse_revision FROM gmail_messages WHERE user_id = $1 AND message_id = 'old1'`, [user]);
    expect(old.rows[0]).toEqual({ status: 'parsed', parse_revision: PARSE_REVISION });

    const summary = await loadSpendingSummary(db, user, new Date(NOW), 'America/Toronto');
    expect(summary.month.total).toBe(0);
    // A deposit notice that doesn't say what came in is asked about, not counted as earned.
    expect(summary.moneyIn.month).toEqual({ total: 0, count: 0 });

    // Grouped review: the two "request registered" emails are one group; ignore it for good.
    const review = await handleGmail(gmailEvent('GET', '/gmail/review', user), { db });
    const body = JSON.parse(review.body) as { total: number; groups: Array<{ sender: string; subjectKey: string; count: number }> };
    expect(body.total).toBe(2);
    expect(body.groups).toHaveLength(1);
    const g = body.groups[0]!;
    expect(g.count).toBe(2);
    const ignore = await handleGmail(
      gmailEvent('POST', '/gmail/review/groups/ignore', user, { sender: g.sender, subjectKey: g.subjectKey, remember: true }),
      { db },
    );
    expect(JSON.parse(ignore.body)).toEqual({ updated: 2 });
    const rule = await c.query(`SELECT sender, subject_key FROM gmail_review_rules WHERE user_id = $1`, [user]);
    expect(rule.rows).toEqual([{ sender: 'rbcroyalbankalerts@alerts.rbc.com', subject_key: 'your request no. # is registered' }]);
    // Another user's group action touches nothing of user A's.
    const other = await handleGmail(
      gmailEvent('POST', '/gmail/review/groups/ignore', SPEND_USER.B, { sender: g.sender, subjectKey: g.subjectKey, remember: false }),
      { db },
    );
    expect(JSON.parse(other.body)).toEqual({ updated: 0 });

    // Disconnect: the connection goes, a "Disconnected" marker stays (name and date only).
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const gone = await handleGmail(gmailEvent('DELETE', '/gmail/connection', user), { db });
    expect(gone.statusCode).toBe(200);
    const status = JSON.parse((await handleGmail(gmailEvent('GET', '/gmail/status', user), { db })).body);
    expect(status.connected).toBe(false);
    expect(status.disconnected).toMatchObject({ email: 'someone@example.test' });
    expect(typeof status.disconnected.at).toBe('string');
    const otherStatus = JSON.parse((await handleGmail(gmailEvent('GET', '/gmail/status', SPEND_USER.B), { db })).body);
    expect(otherStatus.disconnected).toBeNull();
  });

  it('maps a new layout once from review, re-reads the group, and flags drift', async () => {
    const c = await openSpendingDb();
    const db = asDb(c);
    const user = SPEND_USER.A;
    await c.query(
      `INSERT INTO gmail_connections (id, user_id, email_address, access_token, refresh_token, token_expiry, banks, sync_status, backfill_status)
       VALUES ('gc_test_c', $1, 'someone@example.test', 'x', 'y', now() + interval '1 hour', ARRAY['rbc'], 'active', 'done')`,
      [user],
    );
    const layout = (amount: string, date: string) =>
      `<table><tr><td>Amount</td><td>$${amount}</td></tr><tr><td>Card</td><td>****1234</td></tr><tr><td>When</td><td>${date}</td></tr></table>`;
    const t = Date.now() - 2 * 86_400_000;
    const api = fakeApi([
      message('18aa0000n1', 'Card activity 1', layout('42.10', 'December 18, 2026'), t),
      message('18aa0000n2', 'Card activity 2', layout('9.99', 'December 19, 2026'), t),
    ]);
    // Two emails in a new layout land in review; RBC used to be read fine before.
    await c.query(
      `INSERT INTO gmail_messages (user_id, message_id, bank_id, sender, subject, received_at, status, parse_revision)
       VALUES ($1, '18aa0000n1', 'rbc', 'rbcroyalbankalerts@alerts.rbc.com', 'Card activity 1', now() - interval '2 days', 'unmatched', $2),
              ($1, '18aa0000n2', 'rbc', 'rbcroyalbankalerts@alerts.rbc.com', 'Card activity 2', now() - interval '1 day', 'unmatched', $2),
              ($1, '18aa0000old', 'rbc', 'rbcroyalbankalerts@alerts.rbc.com', 'You made a purchase.', now() - interval '60 days', 'parsed', $2)`,
      [user, PARSE_REVISION],
    );
    const deps = { db, sync: { api, now: () => Date.now(), sleep: async () => {}, minMsPerMessage: 0 } };

    const status = JSON.parse((await handleGmail(gmailEvent('GET', '/gmail/status', user), deps)).body) as {
      drift: Array<{ bankId: string; unmatchedRecent: number }>;
    };
    expect(status.drift).toEqual([expect.objectContaining({ bankId: 'rbc', unmatchedRecent: 2 })]);

    const previewEvent = { ...gmailEvent('GET', '/gmail/review/{id}/preview', user), pathParameters: { id: '18aa0000n1' } } as APIGatewayProxyEvent;
    const previewRes = await handleGmail(previewEvent, deps);
    expect(previewRes.statusCode).toBe(200);
    const preview = JSON.parse(previewRes.body) as {
      text: string;
      candidates: { amounts: Array<{ id: string; value: number }>; dates: Array<{ id: string }>; cards: Array<{ id: string }> };
    };
    expect(preview.text).toContain('42.10');
    expect(preview.candidates.amounts.map((a) => a.value)).toEqual([42.1]);

    const mapEvent = {
      ...gmailEvent('POST', '/gmail/review/{id}/map', user, {
        amount: preview.candidates.amounts[0]!.id,
        date: preview.candidates.dates[0]!.id,
        card: preview.candidates.cards[0]!.id,
        merchant: null,
        direction: 'debit',
        accountType: 'credit_card',
        kind: 'purchase',
      }),
      pathParameters: { id: '18aa0000n1' },
    } as APIGatewayProxyEvent;
    const mapped = await handleGmail(mapEvent, deps);
    expect(JSON.parse(mapped.body)).toEqual({ parsed: 2, remaining: 0 });

    const rows = await c.query(
      `SELECT external_id, amount::float AS amount, transaction_date::text AS date FROM bank_transactions
        WHERE user_id = $1 AND source = 'gmail' ORDER BY external_id`,
      [user],
    );
    expect(rows.rows).toEqual([
      { external_id: '18aa0000n1', amount: 42.1, date: '2026-12-18' },
      { external_id: '18aa0000n2', amount: 9.99, date: '2026-12-19' },
    ]);
    const stored = await c.query(`SELECT subject_key, template::text AS t FROM gmail_parse_templates WHERE user_id = $1`, [user]);
    expect(stored.rows[0].subject_key).toBe('card activity #');
    // Only where fields sit and the user's choices: no amounts or card digits.
    expect(stored.rows[0].t).not.toMatch(/42|9\.99|1234/);

    // Another user can't preview or map user A's email.
    const other = { ...gmailEvent('GET', '/gmail/review/{id}/preview', SPEND_USER.B), pathParameters: { id: '18aa0000n2' } } as APIGatewayProxyEvent;
    expect((await handleGmail(other, deps)).statusCode).toBe(404);
  });

  it('offers a bank with no known sender and saves the sender found in the mailbox', async () => {
    const c = await openSpendingDb();
    const db = asDb(c);
    const user = SPEND_USER.A;
    await c.query(
      `INSERT INTO gmail_connections (id, user_id, email_address, access_token, refresh_token, token_expiry, banks, sync_status, backfill_status)
       VALUES ('gc_test_d', $1, 'someone@example.test', 'x', 'y', now() + interval '1 hour', ARRAY['td'], 'active', 'done')`,
      [user],
    );
    const from = (addr: string, subject: string, id: string, t: number): GmailMessage => ({
      id,
      internalDate: String(t),
      payload: { headers: [{ name: 'From', value: `Bank <${addr}>` }, { name: 'Subject', value: subject }] },
    });
    const t = Date.now() - 86_400_000;
    const api = fakeApi([
      from('alerts@td.example', 'TD Alert: purchase made', '18bb0000a1', t),
      from('offers@td.example', 'A special offer', '18bb0000a2', t - 1000),
      from('alerts@td.example', 'TD Alert: purchase made', '18bb0000a3', t - 2000),
    ]);
    const deps = { db, sync: { api, now: () => Date.now(), sleep: async () => {}, minMsPerMessage: 0 } };

    type Status = { needsSender: string[]; bankSenders: Record<string, string[]>; catalog: Array<{ id: string; knownSenders: boolean }> };
    const status = JSON.parse((await handleGmail(gmailEvent('GET', '/gmail/status', user), deps)).body) as Status;
    // TD has no sender in the institutions table but is still offered.
    expect(status.catalog.find((b) => b.id === 'td')).toEqual(expect.objectContaining({ knownSenders: false }));
    expect(status.needsSender).toEqual(['td']);

    const findEvent = { ...gmailEvent('GET', '/gmail/senders', user), queryStringParameters: { bank: 'td' } } as unknown as APIGatewayProxyEvent;
    const found = await handleGmail(findEvent, deps);
    expect(found.statusCode).toBe(200);
    const body = JSON.parse(found.body) as { senders: Array<{ address: string; count: number; looksLikeAlerts: boolean; selected: boolean }> };
    expect(body.senders[0]).toEqual(expect.objectContaining({ address: 'alerts@td.example', looksLikeAlerts: true, selected: false }));
    expect(api.queries.at(-1)).toContain('td.com');
    // Headers only: no full message was fetched.
    expect(api.gets).toEqual([]);

    const put = await handleGmail(
      gmailEvent('PUT', '/gmail/banks', user, { banks: ['td'], extraSenders: [], bankSenders: { td: ['Alerts@TD.example'] } }),
      deps,
    );
    expect(put.statusCode).toBe(200);
    const after = JSON.parse(put.body) as Status;
    expect(after.bankSenders).toEqual({ td: ['alerts@td.example'] });
    expect(after.needsSender).toEqual([]);
    const conn = await loadConnection(db, user);
    expect(conn?.bankSenders).toEqual({ td: ['alerts@td.example'] });

    // Saving banks without bankSenders keeps them for banks still picked.
    await handleGmail(gmailEvent('PUT', '/gmail/banks', user, { banks: ['td', 'rbc'], extraSenders: [] }), deps);
    expect((await loadConnection(db, user))?.bankSenders).toEqual({ td: ['alerts@td.example'] });

    // A user with no Gmail connection gets 404, and bad input is refused.
    const other = { ...findEvent, requestContext: { authorizer: { userId: SPEND_USER.B }, requestId: 'r' } } as unknown as APIGatewayProxyEvent;
    expect((await handleGmail(other, deps)).statusCode).toBe(404);
    const unknown = { ...findEvent, queryStringParameters: { bank: 'nope' } } as unknown as APIGatewayProxyEvent;
    expect((await handleGmail(unknown, deps)).statusCode).toBe(400);
  });

  it('holds Spam and unverified alerts in review until confirmed, and "not a transaction" stays removed', async () => {
    const c = await openSpendingDb();
    const db = asDb(c);
    const user = SPEND_USER.A;
    await c.query(
      `INSERT INTO gmail_connections (id, user_id, email_address, access_token, refresh_token, token_expiry, banks, sync_status, backfill_status)
       VALUES ('gc_test_s', $1, 'someone@example.test', 'x', 'y', now() + interval '1 hour', ARRAY['rbc'], 'active', 'done')`,
      [user],
    );
    const t = Date.now() - 2 * 3_600_000;
    const html = (amount: string, merchant: string) => alertHtml(amount, 'December 18, 2026', merchant);
    const api = fakeApi([
      message('s0good', 'You made a purchase.', html('11.00', 'EXAMPLE REAL SHOP'), t),
      message('s1spam', 'You made a purchase.', html('22.00', 'EXAMPLE SPAM SHOP'), t, { labels: ['SPAM'] }),
      // Spoofed: Gmail says DKIM/SPF/DMARC failed; a forged "pass" line lower down is ignored.
      message('s2fake', 'You made a purchase.', html('33.00', 'EXAMPLE FAKE SHOP'), t, {
        auth: 'mx.google.com; dkim=none; spf=fail smtp.mailfrom=x@evil.example; dmarc=fail (p=REJECT) header.from=alerts.rbc.com',
        extraHeaders: [{ name: 'Authentication-Results', value: 'mx.google.com; dmarc=pass header.from=alerts.rbc.com' }],
      }),
      message('s3noauth', 'You made a purchase.', html('44.00', 'EXAMPLE NOAUTH SHOP'), t, { auth: null }),
    ]);
    const conn = await loadConnection(db, user);
    const deps = { db, sync: { api, now: () => Date.now(), sleep: async () => {}, minMsPerMessage: 0 } };
    await syncConnection(db, conn!, { api, sleep: async () => {}, minMsPerMessage: 0 });

    const amounts = async () =>
      (
        await c.query(`SELECT amount::float AS a FROM bank_transactions WHERE user_id = $1 AND source = 'gmail' ORDER BY a`, [user])
      ).rows.map((r) => Number(r.a));
    expect(await amounts()).toEqual([11]);

    const review = JSON.parse((await handleGmail(gmailEvent('GET', '/gmail/review', user), deps)).body) as {
      groups: Array<{ sender: string; subjectKey: string; count: number; held: string | null }>;
    };
    const held = review.groups.map((g) => [g.held, g.count]).sort();
    expect(held).toEqual([['spam', 1], ['unverified', 2]]);

    // "These are real" on the Spam group counts only that group.
    const confirmGroup = async (held: string) => {
      const g = review.groups.find((x) => x.held === held)!;
      const res = await handleGmail(
        gmailEvent('POST', '/gmail/review/groups/confirm', user, { sender: g.sender, subjectKey: g.subjectKey, held }),
        deps,
      );
      return JSON.parse(res.body) as unknown;
    };
    expect(await confirmGroup('spam')).toEqual({ counted: 1, needsMapping: 0, remaining: 0 });
    expect(await amounts()).toEqual([11, 22]);
    expect(await confirmGroup('unverified')).toEqual({ counted: 2, needsMapping: 0, remaining: 0 });
    expect(await amounts()).toEqual([11, 22, 33, 44]);

    // Not a transaction: removed, and never comes back.
    const fake = await c.query(`SELECT id FROM bank_transactions WHERE user_id = $1 AND source = 'gmail' AND amount = 33`, [user]);
    const notTx = { ...gmailEvent('POST', '/gmail/transactions/{id}/not-transaction', user), pathParameters: { id: fake.rows[0].id } } as APIGatewayProxyEvent;
    expect((await handleGmail(notTx, deps)).statusCode).toBe(200);
    expect(await amounts()).toEqual([11, 22, 44]);
    await c.query(`UPDATE gmail_messages SET parse_revision = 0 WHERE user_id = $1`, [user]);
    await syncConnection(db, (await loadConnection(db, user))!, { api, sleep: async () => {}, minMsPerMessage: 0 });
    expect(await amounts()).toEqual([11, 22, 44]);
    // Another user can't remove it.
    const other = { ...notTx, requestContext: { authorizer: { userId: SPEND_USER.B }, requestId: 'r' } } as unknown as APIGatewayProxyEvent;
    const keep = await c.query(`SELECT id FROM bank_transactions WHERE user_id = $1 AND amount = 11`, [user]);
    expect((await handleGmail({ ...other, pathParameters: { id: keep.rows[0].id } } as APIGatewayProxyEvent, deps)).statusCode).toBe(404);
  });

  it('checks emails counted before the Spam check once and holds the Spam ones', async () => {
    const c = await openSpendingDb();
    const db = asDb(c);
    const user = SPEND_USER.A;
    await c.query(
      `INSERT INTO gmail_connections (id, user_id, email_address, access_token, refresh_token, token_expiry, banks, sync_status, backfill_status)
       VALUES ('gc_test_v', $1, 'someone@example.test', 'x', 'y', now() + interval '1 hour', ARRAY['rbc'], 'active', 'done')`,
      [user],
    );
    const t = Date.now() - 2 * 3_600_000;
    const api = fakeApi([
      message('v1ok', 'You made a purchase.', alertHtml('5.00', 'December 18, 2026', 'EXAMPLE A'), t),
      message('v2spam', 'You made a purchase.', alertHtml('6.00', 'December 18, 2026', 'EXAMPLE B'), t, { labels: ['SPAM'] }),
    ]);
    // Simulate a pre-migration sync: both counted, trust unknown.
    await syncConnection(db, (await loadConnection(db, user))!, { api, sleep: async () => {}, minMsPerMessage: 0 });
    await c.query(`UPDATE gmail_messages SET trust = NULL WHERE user_id = $1`, [user]);
    await c.query(`UPDATE gmail_messages SET status = 'parsed', parser = 'rbc_v1' WHERE user_id = $1 AND message_id = 'v2spam'`, [user]);
    await c.query(
      `INSERT INTO bank_transactions (id, bank_account_id, user_id, transaction_date, amount, transaction_type, description, source, external_id, spend_kind)
       SELECT 'gm_v2spam', bank_account_id, user_id, transaction_date, 6, 'debit', 'EXAMPLE B', 'gmail', 'v2spam', 'purchase'
         FROM bank_transactions WHERE user_id = $1 AND external_id = 'v1ok'`,
      [user],
    );
    await c.query(`UPDATE gmail_messages SET transaction_id = 'gm_v2spam' WHERE user_id = $1 AND message_id = 'v2spam'`, [user]);

    const res = await syncConnection(db, (await loadConnection(db, user))!, { api, sleep: async () => {}, minMsPerMessage: 0 });
    expect(res.heldForReview).toBe(1);
    const rows = await c.query(`SELECT message_id, status, parser, trust FROM gmail_messages WHERE user_id = $1 ORDER BY message_id`, [user]);
    expect(rows.rows).toEqual([
      { message_id: 'v1ok', status: 'parsed', parser: expect.any(String), trust: 'ok' },
      { message_id: 'v2spam', status: 'unmatched', parser: 'held_spam', trust: 'spam' },
    ]);
    const tx = await c.query(`SELECT external_id FROM bank_transactions WHERE user_id = $1 AND source = 'gmail'`, [user]);
    expect(tx.rows.map((r) => r.external_id)).toEqual(['v1ok']);
  });
});
