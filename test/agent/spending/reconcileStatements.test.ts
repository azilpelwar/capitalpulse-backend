/**
 * Pure tests: cross-source dedupe, statement row rules, Gmail handler guards.
 * No DB needed (guards return before any query).
 */
import type { APIGatewayProxyEvent } from 'aws-lambda';
import { handleGmail, oauthEnabled, parseSelection } from '../../../src/agent/handlers/gmail';
import { BankCatalog } from '../../../src/agent/spending/gmail/banks';
import type { SpendingDb } from '../../../src/agent/spending/db';
import { findDuplicates, findPairs, findSuperseded, nearAlerts, rowsMatch, type ReconcileRow } from '../../../src/agent/spending/reconcile';
import {
  checkBalances,
  matchKnownRows,
  parseModelStatement,
  pdfLooksEncrypted,
  statementExternalId,
  statementSpendKind,
  validateRows,
} from '../../../src/agent/spending/statements';

const bank = (id: string, sender: string) => ({ id, name: id, country: 'CA', currency: 'CAD', senders: [sender], parserKey: null, parser: false });
const BANKS = new BankCatalog([bank('rbc', 'a@rbc.example'), bank('sbi', 'a@sbi.example')]);

function row(over: Partial<ReconcileRow> & Pick<ReconcileRow, 'id' | 'source'>): ReconcileRow {
  return {
    date: '2026-12-10',
    amountCents: 1234,
    direction: 'debit',
    currency: 'CAD',
    last4: '1234',
    merchant: 'EXAMPLE COFFEE',
    isDuplicate: false,
    ...over,
  };
}

describe('reconcile', () => {
  it('matches same amount/direction/currency within 3 days and compatible last4', () => {
    const a = row({ id: 'g1', source: 'gmail' });
    expect(rowsMatch(a, row({ id: 'p1', source: 'plaid', date: '2026-12-13' }))).toBe(true);
    expect(rowsMatch(a, row({ id: 'p1', source: 'plaid', date: '2026-12-14' }))).toBe(false);
    expect(rowsMatch(a, row({ id: 'p1', source: 'plaid', amountCents: 1235 }))).toBe(false);
    expect(rowsMatch(a, row({ id: 'p1', source: 'plaid', direction: 'credit' }))).toBe(false);
    expect(rowsMatch(a, row({ id: 'p1', source: 'plaid', currency: 'USD' }))).toBe(false);
    expect(rowsMatch(a, row({ id: 'p1', source: 'plaid', last4: '9999' }))).toBe(false);
    expect(rowsMatch(a, row({ id: 'p1', source: 'plaid', last4: null }))).toBe(true);
  });

  describe('an alert whose purchase posted at another amount', () => {
    const card = { accountType: 'credit_card', accountId: 'card' };
    const alert = (over: Partial<ReconcileRow> = {}) => row({ id: 'g1', source: 'gmail', amountCents: 10000, merchant: 'EXAMPLE BISTRO', ...card, ...over });
    const charge = (id: string, amountCents: number, over: Partial<ReconcileRow> = {}) => row({ id, source: 'statement', amountCents, merchant: 'EXAMPLE BISTRO SPRINGFIELD', date: '2026-12-11', ...card, ...over });

    it.each([
      ['a rate and a card fee', 10250],
      ['a tip', 11800],
    ])('is that purchase: %s', (_, posted) => {
      expect(findDuplicates([alert(), charge('s1', posted)])).toEqual([{ id: 'g1', duplicateOf: 's1' }]);
    });

    it('leaves a charge dated before the alert alone: it is an earlier purchase', () => {
      expect(findDuplicates([alert({ date: '2026-12-13' }), charge('s1', 10250)])).toEqual([]);
      expect(findDuplicates([alert({ date: '2026-12-13' }), charge('s1', 4000), charge('s2', 6000)])).toEqual([]);
      expect(nearAlerts([alert({ date: '2026-12-13' }), charge('s1', 10250, { merchant: 'OTHER NAME' })], new Set()).ask).toEqual([]);
      // An alert sent late in the evening can carry the next day's date, and so can the next day's purchase: asked.
      const nextDay = [alert({ date: '2026-12-12' }), charge('s1', 10250)];
      expect(findDuplicates(nextDay)).toEqual([]);
      expect(nearAlerts(nextDay, new Set()).ask).toEqual([{ id: 'g1', other: 's1' }]);
    });

    it('leaves each charge to the alert with its own amount first', () => {
      const dups = findDuplicates([alert(), alert({ id: 'g2', amountCents: 10250 }), charge('s1', 10250)]);
      expect(dups).toEqual([{ id: 'g2', duplicateOf: 's1' }]);
      // Also when that alert was settled on an earlier day.
      expect(findDuplicates([alert(), alert({ id: 'g2', amountCents: 10250, isDuplicate: true, duplicateOf: 's1' }), charge('s1', 10250)])).toEqual([]);
    });

    it('can be two charges, also on a card with no number', () => {
      expect(findDuplicates([alert({ last4: null }), charge('s1', 4000), charge('s2', 6000)])).toEqual([{ id: 'g1', duplicateOf: 's1' }]);
      expect(findDuplicates([alert({ last4: null }), charge('s1', 4000), charge('s2', 5900)])).toEqual([]);
    });

    it('is asked about when the names do not agree, and not again after the answer', () => {
      const rows = [alert(), charge('s1', 10250, { merchant: 'OTHER NAME' })];
      expect(findDuplicates(rows)).toEqual([]);
      expect(nearAlerts(rows, new Set())).toEqual({ sure: [], ask: [{ id: 'g1', other: 's1' }] });
      expect(nearAlerts(rows, new Set(), new Set(['g1|s1'])).ask).toEqual([]);
      // Too far apart, or on another card: two purchases.
      expect(nearAlerts([alert(), charge('s1', 13000)], new Set())).toEqual({ sure: [], ask: [] });
      expect(nearAlerts([alert(), charge('s1', 10250, { last4: '9999' })], new Set())).toEqual({ sure: [], ask: [] });
    });
  });

  it('flags the lower source and points gmail at plaid, not at the statement row', () => {
    const dups = findDuplicates([
      row({ id: 'g1', source: 'gmail' }),
      row({ id: 's1', source: 'statement' }),
      row({ id: 'p1', source: 'plaid' }),
    ]);
    expect(dups).toEqual(expect.arrayContaining([
      { id: 's1', duplicateOf: 'p1' },
      { id: 'g1', duplicateOf: 'p1' },
    ]));
    expect(dups).toHaveLength(2);
  });

  it('pairs two identical purchases one-to-one and prefers the closest date', () => {
    const dups = findDuplicates([
      row({ id: 'g1', source: 'gmail', date: '2026-12-10' }),
      row({ id: 'g2', source: 'gmail', date: '2026-12-12' }),
      row({ id: 'p1', source: 'plaid', date: '2026-12-12' }),
      row({ id: 'p2', source: 'plaid', date: '2026-12-10' }),
    ]);
    expect(dups).toEqual(expect.arrayContaining([
      { id: 'g1', duplicateOf: 'p2' },
      { id: 'g2', duplicateOf: 'p1' },
    ]));
    expect(dups).toHaveLength(2);
  });

  it('never flags plaid rows and skips rows already flagged', () => {
    expect(findDuplicates([row({ id: 'p1', source: 'plaid' }), row({ id: 'p2', source: 'plaid' })])).toEqual([]);
    expect(findDuplicates([row({ id: 'g1', source: 'gmail', isDuplicate: true }), row({ id: 'p1', source: 'plaid' })])).toEqual([]);
  });
});

describe('statement rows', () => {
  it('applies the same spend rules as Plaid', () => {
    const r = (description: string, direction: 'debit' | 'credit') => ({ date: '2026-12-01', description, amount: 10, direction });
    expect(statementSpendKind('credit_card', r('EXAMPLE STORE', 'debit'))).toBe('purchase');
    expect(statementSpendKind('credit_card', r('EXAMPLE STORE', 'credit'))).toBe('refund');
    expect(statementSpendKind('credit_card', r('PAYMENT - THANK YOU', 'credit'))).toBe('payment');
    expect(statementSpendKind('checking', r('E-TRANSFER SENT', 'debit'))).toBe('other');
    expect(statementSpendKind('checking', r('EXAMPLE MORTGAGE', 'debit'))).toBe('purchase');
    expect(statementSpendKind('savings', r('PAYROLL', 'credit'))).toBe('income');
  });

  it('validates rows and rejects bad input', () => {
    const ok = validateRows([{ date: '2026-12-01', description: ' A ', amount: -12.345, direction: 'debit' }]);
    expect(ok).toEqual({ ok: true, rows: [{ date: '2026-12-01', description: 'A', amount: 12.35, direction: 'debit' }] });
    expect(validateRows([])).toMatchObject({ ok: false });
    expect(validateRows([{ date: '12/01/2026', amount: 1, direction: 'debit' }])).toMatchObject({ ok: false });
    expect(validateRows([{ date: '2026-12-01', amount: 'x', direction: 'debit' }])).toMatchObject({ ok: false });
    expect(validateRows([{ date: '2026-12-01', amount: 1, direction: 'out' }])).toMatchObject({ ok: false });
  });

  it('builds stable ids that differ by occurrence', () => {
    const r = { date: '2026-12-01', description: 'Example', amount: 5, direction: 'debit' as const };
    expect(statementExternalId('a1', r, 0)).toBe(statementExternalId('a1', { ...r, description: ' EXAMPLE ' }, 0));
    expect(statementExternalId('a1', r, 0)).not.toBe(statementExternalId('a1', r, 1));
    expect(statementExternalId('a1', r, 0)).toMatch(/^stmt_[0-9a-f]{40}$/);
  });

  it('parses model output defensively and spots encrypted PDFs', () => {
    expect(parseModelStatement(null)).toBeNull();
    expect(pdfLooksEncrypted(Buffer.from('%PDF-1.7\n/Encrypt 5 0 R'))).toBe(true);
    expect(pdfLooksEncrypted(Buffer.from('%PDF-1.7\n1 0 obj'))).toBe(false);
    // The lock is named at the end of a file that is not web-optimised, however large it is.
    expect(pdfLooksEncrypted(Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(2_100_000, 0x20), Buffer.from('trailer << /Encrypt 5 0 R >>')]))).toBe(true);
  });
});

function gmailEvent(method: string, path: string, userId?: string, body?: unknown): APIGatewayProxyEvent {
  return {
    body: body === undefined ? null : JSON.stringify(body),
    headers: {},
    httpMethod: method,
    path,
    resource: path,
    pathParameters: null,
    queryStringParameters: null,
    requestContext: { authorizer: userId ? { userId } : null, requestId: 'req-gmail' },
  } as unknown as APIGatewayProxyEvent;
}

const noDb: SpendingDb = {
  query: async () => {
    throw new Error('DB must not be called');
  },
};

describe('gmail handler guards', () => {
  const prev = process.env.GMAIL_OAUTH_ENABLED;
  afterEach(() => {
    if (prev === undefined) delete process.env.GMAIL_OAUTH_ENABLED;
    else process.env.GMAIL_OAUTH_ENABLED = prev;
  });

  it('rejects unauthenticated calls', async () => {
    const res = await handleGmail(gmailEvent('GET', '/gmail/status'), { db: noDb });
    expect(res.statusCode).toBe(401);
  });

  it('is off unless GMAIL_OAUTH_ENABLED=true', async () => {
    delete process.env.GMAIL_OAUTH_ENABLED;
    expect(oauthEnabled()).toBe(false);
    const a = await handleGmail(gmailEvent('POST', '/gmail/auth-url', 'user_x', { banks: ['rbc'] }), { db: noDb });
    expect(a.statusCode).toBe(503);
    const c = await handleGmail(gmailEvent('POST', '/gmail/connect', 'user_x', { code: 'c'.repeat(20), state: 's'.repeat(43) }), { db: noDb });
    expect(c.statusCode).toBe(503);
  });

  it('validates the auth-url body before touching the DB', async () => {
    process.env.GMAIL_OAUTH_ENABLED = 'true';
    const res = await handleGmail(gmailEvent('POST', '/gmail/auth-url', 'user_x', { banks: ['nope'] }), { db: noDb, banks: BANKS });
    expect(res.statusCode).toBe(400);
  });

  it('parses bank selections', () => {
    expect(parseSelection({ banks: ['rbc', 'rbc', 'sbi'] }, BANKS)).toEqual({ ok: true, value: { banks: ['rbc', 'sbi'], extraSenders: [] } });
    expect(parseSelection({ banks: [], extraSenders: ['Alerts@Example.com'] }, BANKS)).toEqual({
      ok: true,
      value: { banks: [], extraSenders: ['alerts@example.com'] },
    });
    expect(parseSelection({ banks: [] }, BANKS)).toMatchObject({ ok: false });
    expect(parseSelection({ banks: [], extraSenders: ['not an email'] }, BANKS)).toMatchObject({ ok: false });
    expect(parseSelection({ banks: ['rbc'], other: 1 }, BANKS)).toMatchObject({ ok: false });
  });
});

describe('reconcile: superseded alerts', () => {
  const stmt = (id: string, date: string, cents: number, extra: Partial<ReconcileRow> = {}) =>
    row({ id, source: 'statement', date, amountCents: cents, ...extra });

  it('drops a reversed or re-priced hold once a statement covers that card and date', () => {
    const rows = [
      stmt('s1', '2026-12-01', 500),
      stmt('s2', '2026-12-10', 4500, { merchant: 'EXAMPLE FUEL' }),
      stmt('s3', '2026-12-30', 900),
      row({ id: 'g_hold', source: 'gmail', date: '2026-12-10', amountCents: 10000, merchant: 'EXAMPLE FUEL' }),
    ];
    expect(findDuplicates(rows)).toEqual([]);
    expect(findSuperseded(rows)).toEqual(['g_hold']);
  });

  it('keeps alerts near the end of the range, on other cards, with no last 4, or outside the range', () => {
    const rows = [
      stmt('s1', '2026-12-01', 500),
      stmt('s2', '2026-12-30', 900),
      row({ id: 'g_tail', source: 'gmail', date: '2026-12-29', amountCents: 777 }),
      row({ id: 'g_other', source: 'gmail', date: '2026-12-10', amountCents: 777, last4: '9999' }),
      row({ id: 'g_none', source: 'shortcut', date: '2026-12-10', amountCents: 777, last4: null }),
      row({ id: 'g_after', source: 'gmail', date: '2027-01-05', amountCents: 777 }),
      row({ id: 'g_usd', source: 'gmail', date: '2026-12-10', amountCents: 777, currency: 'USD' }),
    ];
    expect(findSuperseded(rows)).toEqual([]);
  });

  it('ignores Plaid pending rows as coverage and skips rows already matched', () => {
    const rows = [
      row({ id: 'p1', source: 'plaid', date: '2026-12-01', pending: true }),
      row({ id: 'p2', source: 'plaid', date: '2026-12-30', pending: true }),
      row({ id: 'g1', source: 'gmail', date: '2026-12-10', amountCents: 1 }),
    ];
    expect(findSuperseded(rows)).toEqual([]);
    const posted = rows.map((r) => ({ ...r, pending: false }));
    expect(findSuperseded(posted)).toEqual(['g1']);
    expect(findSuperseded(posted, new Set(['g1']))).toEqual([]);
  });

  it('matches a refund alert to the statement credit instead of dropping it', () => {
    const rows = [
      stmt('s1', '2026-12-01', 500),
      stmt('s_ref', '2026-12-12', 2500, { direction: 'credit' }),
      stmt('s3', '2026-12-30', 900),
      row({ id: 'g_ref', source: 'gmail', date: '2026-12-11', amountCents: 2500, direction: 'credit' }),
    ];
    expect(findDuplicates(rows)).toEqual([{ id: 'g_ref', duplicateOf: 's_ref' }]);
    expect(findSuperseded(rows, new Set(['g_ref']))).toEqual([]);
  });
});

describe('reconcile: pairs', () => {
  const bankRow = (id: string, over: Partial<ReconcileRow> = {}) =>
    row({ id, source: 'statement', accountId: 'chq', accountType: 'checking', last4: '2222', kind: 'other', merchant: '', description: 'ONLINE TRANSFER', ...over });
  const cardRow = (id: string, over: Partial<ReconcileRow> = {}) =>
    row({ id, source: 'statement', accountId: 'card', accountType: 'credit_card', direction: 'credit', kind: 'payment', bankName: 'Fabrikam', description: 'PAYMENT', ...over });

  it('gives two equal payments to the card each bank line names', () => {
    const pairs = findPairs([
      bankRow('b1', { description: 'FABRIKAM PAD W/D', kind: 'purchase', date: '2026-12-12' }),
      bankRow('b2'),
      cardRow('c1', { accountId: 'other', bankName: 'Contoso' }),
      cardRow('c2'),
    ]);
    expect(pairs).toEqual(expect.arrayContaining([
      { id: 'b1', kind: 'transfer', pairedWith: 'c2' },
      { id: 'b2', kind: 'transfer', pairedWith: 'c1' },
    ]));
  });

  it('does not pair a shop purchase or an old debit with a card payment', () => {
    expect(findPairs([bankRow('b1', { kind: 'purchase', description: 'VISA DEBIT PURCHASE SAMPLE SHOP' }), cardRow('c1')])).toEqual([]);
    expect(findPairs([bankRow('b1', { date: '2026-12-01' }), cardRow('c1')])).toEqual([]);
  });

  it('uses the shared reference to choose between equal transfers', () => {
    const credit = (id: string, ref: string) => bankRow(id, { accountId: `sav${id}`, last4: null, direction: 'credit', description: `TRANSFER IN ${ref}` });
    const pairs = findPairs([
      bankRow('b1', { description: 'TRANSFER 7001' }),
      bankRow('b2', { description: 'TRANSFER 7002' }),
      credit('c1', '7002'),
      credit('c2', '7001'),
    ]);
    expect(pairs).toEqual(expect.arrayContaining([
      { id: 'b1', kind: 'transfer', pairedWith: 'c2' },
      { id: 'b2', kind: 'transfer', pairedWith: 'c1' },
    ]));
  });
});

describe('two full histories without a last 4', () => {
  it('needs the merchant to agree, and never mixes a card with a bank account', () => {
    const s = row({ id: 's1', source: 'statement', last4: null, accountType: 'credit_card' });
    const p = row({ id: 'p1', source: 'plaid', accountType: 'credit_card' });
    expect(rowsMatch(s, p)).toBe(true);
    expect(rowsMatch(s, { ...p, merchant: 'OTHER SHOP' })).toBe(false);
    expect(rowsMatch(s, { ...p, accountType: 'checking' })).toBe(false);
  });
});

describe('statement files', () => {
  const line = (date: string, description: string) => ({ date, description, amount: 5, direction: 'debit' as const });

  it('matches rows of another file one to one', () => {
    const incoming = [
      { ...line('2026-12-01', 'SAMPLE CAFE TORONTO'), externalId: 'n1' },
      { ...line('2026-12-01', 'SAMPLE CAFE TORONTO'), externalId: 'n2' },
    ];
    expect([...matchKnownRows(incoming, [{ ...line('2026-12-01', 'SAMPLE CAFE'), id: 'k1', externalId: 'o1' }], () => true)]).toEqual([[0, 'k1']]);
  });

  it('checks the rows against the printed balances', () => {
    const rows = [
      { date: '2026-12-01', description: 'A', amount: 30.1, direction: 'debit' as const },
      { date: '2026-12-02', description: 'PAYMENT', amount: 100, direction: 'credit' as const },
    ];
    expect(checkBalances(rows, 'credit_card', 100, 30.1)).toEqual({ status: 'match', difference: 0 });
    expect(checkBalances(rows, 'checking', 100, 169.9)).toEqual({ status: 'match', difference: 0 });
    expect(checkBalances(rows, 'credit_card', 100, 42.1)).toEqual({ status: 'mismatch', difference: 12 });
    expect(checkBalances(rows, 'credit_card', null, 42.1)).toEqual({ status: 'unknown', difference: null });
  });
});
