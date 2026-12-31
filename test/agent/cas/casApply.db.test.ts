/**
 * applyParsedCas / uploads against a disposable Postgres (CI=true or
 * RUN_DB_SMOKE=1). Synthetic users, ISINs and identifiers only.
 */
import { applyParsedCas, rebuildCasHoldings } from '../../../src/agent/cas/apply';
import { saveTotalCheck } from '../../../src/agent/cas/totals';
import { applyNavs } from '../../../src/agent/cas/nav';
import { loadIdentity, saveIdentity, setCamsPassword } from '../../../src/agent/cas/identity';
import type { ParsedAccount, ParsedCas, ParsedFolioScheme } from '../../../src/agent/cas/types';
import type { APIGatewayProxyEvent } from 'aws-lambda';
import { casStatus, handleCas, processUploadJob } from '../../../src/agent/handlers/cas';
import { syncCasGmail } from '../../../src/agent/cas/gmail';
import { loadConnection } from '../../../src/agent/spending/gmail/sync';
import type { GmailApi } from '../../../src/agent/spending/gmail/api';
import type { GmailMessage } from '../../../src/agent/spending/gmail/mime';
import type { CasParser } from '../../../src/agent/cas/parserClient';
import { asDb, closeSpendingDb, openSpendingDb, shouldRunSpendingDb, SPEND_USER } from '../spending/spendingDb';

const PAN = 'ABCDE1234F';
const USER = SPEND_USER.A;

function demat(clientId: string, equities: Array<[string, string, string]>): ParsedAccount {
  return {
    kind: 'demat', depository: 'CDSL', dpId: '12000000', clientId, brokerName: 'Example Broker', jointHolders: 0,
    equities: equities.map(([isin, symbol, units]) => ({ isin, name: symbol, symbol, exchange: 'NSE', units, price: '100', value: String(Number(units) * 100) })),
    mutualFunds: [], bonds: [],
  };
}

function cas(periodTo: string, accounts: ParsedAccount[], folios: ParsedFolioScheme[] = []): ParsedCas {
  return { ok: true, passwordIndex: 0, issuer: 'CDSL', casType: null, periodFrom: null, periodTo, warnings: 0, accounts, folios, skippedOtherInvestor: 0 };
}

const folio = (f: string, isin: string, units: string, nav: string): ParsedFolioScheme => ({
  folio: f, amc: 'Example AMC', isin, amfi: '100001', name: 'Example Flexi Cap Growth', type: 'EQUITY', rta: 'CAMS',
  units, nav, value: String(Number(units) * Number(nav)), cost: '1000', valuationDate: '2026-11-30',
  transactions: [{ date: '2026-11-05', type: 'PURCHASE_SIP', description: 'SIP', amount: '1000', units: '10', nav: '100', balance: units }],
});

async function newImport(c: Awaited<ReturnType<typeof openSpendingDb>>): Promise<string> {
  const r = await c.query<{ id: string }>(`INSERT INTO cas_imports (user_id, source, status) VALUES ($1, 'upload', 'running') RETURNING id::text`, [USER]);
  return r.rows[0]!.id;
}

async function clean(c: Awaited<ReturnType<typeof openSpendingDb>>) {
  for (const t of ['holdings', 'mf_transactions', 'mf_folios', 'india_demat_accounts', 'cas_imports', 'india_identities']) {
    await c.query(`DELETE FROM ${t} WHERE user_id = ANY($1::text[])`, [[SPEND_USER.A, SPEND_USER.B]]);
  }
}

(shouldRunSpendingDb ? describe : describe.skip)('CAS import (Postgres)', () => {
  afterAll(async () => {
    const c = await openSpendingDb();
    await clean(c);
    await c.query(`DELETE FROM gmail_connections WHERE user_id = ANY($1::text[])`, [[SPEND_USER.A, SPEND_USER.B]]);
    await c.query(`DELETE FROM portfolios WHERE user_id = ANY($1::text[])`, [[SPEND_USER.A, SPEND_USER.B]]);
    await closeSpendingDb();
  });

  it('imports accounts, merges a share held twice, keeps older statements as history, and waits on Kite matches', async () => {
    const c = await openSpendingDb();
    await clean(c);
    const db = asDb(c);
    await saveIdentity(db, USER, { pan: PAN, holds: 'both' });

    const nov = cas('2026-11-30', [
      demat('00000001', [['INE000000011', 'AAA', '10'], ['INE000000029', 'BBB', '5']]),
      demat('00000002', [['INE000000011', 'AAA', '4']]),
      { kind: 'mf_folios', depository: 'CDSL', dpId: null, clientId: null, brokerName: null, jointHolders: 0, equities: [], bonds: [],
        mutualFunds: [{ isin: 'INF000000013', name: 'Example Fund', amfi: '100001', folio: '123/45', units: '50', nav: '20', value: '1000', cost: '900' }] },
    ]);
    const r1 = await applyParsedCas(db, USER, await newImport(c), nov, '2026-12-21');
    expect(r1).toMatchObject({ status: 'imported', accounts: 3 });

    const h = await c.query(`SELECT symbol, shares::float AS shares, broker_account_id, currency FROM holdings WHERE user_id = $1 AND broker_source = 'cas' ORDER BY symbol`, [USER]);
    expect(h.rows).toEqual([
      { symbol: 'AAA.NS', shares: 14, broker_account_id: 'multiple', currency: 'INR' },
      { symbol: 'BBB.NS', shares: 5, broker_account_id: '1200000000000001', currency: 'INR' },
      { symbol: 'MF:100001', shares: 50, broker_account_id: 'mf-folios', currency: 'INR' },
    ]);

    // Shares carry no cost in a statement: stored as unknown (average_price 0,
    // invested and pnl NULL), never as cost = price. The fund's cost is known.
    // The account type is the kind of account the statement lists it under.
    const money = await c.query(
      `SELECT symbol, account_type, average_price::float AS avg, total_invested::float AS invested, pnl::float AS pnl, current_value::float AS value
         FROM holdings WHERE user_id = $1 AND broker_source = 'cas' ORDER BY symbol`,
      [USER],
    );
    expect(money.rows).toEqual([
      { symbol: 'AAA.NS', account_type: 'demat', avg: 0, invested: null, pnl: null, value: 1400 },
      { symbol: 'BBB.NS', account_type: 'demat', avg: 0, invested: null, pnl: null, value: 500 },
      { symbol: 'MF:100001', account_type: 'mutual_fund_folio', avg: 18, invested: 900, pnl: 100, value: 1000 },
    ]);

    // An older statement arriving later is history only.
    const oct = cas('2026-10-31', [demat('00000001', [['INE000000011', 'AAA', '1']])]);
    expect((await applyParsedCas(db, USER, await newImport(c), oct, '2026-12-21')).status).toBe('history');
    const aaa = await c.query(`SELECT shares::float AS s FROM holdings WHERE user_id = $1 AND symbol = 'AAA.NS'`, [USER]);
    expect(aaa.rows[0]).toEqual({ s: 14 });

    // A new demat whose shares the Kite connection already holds waits for the user.
    await c.query(
      `INSERT INTO holdings (user_id, symbol, shares, average_price, currency, broker_source, isin)
       VALUES ($1, 'KKK', 3, 10, 'INR', 'kite', 'INE000000037')`,
      [USER],
    );
    await applyParsedCas(db, USER, await newImport(c), cas('2026-12-15', [demat('00000003', [['INE000000037', 'KKK', '3']])]), '2026-12-21');
    const acct = await c.query(`SELECT id, covered_by, suggested FROM india_demat_accounts WHERE user_id = $1 AND client_id = '00000003'`, [USER]);
    expect(acct.rows[0]).toMatchObject({ covered_by: 'pending', suggested: 'kite' });
    expect((await c.query(`SELECT 1 FROM holdings WHERE user_id = $1 AND symbol = 'KKK.NS'`, [USER])).rows).toHaveLength(0);

    // User says CAS should import it after all.
    await c.query(`UPDATE india_demat_accounts SET covered_by = 'cas' WHERE id = $1`, [acct.rows[0].id]);
    await rebuildCasHoldings(db, USER);
    expect((await c.query(`SELECT 1 FROM holdings WHERE user_id = $1 AND symbol = 'KKK.NS'`, [USER])).rows).toHaveLength(1);

    // Another user sees none of it.
    expect((await casStatus(db, SPEND_USER.B)).accounts).toEqual([]);
    const status = await casStatus(db, USER, Date.parse('2026-12-21T00:00:00Z'));
    expect(status.identity).toMatchObject({ panLast4: '234F', holds: 'both' });
    expect(JSON.stringify(status)).not.toContain(PAN);
    expect(status.accounts.map((a) => a.coveredBy).sort()).toEqual(['cas', 'cas', 'cas', 'cas']);
  });

  it('stores CAMS folios and transactions once, and prices them from AMFI NAVs', async () => {
    const c = await openSpendingDb();
    await clean(c);
    const db = asDb(c);
    await saveIdentity(db, USER, { pan: PAN });
    const st = cas('2026-11-30', [], [folio('9/1', 'INF000000021', '10', '100')]);
    await applyParsedCas(db, USER, await newImport(c), st, '2026-12-21');
    const again = await applyParsedCas(db, USER, await newImport(c), st, '2026-12-21');
    expect(again.transactions).toBe(0);
    await applyNavs(db, new Map([['INF000000021', {
      amfiCode: '100001', isin: 'INF000000021', nav: 110, date: '2026-12-19',
      name: 'Example Flexi Cap Fund - Direct Growth', amc: 'Example Mutual Fund',
    }]]));
    const h = await c.query(`SELECT current_price::float AS p, current_value::float AS v, company_name FROM holdings WHERE user_id = $1 AND broker_source = 'cas'`, [USER]);
    expect(h.rows[0]).toEqual({ p: 110, v: 1100, company_name: 'Example Flexi Cap Fund - Direct Growth' });
    // The NAV job moves the gain of a known cost and leaves an unknown one unknown.
    expect((await c.query(`SELECT pnl::float AS pnl FROM holdings WHERE user_id = $1 AND broker_source = 'cas'`, [USER])).rows[0]).toEqual({ pnl: 100 });
    await c.query(`UPDATE holdings SET average_price = 0, total_invested = NULL, pnl = NULL WHERE user_id = $1 AND broker_source = 'cas'`, [USER]);
    await applyNavs(db, new Map([['INF000000021', { amfiCode: '100001', isin: 'INF000000021', nav: 111, date: '2026-12-20' }]]));
    expect((await c.query(`SELECT pnl, current_value::float AS v FROM holdings WHERE user_id = $1 AND broker_source = 'cas'`, [USER])).rows[0]).toEqual({ pnl: null, v: 1110 });
    const f = await c.query(`SELECT amc FROM mf_folios WHERE user_id = $1`, [USER]);
    expect(f.rows[0]).toEqual({ amc: 'Example Mutual Fund' });
    // Any fund house AMFI lists is learned, with no seed or code change.
    const sch = await c.query(`SELECT name, amc FROM mf_schemes WHERE isin = 'INF000000021'`);
    expect(sch.rows[0]).toEqual({ name: 'Example Flexi Cap Fund - Direct Growth', amc: 'Example Mutual Fund' });
    const amc = await c.query(`SELECT id FROM mf_amcs WHERE lower(name) = 'example mutual fund'`);
    expect(amc.rows[0]).toEqual({ id: 'example-mutual-fund' });
    await c.query(`DELETE FROM mf_amcs WHERE id = 'example-mutual-fund'`);
    // Each run records that day's NAV (the fund's price line).
    const hist = await c.query(`SELECT nav_date::text AS d, nav::float AS nav FROM mf_nav_history WHERE isin = 'INF000000021' ORDER BY nav_date`);
    expect(hist.rows).toEqual([{ d: '2026-12-19', nav: 110 }, { d: '2026-12-20', nav: 111 }]);
    await c.query(`DELETE FROM mf_nav_history WHERE isin = 'INF000000021'`);
    await c.query(`DELETE FROM mf_schemes WHERE isin = 'INF000000021'`);
  });

  // One statement per call, with the import row the real flow writes first.
  async function importStatement(c: Awaited<ReturnType<typeof openSpendingDb>>, parsed: ParsedCas) {
    const id = await newImport(c);
    await c.query(`UPDATE cas_imports SET issuer = $2, cas_type = $3 WHERE id = $1::uuid`, [id, parsed.issuer, parsed.casType]);
    await saveTotalCheck(asDb(c), id, parsed);
    return applyParsedCas(asDb(c), USER, id, parsed, '2026-12-21');
  }
  const depository = (periodTo: string, funds: Array<[folio: string, isin: string, amfi: string, units: string]>) =>
    cas(periodTo, [{
      kind: 'mf_folios', depository: null, dpId: null, clientId: null, brokerName: null, jointHolders: 0, equities: [], bonds: [],
      reportedValue: String(funds.reduce((sum, f) => sum + Number(f[3]) * 10, 0)),
      mutualFunds: funds.map(([f, isin, amfi, units]) => ({ isin, name: `Fund ${amfi}`, amfi, folio: f, units, nav: '10', value: String(Number(units) * 10), cost: null })),
    }]);
  const registrar = (periodTo: string, funds: Array<[string, string, string]>): ParsedCas => ({
    ...cas(periodTo, [], funds.map(([f, isin, units]) => folio(f, isin, units, '10'))), issuer: 'CAMS', casType: 'DETAILED',
  });
  const units = async (c: Awaited<ReturnType<typeof openSpendingDb>>) =>
    (await c.query(`SELECT symbol, shares::float AS u FROM holdings WHERE user_id = $1 AND broker_source = 'cas' ORDER BY symbol`, [USER])).rows
      .map((r) => `${(r as { symbol: string }).symbol}=${(r as { u: number }).u}`);

  it('counts one folio once across statement types, and adds different folios up', async () => {
    const c = await openSpendingDb();
    await clean(c);
    await saveIdentity(asDb(c), USER, { pan: PAN });
    const cdsl = depository('2026-11-30', [['12345678/0', 'INF000000021', '100001', '100']]);
    const cams = registrar('2026-11-30', [['12345678 / 0', 'INF000000021', '100']]);
    await importStatement(c, cdsl);
    await importStatement(c, cams);
    expect(await units(c)).toEqual(['MF:100001=100']);
    await importStatement(c, cdsl);
    expect(await units(c)).toEqual(['MF:100001=100']);
    // A second folio of the same fund, even with equal units, is more units.
    await importStatement(c, registrar('2026-12-10', [['12345678 / 0', 'INF000000021', '110'], ['99999999 / 0', 'INF000000021', '110']]));
    expect(await units(c)).toEqual(['MF:100001=220']);
    // A later redemption in one form clears the folio, whatever the other form said.
    await importStatement(c, registrar('2026-12-15', [['12345678 / 0', 'INF000000021', '0']]));
    expect(await units(c)).toEqual(['MF:100001=110']);
  });

  it('gives the same holdings whatever order statements arrive in', async () => {
    const statements = [
      depository('2026-11-30', [['12345678/0', 'INF000000021', '100001', '100']]),
      depository('2026-06-30', [['12345678/0', 'INF000000021', '100001', '60'], ['5556667/1', 'INF000000039', '100002', '70']]),
      registrar('2026-09-30', [['12345678 / 0', 'INF000000021', '80'], ['7778889 / 0', 'INF000000047', '5']]),
    ];
    const c = await openSpendingDb();
    for (const order of [[0, 1, 2], [2, 1, 0], [1, 0, 2]]) {
      await clean(c);
      await saveIdentity(asDb(c), USER, { pan: PAN });
      for (const i of order) await importStatement(c, statements[i]!);
      expect(await units(c)).toEqual(['MF:100001=100']);
    }
  });

  it('drops a fund only with proof, and flags one it cannot settle', async () => {
    const c = await openSpendingDb();
    const old = depository('2025-06-30', [['12345678/0', 'INF000000021', '100001', '60'], ['5556667/1', 'INF000000039', '100002', '70']]);
    const flagged = async () => (await casStatus(asDb(c), USER)).unconfirmedFunds;

    // The newer statement's rows do not add up to its printed total: it proves nothing about the missing fund.
    await clean(c);
    await saveIdentity(asDb(c), USER, { pan: PAN });
    await importStatement(c, old);
    const misread = depository('2026-11-30', [['12345678/0', 'INF000000021', '100001', '100']]);
    misread.accounts[0]!.reportedValue = '1700';
    await importStatement(c, misread);
    expect(await units(c)).toEqual(['MF:100001=100', 'MF:100002=70']);
    expect(await flagged()).toEqual([{ name: 'Fund 100002', units: 70, value: 700, lastSeen: '2025-06-30' }]);
    const h = await c.query(`SELECT unconfirmed, statement_date::text AS d FROM holdings WHERE user_id = $1 ORDER BY symbol`, [USER]);
    expect(h.rows).toEqual([{ unconfirmed: false, d: '2026-11-30' }, { unconfirmed: true, d: '2025-06-30' }]);
    expect((await casStatus(asDb(c), USER)).attention).toEqual(expect.arrayContaining(['unconfirmed_funds', 'statement_mismatch']));

    // A registrar statement can be for chosen fund houses: it does not prove it either.
    await importStatement(c, registrar('2026-12-10', [['12345678 / 0', 'INF000000021', '100']]));
    expect(await units(c)).toEqual(['MF:100001=100', 'MF:100002=70']);

    // A transaction that leaves 0 units does.
    await c.query(
      `INSERT INTO mf_transactions (user_id, folio, isin, txn_date, txn_type, units, balance) VALUES ($1, '5556667 / 1', 'INF000000039', '2025-08-01', 'SWITCH_OUT', -70, 0)`,
      [USER],
    );
    await rebuildCasHoldings(asDb(c), USER);
    expect(await units(c)).toEqual(['MF:100001=100']);
    expect(await flagged()).toEqual([]);
  });

  it('keeps value equal to units at the price when folios come from statements of different dates', async () => {
    const c = await openSpendingDb();
    await clean(c);
    await saveIdentity(asDb(c), USER, { pan: PAN });
    await importStatement(c, registrar('2026-10-31', [['111 / 0', 'INF000000021', '100']]));
    const later = registrar('2026-12-10', [['222 / 0', 'INF000000021', '50']]);
    Object.assign(later.folios[0]!, { nav: '12', value: '600', valuationDate: '2026-12-10' });
    await importStatement(c, later);
    const h = await c.query(`SELECT shares::float8 AS shares, current_price::float8 AS price, current_value::float8 AS value FROM holdings WHERE user_id = $1`, [USER]);
    expect(h.rows).toEqual([{ shares: 150, price: 12, value: 1800 }]);
  });

  it('values holdings at a newer stored close or NAV, not the statement price', async () => {
    const c = await openSpendingDb();
    await clean(c);
    await saveIdentity(asDb(c), USER, { pan: PAN });
    const sec = await c.query(
      `INSERT INTO securities (market, symbol, exchange, isin, currency, name)
       VALUES ('IN', 'CASPRICET', 'NSE', 'INE000000102', 'INR', 'Price Test Ltd')
       ON CONFLICT (market, symbol) DO UPDATE SET isin = EXCLUDED.isin RETURNING id`,
    );
    const id = sec.rows[0].id;
    try {
      await c.query(`INSERT INTO security_prices (security_id, price_date, close, prev_close, source) VALUES ($1, '2026-12-22', 162, 160, 'nse_bhavcopy')`, [id]);
      await c.query(`INSERT INTO mf_nav_history (isin, nav_date, nav) VALUES ('INF000000021', '2026-12-22', 12.5) ON CONFLICT (isin, nav_date) DO UPDATE SET nav = EXCLUDED.nav`);
      const st = depository('2026-11-30', [['1/0', 'INF000000021', '100001', '10']]);
      st.accounts.push(demat('00000010', [['INE000000102', 'CASPRICET', '2']]));
      const read = async () => (await c.query(
        `SELECT symbol, current_price::float AS p, current_value::float AS v, day_change::float AS d FROM holdings
          WHERE user_id = $1 AND broker_source = 'cas' ORDER BY symbol`, [USER])).rows;
      await importStatement(c, st);
      expect(await read()).toEqual([
        { symbol: 'CASPRICET.NS', p: 162, v: 324, d: 4 },
        { symbol: 'MF:100001', p: 12.5, v: 125, d: null },
      ]);
      // A statement newer than the stored prices keeps its own.
      st.periodTo = '2026-12-31';
      await importStatement(c, st);
      expect((await read()).map((r) => (r as { p: number }).p)).toEqual([100, 10]);
    } finally {
      await c.query(`DELETE FROM mf_nav_history WHERE isin = 'INF000000021'`);
      await c.query(`DELETE FROM holdings WHERE security_id = $1`, [id]);
      await c.query(`DELETE FROM securities WHERE id = $1`, [id]);
    }
  });

  it('links CAS shares to their securities row on every rebuild', async () => {
    const c = await openSpendingDb();
    await clean(c);
    const db = asDb(c);
    await saveIdentity(db, USER, { pan: PAN, holds: 'demat' });
    const sec = await c.query(
      `INSERT INTO securities (market, symbol, exchange, isin, currency, name)
       VALUES ('IN', 'CASLINKT', 'NSE', 'INE000000094', 'INR', 'Link Test Ltd')
       ON CONFLICT (market, symbol) DO UPDATE SET isin = EXCLUDED.isin RETURNING id`,
    );
    try {
      await applyParsedCas(db, USER, await newImport(c), cas('2026-11-30', [demat('00000009', [['INE000000094', 'CASLINKT', '2']])]), '2026-12-21');
      const h = await c.query(`SELECT security_id FROM holdings WHERE user_id = $1 AND symbol = 'CASLINKT.NS'`, [USER]);
      expect(h.rows[0]).toEqual({ security_id: sec.rows[0].id });
    } finally {
      await c.query(`DELETE FROM holdings WHERE security_id = $1`, [sec.rows[0].id]);
      await c.query(`DELETE FROM securities WHERE id = $1`, [sec.rows[0].id]);
    }
  });

  it('runs a queued upload with the stored password and clears the PDF', async () => {
    const c = await openSpendingDb();
    await clean(c);
    const db = asDb(c);
    await saveIdentity(db, USER, { pan: PAN });
    await setCamsPassword(db, USER, 'Abcdef12#');
    const ins = await c.query<{ id: string }>(
      `INSERT INTO cas_imports (user_id, source, status, pdf, file_hash) VALUES ($1, 'upload', 'queued', $2, 'h1') RETURNING id::text`,
      [USER, Buffer.from('%PDF-1.7 synthetic')],
    );
    const parser: CasParser = async ({ passwords }) =>
      passwords.includes('Abcdef12#')
        ? { ...cas('2026-11-30', [], [folio('9/2', 'INF000000039', '1', '10')]), passwordIndex: passwords.indexOf('Abcdef12#') }
        : { ok: false, error: 'wrong_password' };
    expect(await processUploadJob(db, parser, ins.rows[0]!.id)).toBe('imported');
    const row = await c.query(`SELECT status, pdf, password_used FROM cas_imports WHERE id = $1::uuid`, [ins.rows[0]!.id]);
    expect(row.rows[0]).toEqual({ status: 'imported', pdf: null, password_used: 'cams' });
    // Running it again does nothing.
    expect(await processUploadJob(db, parser, ins.rows[0]!.id)).toBe('skipped');
  });

  it('a statement that could not be opened can be cleared from the list, and only by its owner', async () => {
    const c = await openSpendingDb();
    await clean(c);
    const db = asDb(c);
    const env = { CAS_IMPORT_ENABLED: 'true' } as NodeJS.ProcessEnv;
    const ins = await c.query<{ id: string; status: string }>(
      `INSERT INTO cas_imports (user_id, source, status, error_code, gmail_message_id) VALUES
         ($1, 'gmail', 'wrong_password', 'WRONG_PASSWORD', 'm1'), ($1, 'gmail', 'imported', NULL, 'm2')
       RETURNING id::text, status`,
      [USER],
    );
    const failed = ins.rows.find((r) => r.status === 'wrong_password')!.id;
    const imported = ins.rows.find((r) => r.status === 'imported')!.id;
    const call = (method: string, resource: string, id: string | null, userId: string) =>
      handleCas(
        { httpMethod: method, resource, body: null, isBase64Encoded: false, pathParameters: id ? { id } : null, requestContext: { requestId: 'r', authorizer: { userId } } } as unknown as APIGatewayProxyEvent,
        { env, db },
      );
    const listed = async () => (JSON.parse((await call('GET', '/cas/status', null, USER)).body) as { imports: Array<{ id: string }>; attention: string[] });

    expect((await listed()).attention).toContain('wrong_password');
    expect((await call('POST', '/cas/imports/{id}/dismiss', failed, SPEND_USER.B)).statusCode).toBe(404);
    expect((await call('POST', '/cas/imports/{id}/dismiss', 'nope', USER)).statusCode).toBe(400);
    // A statement that imported is a record, not an error: it stays.
    expect((await call('POST', '/cas/imports/{id}/dismiss', imported, USER)).statusCode).toBe(404);
    expect((await call('POST', '/cas/imports/{id}/dismiss', failed, USER)).statusCode).toBe(200);

    const after = await listed();
    expect(after.imports.map((i) => i.id)).toEqual([imported]);
    expect(after.attention).not.toContain('wrong_password');
    // The row is kept, so the same email is not fetched and shown again.
    const kept = await c.query(`SELECT 1 FROM cas_imports WHERE id = $1::uuid AND dismissed_at IS NOT NULL`, [failed]);
    expect(kept.rows).toHaveLength(1);
  });

  it('asks for a password only when an unopened email could be newer than what is imported', async () => {
    const c = await openSpendingDb();
    await clean(c);
    const db = asDb(c);
    await saveIdentity(db, USER, { pan: PAN, holds: 'mf' });
    // Two old registrar emails that never opened, then a newer registrar statement uploaded and imported.
    await c.query(
      `INSERT INTO cas_imports (user_id, source, status, error_code, gmail_message_id, sender, received_at, cas_type, issuer, period_to) VALUES
         ($1, 'gmail', 'wrong_password', 'WRONG_PASSWORD', 'old1', 'donotreply@camsonline.com', '2026-03-02', NULL, NULL, NULL),
         ($1, 'gmail', 'wrong_password', 'WRONG_PASSWORD', 'old2', 'samfs@kfintech.com', '2026-06-10', NULL, NULL, NULL),
         ($1, 'upload', 'imported', NULL, NULL, NULL, NULL, 'DETAILED', 'CAMS', '2026-12-20')`,
      [USER],
    );
    await c.query(`UPDATE cas_imports SET created_at = '2026-12-21' WHERE user_id = $1 AND source = 'upload'`, [USER]);
    let status = await casStatus(db, USER, Date.parse('2026-12-22T00:00:00Z'));
    expect(status.attention).not.toContain('wrong_password');
    expect(status.supersededStatements).toBe(2);
    expect(status.imports.map((i) => [i.senderDomain, i.superseded, i.receivedAt?.slice(0, 10) ?? null])).toEqual([
      [null, false, null],
      ['kfintech.com', true, '2026-06-10'],
      ['camsonline.com', true, '2026-03-02'],
    ]);

    // An email that arrived after the imported statement ends may hold something newer.
    await c.query(
      `INSERT INTO cas_imports (user_id, source, status, error_code, gmail_message_id, sender, received_at)
       VALUES ($1, 'gmail', 'wrong_password', 'WRONG_PASSWORD', 'new1', 'donotreply@camsonline.com', '2026-12-28')`,
      [USER],
    );
    status = await casStatus(db, USER, Date.parse('2026-12-29T00:00:00Z'));
    expect(status.attention).toContain('wrong_password');
    expect(status.imports[0]).toMatchObject({ senderDomain: 'camsonline.com', superseded: false });

    // A depository statement proves nothing about registrar emails.
    await c.query(`UPDATE cas_imports SET cas_type = NULL, issuer = 'CDSL' WHERE user_id = $1 AND source = 'upload'`, [USER]);
    status = await casStatus(db, USER, Date.parse('2026-12-29T00:00:00Z'));
    expect(status.supersededStatements).toBe(0);
  });

  it('asks about Kite when Kite is connected after the statement, and never hands Kite an account it does not hold', async () => {
    const c = await openSpendingDb();
    await clean(c);
    const db = asDb(c);
    await saveIdentity(db, USER, { pan: PAN, holds: 'demat' });
    const pf = await c.query<{ id: number }>(`INSERT INTO portfolios (user_id, name) VALUES ($1, 'P') RETURNING id`, [USER]);
    const statement = cas('2026-09-30', [
      { ...demat('00000001', [['INE000000011', 'AAA', '10'], ['INE000000029', 'BBB', '5']]), brokerName: 'PRIVATE LIMITED' },
      demat('00000002', [['INE000000037', 'CCC', '7']]),
    ]);
    await applyParsedCas(db, USER, await newImport(c), statement, '2026-12-21');
    let status = await casStatus(db, USER);
    expect(status.attention).not.toContain('kite_overlap');
    // Only the tail of the broker's name survived in the PDF: no name is better than a wrong one.
    expect(status.accounts.map((a) => a.brokerName)).toEqual([null, 'Example Broker']);
    const names = await c.query<{ account_name: string }>(`SELECT DISTINCT account_name FROM holdings WHERE user_id = $1 AND broker_source = 'cas' ORDER BY 1`, [USER]);
    expect(names.rows.map((r) => r.account_name)).toEqual(['Demat account ••0001', 'Example Broker ••0002']);

    const put = (id: number, coveredBy: string) =>
      handleCas(
        { httpMethod: 'PUT', resource: '/cas/accounts/{id}', pathParameters: { id: String(id) }, body: JSON.stringify({ coveredBy }), requestContext: { authorizer: { userId: USER } } } as unknown as APIGatewayProxyEvent,
        { db, env: { CAS_IMPORT_ENABLED: 'true' } as NodeJS.ProcessEnv },
      );
    const [first, second] = status.accounts as [typeof status.accounts[number], typeof status.accounts[number]];
    // Kite is not connected: leaving the account to Kite would only take its shares out of the totals.
    expect((await put(first.id, 'kite')).statusCode).toBe(409);
    expect((await c.query(`SELECT 1 FROM holdings WHERE user_id = $1 AND broker_source = 'cas'`, [USER])).rows).toHaveLength(3);

    // Kite is connected later and holds the first account's shares, with different units after trades.
    await c.query(
      `INSERT INTO holdings (user_id, portfolio_id, symbol, shares, average_price, current_price, currency, broker_source, isin)
       VALUES ($1, $2, 'AAA', 12, 1, 1, 'INR', 'kite', 'INE000000011'), ($1, $2, 'BBB', 5, 1, 1, 'INR', 'kite', 'INE000000029')`,
      [USER, pf.rows[0]!.id],
    );
    status = await casStatus(db, USER);
    expect(status.attention).toContain('kite_overlap');
    expect(status.accounts.map((a) => [a.kiteOverlap, a.kiteQuestion])).toEqual([[1, true], [null, false]]);
    expect((await put(second.id, 'kite')).statusCode).toBe(409);

    // "No, import from statement" is remembered: the question is not asked again.
    expect((await put(first.id, 'cas')).statusCode).toBe(200);
    status = await casStatus(db, USER);
    expect(status.attention).not.toContain('kite_overlap');
    expect(status.accounts[0]).toMatchObject({ coveredBy: 'cas', kiteQuestion: false, kiteOverlap: 1 });

    // "Kite covers it" takes only that account's shares out of the statement holdings.
    expect((await put(first.id, 'kite')).statusCode).toBe(200);
    const left = await c.query<{ symbol: string }>(`SELECT symbol FROM holdings WHERE user_id = $1 AND broker_source = 'cas'`, [USER]);
    expect(left.rows.map((r) => r.symbol)).toEqual(['CCC.NS']);

    // A later statement that prints the name in full replaces the cut-off one.
    const next = cas('2026-10-31', [{ ...demat('00000001', [['INE000000011', 'AAA', '10']]), brokerName: 'Example Securities Private Limited' }]);
    await applyParsedCas(db, USER, await newImport(c), next, '2026-12-21');
    expect((await casStatus(db, USER)).accounts[0]!.brokerName).toBe('Example Securities Private Limited');
    await c.query(`DELETE FROM holdings WHERE user_id = $1`, [USER]);
  });

  it('imports this user’s CDSL emails and silently skips another investor’s in the same inbox', async () => {
    const c = await openSpendingDb();
    await clean(c);
    await c.query(`DELETE FROM gmail_connections WHERE user_id = $1`, [USER]);
    const db = asDb(c);
    await saveIdentity(db, USER, { pan: PAN });
    await c.query(
      `INSERT INTO gmail_connections (id, user_id, email_address, access_token, refresh_token, token_expiry, banks, sync_status)
       VALUES ('gc_cas_a', $1, 'someone@example.test', 'x', 'y', now() + interval '1 hour', ARRAY['rbc'], 'active')`,
      [USER],
    );
    const pdf = (tag: string) => Buffer.from(`%PDF-1.7 ${tag}`).toString('base64url');
    const msg = (id: string, from: string, tag: string): GmailMessage => ({
      id,
      internalDate: String(Date.parse('2026-12-10T00:00:00Z')),
      payload: {
        mimeType: 'multipart/mixed',
        headers: [{ name: 'From', value: from }],
        parts: [{ mimeType: 'application/pdf', filename: 'cas.pdf', body: { attachmentId: `att${tag}` } } as never],
      },
    });
    const msgs = [msg('m1', 'CDSL <eCAS@cdslstatement.com>', 'mine'), msg('m2', 'CDSL <eCAS@cdslstatement.com>', 'huf')];
    const api: GmailApi = {
      getProfile: async () => ({ emailAddress: 'someone@example.test' }),
      listMessages: async () => ({ ids: msgs.map((m) => m.id), nextPageToken: null }),
      getMessage: async (id) => msgs.find((m) => m.id === id)!,
      getMetadata: async (id) => msgs.find((m) => m.id === id)!,
      getAttachment: async (_id, aid) => ({ data: pdf(aid.slice(3)) }),
    };
    // Only "mine" opens with this user's PAN.
    const parser: CasParser = async ({ pdf: bytes }) =>
      bytes.toString('latin1').includes('mine') ? cas('2026-11-30', [], [folio('7/1', 'INF000000047', '2', '10')]) : { ok: false, error: 'wrong_password' };
    const conn = (await loadConnection(db, USER))!;
    const r = await syncCasGmail(db, conn, { api, parser, now: () => Date.parse('2026-12-21T00:00:00Z') });
    expect(r).toMatchObject({ looked: 2, imported: 1, notMine: 1, failed: 0, backfillDone: true });
    // A second run looks at nothing new.
    expect((await syncCasGmail(db, conn, { api, parser })).looked).toBe(0);
    const status = await casStatus(db, USER);
    expect(status.imports).toHaveLength(1);
    expect(status.otherInvestorStatements).toBe(1);
    await c.query(`DELETE FROM gmail_connections WHERE user_id = $1`, [USER]);
  });

  it('checks the totals of a statement imported before the check existed, and then settles old folios', async () => {
    const c = await openSpendingDb();
    await clean(c);
    const db = asDb(c);
    await saveIdentity(db, USER, { pan: PAN });
    const newest = depository('2026-11-30', [['12345678/0', 'INF000000021', '100001', '100']]);
    await importStatement(c, newest);
    await importStatement(c, depository('2025-06-30', [['5556667/1', 'INF000000039', '100002', '70']]));
    await c.query(
      `UPDATE cas_imports SET source = 'gmail', status = 'imported', total_check = NULL,
              gmail_message_id = 'g' || left(id::text, 8), period_to = CASE WHEN total_check -> 'mf-folios' ->> 'printed' = '1000' THEN DATE '2026-11-30' ELSE DATE '2025-06-30' END
        WHERE user_id = $1`,
      [USER],
    );
    await c.query(`UPDATE mf_folios SET units = 70, unconfirmed = false WHERE user_id = $1 AND isin = 'INF000000039'`, [USER]);
    await rebuildCasHoldings(db, USER);
    expect(await units(c)).toEqual(['MF:100001=100', 'MF:100002=70']);

    await c.query(
      `INSERT INTO gmail_connections (id, user_id, email_address, access_token, refresh_token, token_expiry, banks, sync_status)
       VALUES ('gc_cas_b', $1, 'someone@example.test', 'x', 'y', now() + interval '1 hour', ARRAY['rbc'], 'active')`,
      [USER],
    );
    let read = 0;
    const api: GmailApi = {
      getProfile: async () => ({ emailAddress: 'someone@example.test' }),
      listMessages: async () => ({ ids: [], nextPageToken: null }),
      getMessage: async (id) => ({ id, payload: { mimeType: 'application/pdf', filename: 'cas.pdf', body: { attachmentId: 'a' } } }) as never,
      getMetadata: async (id) => ({ id }) as never,
      getAttachment: async () => ({ data: Buffer.from('%PDF-1.7').toString('base64url') }),
    };
    const parser: CasParser = async () => { read += 1; return newest; };
    const conn = (await loadConnection(db, USER))!;
    await syncCasGmail(db, conn, { api, parser });
    await syncCasGmail(db, conn, { api, parser });
    expect(read).toBe(1);
    expect(await units(c)).toEqual(['MF:100001=100']);
    await c.query(`DELETE FROM gmail_connections WHERE user_id = $1`, [USER]);
  });

  it('a different PAN wipes the previous investor’s CAS data', async () => {
    const c = await openSpendingDb();
    const db = asDb(c);
    expect((await c.query(`SELECT 1 FROM holdings WHERE user_id = $1 AND broker_source = 'cas'`, [USER])).rows.length).toBeGreaterThan(0);
    const r = await saveIdentity(db, USER, { pan: 'ZZZZZ9999Z' });
    expect(r.panChanged).toBe(true);
    expect((await c.query(`SELECT 1 FROM holdings WHERE user_id = $1 AND broker_source = 'cas'`, [USER])).rows).toHaveLength(0);
    expect((await loadIdentity(db, USER))?.camsPassword).toBeNull();
  });
});
