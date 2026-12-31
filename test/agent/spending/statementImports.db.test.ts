/**
 * Import batches against a disposable Postgres: many files at once, what is
 * shown before saving, the kinds of account, undo, and coverage by statement
 * dates. All banks, merchants and amounts are invented.
 */
import type { Client } from 'pg';
import { handleStatements } from '../../../src/agent/handlers/spendingStatements';
import {
  addCsvFile,
  addPdfFile,
  answerParts,
  applyImport,
  changeAccountKind,
  coverage,
  createImport,
  getImport,
  listImports,
  MAX_IMPORT_FILES,
  previewImport,
  readPdfFile,
  resumePausedFiles,
  startImportJob,
  undoImport,
  type DetectedAccount,
} from '../../../src/agent/spending/imports';
import { parseModelStatement, type StatementRow } from '../../../src/agent/spending/statements';
import { httpEvent } from './httpEvent';
import { asDb, cleanSpendingDb, closeSpendingDb, openSpendingDb, shouldRunSpendingDb, SPEND_USER } from './spendingDb';

const describeDb = shouldRunSpendingDb ? describe : describe.skip;
const USER = SPEND_USER.A;
const OTHER = SPEND_USER.B;

const out = (date: string, description: string, amount: number): StatementRow => ({ date, description, amount, direction: 'debit' });
const back = (date: string, description: string, amount: number): StatementRow => ({ date, description, amount, direction: 'credit' });

const account = (over: Partial<DetectedAccount> & { rows: StatementRow[] }): DetectedAccount => ({
  bankName: 'Northwind Bank',
  kind: null,
  kindStated: false,
  kindText: null,
  last4: null,
  currency: 'CAD',
  periodFrom: null,
  periodTo: null,
  balanceCheck: null,
  balanceDifference: null,
  ...over,
});

const CHEQUING_ROWS = [
  back('2026-03-01', 'PAYROLL EXAMPLE CORP', 3000),
  out('2026-03-03', 'EXAMPLE GROCER', 80),
  out('2026-03-10', 'PAYMENT TO CREDIT CARD', 300),
  out('2026-03-12', 'TRANSFER TO CREDIT LINE', 500),
];
const CARD_ROWS = [out('2026-03-02', 'SAMPLE CAFE', 12), out('2026-03-05', 'DEMO BOOKS', 25), back('2026-03-11', 'PAYMENT - THANK YOU', 300)];
const LINE_ROWS = [
  out('2026-03-04', 'INTEREST CHARGE', 41.5),
  out('2026-03-06', 'BILL PAYMENT EXAMPLE HYDRO', 120),
  out('2026-03-08', 'TRANSFER TO CHEQUING', 2000),
  back('2026-03-12', 'PAYMENT RECEIVED', 500),
];

describeDb('statement import batches', () => {
  let c: Client;
  const db = () => asDb(c);
  const add = async (importId: string, fileName: string, accounts: DetectedAccount[], user: string = USER) => {
    const r = await addCsvFile(db(), user, importId, fileName, accounts);
    if (!r.ok) throw new Error(r.code);
    return r.fileId;
  };
  const view = async (importId: string, user: string = USER) => {
    const v = await getImport(db(), user, importId);
    if (!v) throw new Error('import not found');
    return v;
  };
  const run = async (importId: string, action: 'preview' | 'apply') => {
    expect(await startImportJob(db(), USER, importId, action)).toBe('ok');
    await (action === 'apply' ? applyImport : previewImport)(db(), USER, importId);
    return view(importId);
  };
  const stored = async (user: string = USER) => {
    const r = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM bank_transactions WHERE user_id = $1`, [user]);
    return Number(r.rows[0]!.n);
  };
  /** Net spending: purchases minus refunds, duplicates left out. */
  const spend = async () => {
    const r = await c.query<{ total: string }>(
      `SELECT COALESCE(sum(CASE spend_kind WHEN 'purchase' THEN amount WHEN 'refund' THEN -amount ELSE 0 END), 0)::numeric(12,2)::text AS total
         FROM bank_transactions WHERE user_id = $1 AND is_duplicate = false`,
      [USER],
    );
    return Number(r.rows[0]!.total);
  };
  const income = async () => {
    const r = await c.query<{ total: string }>(
      `SELECT COALESCE(sum(amount), 0)::text AS total FROM bank_transactions WHERE user_id = $1 AND is_duplicate = false AND spend_kind = 'income'`,
      [USER],
    );
    return Number(r.rows[0]!.total);
  };
  const threeAccounts = async () => {
    const id = await createImport(db(), USER);
    await add(id, 'chequing.csv', [account({ kind: 'checking', kindStated: true, last4: '2222', rows: CHEQUING_ROWS })]);
    await add(id, 'card.csv', [account({ kindText: 'Visa Infinite credit card', last4: '1111', rows: CARD_ROWS })]);
    await add(id, 'line.csv', [account({ kindText: 'Home Equity Line of Credit', last4: '3333', rows: LINE_ROWS })]);
    return id;
  };

  beforeAll(async () => {
    c = await openSpendingDb();
  });
  beforeEach(cleanSpendingDb);
  afterAll(closeSpendingDb);

  it('names the files that do not add up to their printed balance, and by how much', async () => {
    const id = await createImport(db(), USER);
    const card = (over: Partial<DetectedAccount>) => account({ kind: 'credit_card', kindStated: true, last4: '4242', rows: CARD_ROWS, ...over });
    await add(id, 'march.pdf', [card({ periodFrom: '2026-03-01', periodTo: '2026-03-31', balanceCheck: 'mismatch', balanceDifference: -12.5 })]);
    await add(id, 'february.pdf', [card({ rows: [out('2026-02-10', 'SAMPLE CAFE', 9)], periodFrom: '2026-02-01', periodTo: '2026-02-28', balanceCheck: 'match', balanceDifference: 0 })]);
    const [found] = (await view(id)).accounts;
    expect(found!.balance).toEqual({ match: 1, mismatch: 1, unknown: 0 });
    expect(found!.unbalanced).toEqual([{ fileName: 'march.pdf', from: '2026-03-01', to: '2026-03-31', difference: -12.5 }]);
  });

  it('clears a failed check when the statements around it show the balance was misread, in this import or an earlier one', async () => {
    const card = (over: Partial<DetectedAccount>) => account({ kind: 'credit_card', kindStated: true, last4: '4242', rows: CARD_ROWS, ...over });
    const january = card({ rows: [out('2031-01-10', 'SAMPLE CAFE', 100)], periodFrom: '2031-01-01', periodTo: '2031-01-31', balanceCheck: 'match', balanceDifference: 0, openingBalance: 0, closingBalance: 100 });
    // Really 100 -> 60 and 60 -> 85; the reader gave each pair the wrong way round.
    const february = card({ rows: [out('2031-02-10', 'SAMPLE CAFE', 60)], periodFrom: '2031-02-01', periodTo: '2031-02-28', balanceCheck: 'mismatch', balanceDifference: 80, openingBalance: 60, closingBalance: 100 });
    const march = card({ rows: [out('2031-03-10', 'SAMPLE CAFE', 25)], periodFrom: '2031-03-01', periodTo: '2031-03-31', balanceCheck: 'mismatch', balanceDifference: -50, openingBalance: 85, closingBalance: 60 });

    const first = await createImport(db(), USER);
    await add(first, 'january.pdf', [january]);
    await add(first, 'february.pdf', [february]);
    const [both] = (await view(first)).accounts;
    expect(both!.balance).toEqual({ match: 2, mismatch: 0, unknown: 0 });
    expect(both!.unbalanced).toEqual([]);
    await run(first, 'apply');

    const second = await createImport(db(), USER);
    await add(second, 'march.pdf', [march]);
    const [alone] = (await view(second)).accounts;
    expect(alone!.balance).toEqual({ match: 1, mismatch: 0, unknown: 0 });

    // With no statement next to it, the same file stays flagged.
    const third = await createImport(db(), USER);
    await add(third, 'may.pdf', [card({ ...march, last4: '4242', periodFrom: '2031-05-01', periodTo: '2031-05-31', rows: [out('2031-05-10', 'SAMPLE CAFE', 25)] })]);
    const [far] = (await view(third)).accounts;
    expect(far!.unbalanced).toEqual([{ fileName: 'may.pdf', from: '2031-05-01', to: '2031-05-31', difference: -50 }]);
  });

  it('works out the kind from the words in the file, and asks only when nothing settles it', async () => {
    const id = await createImport(db(), USER);
    await add(id, 'a.csv', [account({ kindText: 'Visa Infinite credit card', last4: '1111', rows: CARD_ROWS })]);
    await add(id, 'b.csv', [account({ last4: '4444', rows: [out('2026-03-02', 'EXAMPLE GROCER', 20)] })]);
    await add(id, 'c.csv', [account({ bankName: null, kind: 'checking', kindStated: true, last4: '5555', currency: null, rows: CHEQUING_ROWS })]);
    const v = await view(id);
    const by = (last4: string) => v.accounts.find((a) => a.last4 === last4)!;
    expect(by('1111')).toMatchObject({ kind: 'credit_card', kindSource: 'file', treatment: 'card', needs: [], outcome: 'import' });
    expect(by('4444')).toMatchObject({ kind: null, needs: ['kind'], outcome: 'held' });
    expect(by('5555')).toMatchObject({ kind: 'checking', needs: ['bank', 'currency'], outcome: 'held' });
    expect(v.questions).toBe(2);

    expect(await answerParts(db(), USER, id, by('4444').partIds, { kind: 'no_such_kind' })).toBe('INVALID');
    expect(await answerParts(db(), USER, id, by('4444').partIds, { kind: 'savings' })).toBe('ok');
    expect(await answerParts(db(), USER, id, by('5555').partIds, { bankName: 'Fabrikam', currency: 'CAD' })).toBe('ok');
    const after = await view(id);
    expect(after.questions).toBe(0);
    expect(after.accounts.find((a) => a.last4 === '4444')).toMatchObject({ kind: 'savings', kindSource: 'user', outcome: 'import' });
  });

  it('suggests a line of credit but never applies the guess on its own', async () => {
    const id = await createImport(db(), USER);
    await add(id, 'unknown.csv', [account({ last4: '3333', rows: LINE_ROWS })]);
    const a = (await view(id)).accounts[0]!;
    expect(a).toMatchObject({ kind: null, kindSuggestion: 'line_of_credit', needs: ['kind'], outcome: 'held' });
  });

  it('shows what an import would do without saving anything', async () => {
    const id = await threeAccounts();
    const v = await run(id, 'preview');
    expect(v.status).toBe('ready');
    expect(v.preview).toMatchObject({ added: 11, known: 0, from: '2026-03-01', to: '2026-03-12' });
    expect(await stored()).toBe(0);
    const accounts = await c.query(`SELECT 1 FROM bank_accounts WHERE user_id = $1`, [USER]);
    expect(accounts.rows).toHaveLength(0);
  });

  it('counts a card, a chequing account and a line of credit by their own rules', async () => {
    const id = await threeAccounts();
    const v = await run(id, 'apply');
    expect(v.status).toBe('applied');
    expect(await stored()).toBe(11);
    // Chequing: groceries 80. Card: 12 + 25. Line of credit: interest 41.50 and the bill paid from it 120.
    expect(await spend()).toBeCloseTo(80 + 37 + 161.5, 2);
    // Money drawn from the line of credit and payments into it are not income.
    expect(await income()).toBe(3000);

    const result = v.result!;
    const of = (last4: string) => result.accounts.find((a) => a.key.includes(last4))!;
    expect(of('1111')).toMatchObject({ created: true, rows: 3, added: 3, spending: { count: 2, amount: 37 }, movedIn: { count: 1, amount: 300 } });
    expect(of('3333')).toMatchObject({ spending: { count: 2, amount: 161.5 }, movedOut: { count: 1, amount: 2000 }, movedIn: { count: 1, amount: 500 } });
    expect(of('2222')).toMatchObject({ income: { count: 1, amount: 3000 }, movedOut: { count: 2, amount: 800 } });
    // The card payment and the line of credit repayment each found their other half.
    expect(of('2222').paired).toBe(2);

    const parts = await c.query<{ rows: unknown }>(`SELECT rows FROM statement_import_parts WHERE import_id = $1::uuid`, [id]);
    expect(parts.rows.every((p) => p.rows === null)).toBe(true);
  });

  it('gives the same numbers before saving as after', async () => {
    const id = await threeAccounts();
    const preview = (await run(id, 'preview')).preview!;
    const result = (await run(id, 'apply')).result!;
    const strip = (o: typeof result) => o.accounts.map(({ accountId: _a, ...rest }) => rest);
    expect(strip(preview)).toEqual(strip(result));
  });

  it('undo removes exactly what the import added and puts earlier rows back as they were', async () => {
    const first = await createImport(db(), USER);
    await add(first, 'chequing.csv', [account({ kind: 'checking', kindStated: true, last4: '2222', rows: CHEQUING_ROWS })]);
    await run(first, 'apply');
    const before = await c.query(
      `SELECT id, spend_kind, is_duplicate, paired_with FROM bank_transactions WHERE user_id = $1 ORDER BY id`,
      [USER],
    );
    const spendBefore = await spend();

    const second = await createImport(db(), USER);
    await add(second, 'card.csv', [account({ kind: 'credit_card', kindStated: true, last4: '1111', rows: CARD_ROWS })]);
    await run(second, 'apply');
    const paired = await c.query(`SELECT 1 FROM bank_transactions WHERE user_id = $1 AND paired_with IS NOT NULL`, [USER]);
    expect(paired.rows).toHaveLength(2);

    expect(await undoImport(db(), USER, second)).toBe('ok');
    const after = await c.query(
      `SELECT id, spend_kind, is_duplicate, paired_with FROM bank_transactions WHERE user_id = $1 ORDER BY id`,
      [USER],
    );
    expect(after.rows).toEqual(before.rows);
    expect(await spend()).toBe(spendBefore);
    // The card account existed only because of that import.
    const accounts = await c.query<{ account_type: string }>(`SELECT account_type FROM bank_accounts WHERE user_id = $1`, [USER]);
    expect(accounts.rows.map((a) => a.account_type)).toEqual(['checking']);
    expect((await view(second)).status).toBe('undone');
    expect(await undoImport(db(), USER, second)).toBe('NOT_APPLIED');
  });

  it('importing the same file twice adds nothing the second time, and undoing the second leaves the first', async () => {
    const first = await createImport(db(), USER);
    await add(first, 'card.csv', [account({ kind: 'credit_card', kindStated: true, last4: '1111', rows: CARD_ROWS })]);
    await run(first, 'apply');
    const second = await createImport(db(), USER);
    await add(second, 'card again.csv', [account({ kind: 'credit_card', kindStated: true, last4: '1111', rows: CARD_ROWS })]);
    const v = await run(second, 'apply');
    expect(v.result).toMatchObject({ added: 0, known: 3 });
    expect(await undoImport(db(), USER, second)).toBe('ok');
    expect(await stored()).toBe(3);
  });

  it('remembers the kind of an account it has seen, so a later file is not asked about', async () => {
    const first = await createImport(db(), USER);
    await add(first, 'line.csv', [account({ last4: '3333', rows: LINE_ROWS })]);
    const a = (await view(first)).accounts[0]!;
    await answerParts(db(), USER, first, a.partIds, { kind: 'line_of_credit' });
    await run(first, 'apply');

    const second = await createImport(db(), USER);
    await add(second, 'line april.csv', [account({ last4: '3333', rows: [out('2026-04-04', 'INTEREST CHARGE', 40)] })]);
    expect((await view(second)).accounts[0]).toMatchObject({ kind: 'line_of_credit', kindSource: 'remembered', needs: [], outcome: 'import' });
  });

  it('recognises investment and loan statements and adds nothing to spending for them', async () => {
    const id = await createImport(db(), USER);
    await add(id, 'tfsa.csv', [account({ kindText: 'Tax-Free Savings Account TFSA', last4: '7777', rows: [out('2026-03-02', 'BUY EXAMPLE FUND', 500)] })]);
    await add(id, 'mortgage.csv', [account({ kindText: 'Mortgage', last4: '8888', rows: [back('2026-03-01', 'PAYMENT', 1800)] })]);
    await add(id, 'card.csv', [account({ kind: 'credit_card', kindStated: true, last4: '1111', rows: CARD_ROWS })]);
    const v = await view(id);
    expect(v.accounts.find((a) => a.last4 === '7777')).toMatchObject({ treatment: 'investment', outcome: 'investment', needs: [] });
    expect(v.accounts.find((a) => a.last4 === '8888')).toMatchObject({ treatment: 'loan', outcome: 'loan', needs: [] });
    const done = await run(id, 'apply');
    expect(done.result).toMatchObject({ added: 3 });
    expect(await stored()).toBe(3);
  });

  it('leaves out an account that still has an open question, and imports the rest', async () => {
    const id = await createImport(db(), USER);
    await add(id, 'card.csv', [account({ kind: 'credit_card', kindStated: true, last4: '1111', rows: CARD_ROWS })]);
    await add(id, 'unknown.csv', [account({ last4: '4444', rows: [out('2026-03-02', 'EXAMPLE GROCER', 20)] })]);
    const v = await run(id, 'apply');
    expect(v.result!.accounts).toHaveLength(1);
    expect(await stored()).toBe(3);
  });

  it('finds a missing statement by its dates, whatever day the cycle starts', async () => {
    const id = await createImport(db(), USER);
    const cycle = (from: string, to: string, day: string) =>
      account({ kind: 'credit_card', kindStated: true, last4: '1111', periodFrom: from, periodTo: to, rows: [out(day, 'SAMPLE CAFE', 10)] });
    await add(id, 'jan.csv', [cycle('2026-01-20', '2026-02-19', '2026-02-01')]);
    await add(id, 'feb.csv', [cycle('2026-02-20', '2026-03-19', '2026-03-01')]);
    // 20 Mar to 19 Apr is not uploaded.
    await add(id, 'apr.csv', [cycle('2026-04-20', '2026-05-19', '2026-05-01')]);
    const v = await view(id);
    expect(v.accounts[0]!.gaps).toEqual([{ from: '2026-03-20', to: '2026-04-19' }]);
    await run(id, 'apply');
    const cov = await coverage(db(), USER);
    expect(cov).toHaveLength(1);
    expect(cov[0]).toMatchObject({ from: '2026-01-20', to: '2026-05-19', files: 3, gaps: [{ from: '2026-03-20', to: '2026-04-19' }] });
  });

  it('reads one PDF that holds several accounts, and turns away a document that is not a statement', async () => {
    const id = await createImport(db(), USER);
    const pdf = Buffer.from('%PDF-1.7 invented');
    const two = await addPdfFile(db(), USER, id, 'combined.pdf', pdf);
    const slip = await addPdfFile(db(), USER, id, 'payslip.pdf', pdf);
    if (!two.ok || !slip.ok) throw new Error('not added');
    expect((await view(id)).reading).toBe(2);
    expect(await startImportJob(db(), USER, id, 'apply')).toBe('STILL_READING');

    const answer = {
      documentType: 'statement',
      accounts: [
        { bankName: 'Northwind Bank', accountKind: 'checking', kindStated: true, last4: '2222', currency: 'CAD', periodStart: '2026-03-01', periodEnd: '2026-03-31', transactions: CHEQUING_ROWS },
        { bankName: 'Northwind Bank', accountKind: 'credit_card', kindStated: true, last4: '1111', currency: 'CAD', periodStart: '2026-03-01', periodEnd: '2026-03-31', transactions: CARD_ROWS },
      ],
    };
    await readPdfFile(db(), two.fileId, async (_pdf, kinds) => ({ statement: parseModelStatement(answer, kinds) }));
    await readPdfFile(db(), slip.fileId, async (_pdf, kinds) => ({ statement: parseModelStatement({ documentType: 'not_statement' }, kinds) }));

    const v = await view(id);
    expect(v.reading).toBe(0);
    expect(v.accounts.map((a) => a.kind).sort()).toEqual(['checking', 'credit_card']);
    expect(v.files.find((f) => f.id === two.fileId)).toMatchObject({ status: 'read', accounts: 2, rows: 7 });
    expect(v.files.find((f) => f.id === slip.fileId)).toMatchObject({ status: 'error', errorCode: 'NOT_STATEMENT' });
    const bytes = await c.query(`SELECT 1 FROM statement_import_files WHERE import_id = $1::uuid AND pdf IS NOT NULL`, [id]);
    expect(bytes.rows).toHaveLength(0);
  });

  it('one file that cannot be read does not stop the others', async () => {
    const id = await createImport(db(), USER);
    await add(id, 'card.csv', [account({ kind: 'credit_card', kindStated: true, last4: '1111', rows: CARD_ROWS })]);
    const bad = await addPdfFile(db(), USER, id, 'broken.pdf', Buffer.from('%PDF-1.7 invented'));
    if (!bad.ok) throw new Error('not added');
    await readPdfFile(db(), bad.fileId, async () => {
      throw new Error('boom');
    });
    const v = await run(id, 'apply');
    expect(v.files.find((f) => f.id === bad.fileId)).toMatchObject({ status: 'error', errorCode: 'READ_FAILED' });
    expect(v.result).toMatchObject({ added: 3 });
  });

  it('a file refused by a usage limit waits with its bytes, blocks saving, and is read once the wait is over', async () => {
    const id = await createImport(db(), USER);
    await add(id, 'card.csv', [account({ kind: 'credit_card', kindStated: true, last4: '1111', rows: CARD_ROWS })]);
    const pdf = await addPdfFile(db(), USER, id, 'chequing.pdf', Buffer.from('%PDF-1.7 invented'));
    if (!pdf.ok) throw new Error('not added');
    const read = jest.fn(async (_pdf: Buffer, kinds: Parameters<typeof parseModelStatement>[1]) => ({
      statement: parseModelStatement(
        { accounts: [{ bankName: 'Northwind Bank', accountKind: 'checking', kindStated: true, last4: '2222', currency: 'CAD', transactions: CHEQUING_ROWS }] },
        kinds,
      ),
    }));
    const later = new Date(Date.now() + 3_600_000).toISOString();
    await readPdfFile(db(), pdf.fileId, read, async (userId) => {
      expect(userId).toBe(USER);
      return { ok: false, resetAt: later };
    });
    expect(read).not.toHaveBeenCalled();
    let v = await view(id);
    expect(v).toMatchObject({ reading: 0, paused: 1 });
    expect(v.files.find((f) => f.id === pdf.fileId)).toMatchObject({ status: 'queued', pausedUntil: later });
    const bytes = await c.query(`SELECT 1 FROM statement_import_files WHERE id = $1::uuid AND pdf IS NOT NULL`, [pdf.fileId]);
    expect(bytes.rows).toHaveLength(1);

    // The rest can be looked at, but saving now would lose the waiting file.
    expect(await startImportJob(db(), USER, id, 'preview')).toBe('ok');
    await previewImport(db(), USER, id);
    expect(await startImportJob(db(), USER, id, 'apply')).toBe('PAUSED_FILES');
    expect(await resumePausedFiles(db(), USER, id)).toEqual([]);

    await c.query(`UPDATE statement_import_files SET paused_until = now() - interval '1 minute' WHERE id = $1::uuid`, [pdf.fileId]);
    expect(await resumePausedFiles(db(), OTHER, id)).toEqual([]);
    expect(await resumePausedFiles(db(), USER, id)).toEqual([pdf.fileId]);
    await readPdfFile(db(), pdf.fileId, read, async () => ({ ok: true }));
    v = await view(id);
    expect(v).toMatchObject({ reading: 0, paused: 0 });
    expect(v.accounts).toHaveLength(2);
    expect((await run(id, 'apply')).result).toMatchObject({ added: 7 });
  });

  it('caps the files of one import', async () => {
    const id = await createImport(db(), USER);
    for (let i = 0; i < MAX_IMPORT_FILES; i++) {
      await add(id, `f${i}.csv`, [account({ kind: 'credit_card', kindStated: true, last4: '1111', rows: [out('2026-03-02', `SHOP ${i}`, 1 + i)] })]);
    }
    const r = await addCsvFile(db(), USER, id, 'one more.csv', [account({ kind: 'credit_card', kindStated: true, last4: '1111', rows: CARD_ROWS })]);
    expect(r).toEqual({ ok: false, code: 'TOO_MANY_FILES' });
    expect((await view(id)).accounts).toHaveLength(1);
  });

  it('changing the kind of an account afterwards recounts its rows', async () => {
    const id = await createImport(db(), USER);
    await add(id, 'line.csv', [account({ kind: 'credit_card', kindStated: true, last4: '3333', rows: LINE_ROWS })]);
    const v = await run(id, 'apply');
    const accountId = v.result!.accounts[0]!.accountId;
    // Read as a card, the money moved to chequing counts as a purchase.
    expect(await spend()).toBeGreaterThan(2000);
    expect(await changeAccountKind(db(), USER, accountId, 'line_of_credit')).toBe('ok');
    expect(await spend()).toBeCloseTo(161.5, 2);
    expect(await changeAccountKind(db(), USER, accountId, 'mortgage')).toBe('INVALID');
    expect(await changeAccountKind(db(), OTHER, accountId, 'checking')).toBe('NOT_FOUND');
  });

  it('keeps every import to its owner', async () => {
    const id = await threeAccounts();
    expect(await getImport(db(), OTHER, id)).toBeNull();
    expect(await answerParts(db(), OTHER, id, (await view(id)).accounts[0]!.partIds, { kind: 'savings' })).toBe('NOT_FOUND');
    expect(await startImportJob(db(), OTHER, id, 'apply')).toBe('NOT_FOUND');
    await run(id, 'apply');
    expect(await undoImport(db(), OTHER, id)).toBe('NOT_FOUND');
    expect(await listImports(db(), OTHER)).toEqual([]);
    expect(await coverage(db(), OTHER)).toEqual([]);
    expect(await stored(OTHER)).toBe(0);
    const mine = await listImports(db(), USER);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ id, status: 'applied', added: 11, accounts: 3, files: ['chequing.csv', 'card.csv', 'line.csv'] });
  });

  describe('HTTP routes', () => {
    const call = (method: string, resource: string, opts: { userId?: string | null; body?: unknown; id?: string; fileId?: string } = {}, deps = {}) => {
      const userId = opts.userId === null ? undefined : (opts.userId ?? USER);
      const event = httpEvent({ method, path: resource, ...(userId ? { userId } : {}), body: opts.body });
      event.pathParameters = opts.id ? { id: opts.id, ...(opts.fileId ? { fileId: opts.fileId } : {}) } : null;
      return handleStatements(event, { db: db(), startWork: async () => undefined, ...deps });
    };
    const body = (r: { body: string }) => JSON.parse(r.body);

    it('needs a signed-in user on every route', async () => {
      for (const [m, p] of [
        ['GET', '/spending/account-kinds'],
        ['GET', '/spending/imports'],
        ['POST', '/spending/imports'],
        ['POST', '/spending/imports/{id}/undo'],
        ['PUT', '/spending/accounts/{id}/kind'],
      ] as const) {
        expect((await call(m, p, { userId: null })).statusCode).toBe(401);
      }
    });

    it('lists the kinds of account with how each is counted', async () => {
      const r = await call('GET', '/spending/account-kinds');
      expect(r.statusCode).toBe(200);
      const kinds = body(r).kinds as Array<{ kind: string; treatment: string }>;
      expect(kinds.find((k) => k.kind === 'line_of_credit')).toMatchObject({ treatment: 'credit_line' });
      expect(kinds.find((k) => k.kind === 'investment')).toMatchObject({ treatment: 'investment' });
    });

    it('runs an import from first file to undo', async () => {
      const created = await call('POST', '/spending/imports');
      expect(created.statusCode).toBe(201);
      const id = body(created).id as string;

      const file = await call('POST', '/spending/imports/{id}/files', {
        id,
        body: { fileName: 'card.csv', format: 'csv', accounts: [{ bankName: 'Northwind Bank', kindText: 'Mastercard', last4: '1111', currency: 'cad', rows: CARD_ROWS }] },
      });
      expect(file.statusCode).toBe(201);
      expect((await call('POST', '/spending/imports/{id}/files', { id, body: { fileName: 'x.csv', format: 'csv', accounts: [{ rows: [{ date: 'nope' }] }] } })).statusCode).toBe(400);
      expect((await call('POST', '/spending/imports/{id}/files', { id, userId: OTHER, body: { fileName: 'x.csv', format: 'csv', accounts: [{ rows: CARD_ROWS }] } })).statusCode).toBe(404);

      const started: unknown[] = [];
      const apply = await call('POST', '/spending/imports/{id}/apply', { id }, { startWork: async (e: unknown) => void started.push(e) });
      expect(apply.statusCode).toBe(202);
      expect(started).toEqual([{ importJob: { id, userId: USER, action: 'apply' } }]);
      await applyImport(db(), USER, id);

      const got = await call('GET', '/spending/imports/{id}', { id });
      expect(body(got)).toMatchObject({ status: 'applied', result: { added: 3 } });
      expect((await call('GET', '/spending/imports/{id}', { id, userId: OTHER })).statusCode).toBe(404);
      expect((await call('GET', '/spending/imports/{id}', { id: 'not-a-uuid' })).statusCode).toBe(400);

      const list = await call('GET', '/spending/imports');
      expect(body(list).imports).toHaveLength(1);
      expect(body(list).coverage).toHaveLength(1);

      expect((await call('POST', '/spending/imports/{id}/undo', { id, userId: OTHER })).statusCode).toBe(404);
      expect((await call('POST', '/spending/imports/{id}/undo', { id })).statusCode).toBe(200);
      expect(await stored()).toBe(0);
      expect((await call('POST', '/spending/imports/{id}/undo', { id })).statusCode).toBe(409);
    });

    it('asks for the password of a locked PDF, uses it once and does not keep it', async () => {
      const id = body(await call('POST', '/spending/imports')).id as string;
      const locked = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Encrypt 5 0 R >>\nendobj\n').toString('base64');
      const send = (password: string | undefined, unlockPdf: (pdf: Buffer, password: string) => Promise<unknown>) =>
        call('POST', '/spending/imports/{id}/files', { id, body: { fileName: 'locked.pdf', format: 'pdf', dataBase64: locked, password } }, { unlockPdf });
      // No password given: it is tried with none first, and asked for only when that fails.
      const asked = await send(undefined, async (_pdf, password) => {
        expect(password).toBe('');
        return { ok: false, error: 'wrong_password' };
      });
      expect(asked.statusCode).toBe(422);
      expect(body(asked).error.code).toBe('PDF_PASSWORD');
      const offline = await send(undefined, async () => ({ ok: false, error: 'unavailable' }));
      expect(body(offline).error.code).toBe('PDF_PASSWORD');

      const wrong = await send('guess', async () => ({ ok: false, error: 'wrong_password' }));
      expect(body(wrong).error.code).toBe('PDF_PASSWORD_WRONG');

      const opened = await send('open sesame', async (_pdf, password) => {
        expect(password).toBe('open sesame');
        return { ok: true, pdf: Buffer.from('%PDF-1.7 unlocked') };
      });
      expect(opened.statusCode).toBe(201);
      const kept = await c.query<{ pdf: Buffer }>(`SELECT pdf FROM statement_import_files WHERE id = $1::uuid`, [body(opened).fileId]);
      expect(kept.rows[0]!.pdf.toString()).toBe('%PDF-1.7 unlocked');
      const everything = await c.query<{ t: string }>(
        `SELECT row_to_json(f)::text AS t FROM statement_import_files f WHERE import_id = $1::uuid
         UNION ALL SELECT row_to_json(i)::text FROM statement_imports i WHERE id = $1::uuid`,
        [id],
      );
      expect(everything.rows.some((r) => r.t.includes('open sesame'))).toBe(false);
    });

    it('opens a PDF that is locked against editing only without asking for a password', async () => {
      const id = body(await call('POST', '/spending/imports')).id as string;
      const locked = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Encrypt 5 0 R >>\nendobj\n').toString('base64');
      const opened = await call(
        'POST',
        '/spending/imports/{id}/files',
        { id, body: { fileName: 'no-editing.pdf', format: 'pdf', dataBase64: locked } },
        { unlockPdf: async (_pdf: Buffer, password: string) => (password === '' ? { ok: true, pdf: Buffer.from('%PDF-1.7 open') } : { ok: false, error: 'failed' }) },
      );
      expect(opened.statusCode).toBe(201);
      const kept = await c.query<{ pdf: Buffer }>(`SELECT pdf FROM statement_import_files WHERE id = $1::uuid`, [body(opened).fileId]);
      expect(kept.rows[0]!.pdf.toString()).toBe('%PDF-1.7 open');
    });

    it('never returns the error text on a failure', async () => {
      const failing = { query: async () => Promise.reject(new Error('relation "secret_table" does not exist')) };
      const r = await handleStatements(httpEvent({ method: 'GET', path: '/spending/imports', userId: USER }), { db: failing });
      expect(r.statusCode).toBe(500);
      expect(r.body).not.toContain('secret_table');
    });
  });
});
