import type { APIGatewayProxyEvent } from 'aws-lambda';
import { holdingSymbol, accountKey, cleanCasName, MF_FOLIOS_KEY } from '../../../src/agent/cas/apply';
import { buildCasQuery, casSenders, CAS_SENDERS, findPdf } from '../../../src/agent/cas/gmail';
import {
  generateCamsPassword,
  isValidCamsPassword,
  normalizeDob,
  normalizePan,
  passwordCandidates,
  type IndiaIdentity,
} from '../../../src/agent/cas/identity';
import { folioKeys } from '../../../src/agent/cas/folios';
import { amcId, parseAmfiDate, parseNavFile } from '../../../src/agent/cas/nav';
import { processCasPdf } from '../../../src/agent/cas/process';
import type { CasParser } from '../../../src/agent/cas/parserClient';
import type { ParsedCas } from '../../../src/agent/cas/types';
import { handleCas } from '../../../src/agent/handlers/cas';

// Synthetic identifier in the right shape; not a real person's.
const PAN = 'ABCDE1234F';
const identity: IndiaIdentity = {
  userId: 'user_cas',
  pan: PAN,
  panLast4: '234F',
  dob: '1990-02-03',
  camsPassword: 'Kx7pQ2m9a#',
  holds: 'both',
  gmailBackfillDone: false,
};

describe('identity helpers', () => {
  it('normalizes PAN and rejects other shapes', () => {
    expect(normalizePan(' abcde1234f ')).toBe(PAN);
    expect(normalizePan('ABCD1234F')).toBeNull();
    expect(normalizePan(12)).toBeNull();
  });

  it('accepts only real past dates of birth', () => {
    const now = new Date('2026-12-21T00:00:00Z');
    expect(normalizeDob('1990-02-03', now)).toBe('1990-02-03');
    expect(normalizeDob('1990-02-30', now)).toBeNull();
    expect(normalizeDob('2027-01-01', now)).toBeNull();
    expect(normalizeDob('03/02/1990', now)).toBeNull();
  });

  it('orders password candidates by statement source', () => {
    const labels = (s: Parameters<typeof passwordCandidates>[1], up?: string) =>
      passwordCandidates(identity, s, up).map((c) => c.label);
    expect(labels('depository')).toEqual(['pan', 'pan_dob']);
    expect(labels('rta')).toEqual(['cams', 'pan', 'pan_dob']);
    expect(labels('upload', 'given')).toEqual(['upload', 'pan', 'pan_dob', 'cams']);
    expect(passwordCandidates(identity, 'depository')[1]?.value).toBe(`${PAN}03021990`);
    // Same value given twice is tried once.
    expect(labels('upload', PAN)).toEqual(['upload', 'pan_dob', 'cams']);
  });

  it('generates passwords CAMS accepts', () => {
    for (let i = 0; i < 500; i += 1) {
      const p = generateCamsPassword();
      expect(isValidCamsPassword(p)).toBe(true);
      // Only @ or #, never at the end; always a lowercase letter too.
      expect(p).toMatch(/^[A-Z][a-z]{3}[@#][0-9]{2}[a-z0-9]{3}$/);
      // Typed by hand (CAMS blocks paste): no look-alike characters.
      expect(p).not.toMatch(/[IliOo01]/);
    }
    expect(isValidCamsPassword('short1#')).toBe(false);
    expect(isValidCamsPassword('1Abcdefg#')).toBe(false);
    expect(isValidCamsPassword('Abcdefgh1')).toBe(false);
  });
});

describe('gmail CAS search', () => {
  it('limits CAMS / KFintech to CAS subjects and adds extra senders', () => {
    const q = buildCasQuery(CAS_SENDERS, { newerThanDays: 45 });
    expect(q).toContain('from:ecas@cdslstatement.com');
    expect(q).toContain('((from:donotreply@camsonline.com OR from:samfs@kfintech.com) subject:"Consolidated Account Statement")');
    expect(q.endsWith('has:attachment newer_than:45d')).toBe(true);
    const s = casSenders({ CAS_EXTRA_SENDERS: 'new@cas.example:depository, bad, x@y.z:other' } as NodeJS.ProcessEnv);
    expect(s['new@cas.example']).toBe('depository');
    expect(s['x@y.z']).toBeUndefined();
  });

  it('finds the PDF part in a nested message', () => {
    const payload = {
      mimeType: 'multipart/mixed',
      parts: [
        { mimeType: 'text/html', body: { data: 'aGk' } },
        { mimeType: 'application/octet-stream', filename: 'CAS_Nov2026.pdf', body: { attachmentId: 'att-1' } },
      ],
    };
    expect(findPdf(payload as never)).toEqual({ attachmentId: 'att-1', data: null, fileName: 'CAS_Nov2026.pdf' });
    expect(findPdf({ mimeType: 'text/plain', body: { data: 'x' } } as never)).toBeNull();
  });
});

describe('holding keys and symbols', () => {
  it('keys demat accounts by DP + client id and folios together', () => {
    expect(accountKey({ kind: 'demat', dpId: '12081600', clientId: '00112233', depository: 'CDSL' }, 0)).toBe('1208160000112233');
    expect(accountKey({ kind: 'mf_folios', dpId: null, clientId: null, depository: 'CDSL' }, 3)).toBe(MF_FOLIOS_KEY);
    expect(accountKey({ kind: 'demat', dpId: null, clientId: null, depository: 'NSDL' }, 2)).toBe('NSDL-2');
  });

  it('builds symbols the market-data job understands or skips', () => {
    expect(holdingSymbol({ kind: 'EQ', isin: 'INE002A01018', symbol: 'RELIANCE', exchange: 'NSE', amfi: null })).toBe('RELIANCE.NS');
    expect(holdingSymbol({ kind: 'EQ', isin: 'INE002A01018', symbol: 'RELIANCE', exchange: 'BSE', amfi: null })).toBe('RELIANCE.BO');
    expect(holdingSymbol({ kind: 'MF', isin: 'INF209K01YY7', symbol: null, exchange: null, amfi: '119551' })).toBe('MF:119551');
    expect(holdingSymbol({ kind: 'BOND', isin: 'INE001A07RS5', symbol: null, exchange: null, amfi: null })).toBe('BOND:INE001A07RS5');
  });
});

describe('cleanCasName', () => {
  it('drops the RTA scheme code from fund names only', () => {
    expect(cleanCasName('MF', 'ACG1G - HDFC Flexi Cap Fund - Direct Growth')).toBe('HDFC Flexi Cap Fund - Direct Growth');
    expect(cleanCasName('MF', 'LEAG - NIPPON INDIA LARGE CAP FUND')).toBe('NIPPON INDIA LARGE CAP FUND');
    expect(cleanCasName('MF', 'HDFC Flexi Cap Fund - Growth')).toBe('HDFC Flexi Cap Fund - Growth');
    expect(cleanCasName('EQ', 'ABC - XYZ')).toBe('ABC - XYZ');
    expect(cleanCasName('MF', null)).toBeNull();
  });
});

describe('amcId', () => {
  it('slugs AMFI fund house names', () => {
    expect(amcId('HDFC Mutual Fund')).toBe('hdfc-mutual-fund');
    expect(amcId('Baroda BNP Paribas Mutual Fund')).toBe('baroda-bnp-paribas-mutual-fund');
    expect(amcId('  quant Mutual Fund ')).toBe('quant-mutual-fund');
  });
});

describe('AMFI NAV file', () => {
  it('parses dates and NAV lines, skipping headings and N.A.', () => {
    expect(parseAmfiDate('19-Dec-2026')).toBe('2026-12-19');
    expect(parseAmfiDate('2026-12-19')).toBeNull();
    const text = [
      'Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div Reinvestment;Scheme Name;Net Asset Value;Date',
      '',
      'Open Ended Schemes(Equity Scheme - Large Cap Fund)',
      'Example Mutual Fund',
      '119551;INF209K01YY7;-;Example Growth;105.1234;19-Dec-2026',
      '119552;INF209K01YZ4;INF209K01ZA6;Example IDCW;12.5;19-Dec-2026',
      '119553;INF209K01ZB4;-;Example Closed;N.A.;19-Dec-2026',
    ].join('\r\n');
    const navs = parseNavFile(text);
    expect(navs.get('INF209K01YY7')).toEqual({
      amfiCode: '119551', isin: 'INF209K01YY7', nav: 105.1234, date: '2026-12-19',
      name: 'Example Growth', amc: 'Example Mutual Fund',
    });
    expect(navs.get('INF209K01ZA6')?.nav).toBe(12.5);
    expect(navs.has('INF209K01ZB4')).toBe(false);
    expect(navs.size).toBe(3);
  });

  it('finds the columns by name when AMFI adds or moves some', () => {
    const navs = parseNavFile([
      'Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div Reinvestment;Scheme Name;Plan;Option;Net Asset Value;Date',
      'Example Mutual Fund',
      '900001;INF000000021;-;Example Flexi Cap Fund;Direct Plan;Growth Option;31.5237;22-Dec-2026',
    ].join('\n'));
    expect(navs.get('INF000000021')).toEqual({
      amfiCode: '900001', isin: 'INF000000021', nav: 31.5237, date: '2026-12-22',
      name: 'Example Flexi Cap Fund - Direct Plan - Growth Option', amc: 'Example Mutual Fund',
    });
  });

  it('fails on a layout without the columns it needs, instead of pricing nothing', () => {
    expect(() => parseNavFile('Scheme Code;ISIN Growth;Scheme Name;Price;Date\n1;INF000000021;A;10;22-Dec-2026')).toThrow('no column for nav');
    expect(() => parseNavFile('900001;INF000000021;-;A;10;22-Dec-2026')).toThrow('no header line');
  });
});

describe('folio keys', () => {
  const keys = (...folios: string[]) => {
    const rows = folios.map((folio) => ({ folio, isin: 'INF000000021' }));
    return new Set(rows.map(folioKeys(rows))).size;
  };
  it('treats the written forms of one folio as one, and different folios as different', () => {
    expect(keys('12345678/0', '12345678 / 0', '12345678')).toBe(1);
    expect(keys('12345678 / 45', '12345678/45', '12345678')).toBe(1);
    expect(keys('12345678/1', '12345678/2')).toBe(2);
    expect(keys('12345678', '12345679')).toBe(2);
  });
});

type Call = { text: string; values: unknown[] | undefined };
function recordingDb(responder: (text: string) => unknown[] = () => []) {
  const calls: Call[] = [];
  return {
    calls,
    query: async (text: string, values?: unknown[]) => {
      calls.push({ text, values });
      return { rows: responder(text) };
    },
  };
}

const PDF = Buffer.from('%PDF-1.7 synthetic');

describe('processCasPdf status mapping', () => {
  const args = { importId: '00000000-0000-0000-0000-000000000001', identity, pdf: PDF, today: '2026-12-21' };
  const failing = (error: 'wrong_password' | 'not_cas' | 'parse_failed'): CasParser => async () => ({ ok: false, error });
  const lastStatus = (db: ReturnType<typeof recordingDb>) => db.calls.filter((c) => c.text.includes('SET status')).at(-1)?.values?.[1];

  it('treats a depository CAS that does not open as another investor', async () => {
    const db = recordingDb();
    expect(await processCasPdf(db, failing('wrong_password'), { ...args, source: 'depository' })).toBe('not_mine');
    expect(lastStatus(db)).toBe('not_mine');
  });

  it('asks for the password on CAMS / uploads', async () => {
    expect(await processCasPdf(recordingDb(), failing('wrong_password'), { ...args, source: 'rta' })).toBe('wrong_password');
    expect(await processCasPdf(recordingDb(), failing('wrong_password'), { ...args, source: 'upload' })).toBe('wrong_password');
  });

  it('maps other failures and rejects non-PDFs before calling the parser', async () => {
    expect(await processCasPdf(recordingDb(), failing('not_cas'), { ...args, source: 'upload' })).toBe('not_cas');
    expect(await processCasPdf(recordingDb(), failing('parse_failed'), { ...args, source: 'upload' })).toBe('failed');
    const parser = jest.fn(failing('not_cas'));
    expect(await processCasPdf(recordingDb(), parser, { ...args, pdf: Buffer.from('hello'), source: 'upload' })).toBe('not_cas');
    expect(parser).not.toHaveBeenCalled();
  });

  it('sends the passwords and PAN to the parser, never logging them', async () => {
    const empty: ParsedCas = {
      ok: true, passwordIndex: 0, issuer: 'CDSL', casType: null, periodFrom: '2026-11-01', periodTo: '2026-11-30',
      warnings: 0, accounts: [], folios: [], skippedOtherInvestor: 1,
    };
    const parser = jest.fn<ReturnType<CasParser>, Parameters<CasParser>>(async () => empty);
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    // Only another investor's accounts inside: nothing of this user's.
    expect(await processCasPdf(recordingDb(), parser, { ...args, source: 'depository' })).toBe('not_mine');
    expect(parser.mock.calls[0]?.[0]).toMatchObject({ pan: PAN, passwords: [PAN, `${PAN}03021990`] });
    expect(JSON.stringify(log.mock.calls)).not.toContain(PAN);
    log.mockRestore();
  });
});

function event(method: string, resource: string, body?: unknown, userId: string | null = 'user_cas'): APIGatewayProxyEvent {
  return {
    httpMethod: method,
    resource,
    body: body === undefined ? null : JSON.stringify(body),
    isBase64Encoded: false,
    pathParameters: resource.includes('{id}') ? { id: '7' } : null,
    requestContext: { requestId: 'req-1', authorizer: userId ? { userId } : undefined },
  } as unknown as APIGatewayProxyEvent;
}

describe('cas handler', () => {
  const env = { CAS_IMPORT_ENABLED: 'true' } as NodeJS.ProcessEnv;

  it('is 404 while the flag is off and 401 without a user', async () => {
    expect((await handleCas(event('GET', '/cas/status'), { env: {} as NodeJS.ProcessEnv })).statusCode).toBe(404);
    expect((await handleCas(event('GET', '/cas/status', undefined, null), { env })).statusCode).toBe(401);
  });

  it('validates PAN and date of birth without touching the database', async () => {
    const db = recordingDb();
    const bad = await handleCas(event('PUT', '/cas/identity', { pan: 'nope' }), { env, db });
    expect(bad.statusCode).toBe(400);
    expect(JSON.parse(bad.body).error.code).toBe('INVALID_PAN');
    const badDob = await handleCas(event('PUT', '/cas/identity', { pan: PAN, dob: '1990-13-01' }), { env, db });
    expect(JSON.parse(badDob.body).error.code).toBe('INVALID_DOB');
    expect(db.calls).toHaveLength(0);
  });

  it('stores the user’s own CAMS password only when CAMS would accept it, and never returns it', async () => {
    const db = recordingDb((text) =>
      text.includes('FROM india_identities')
        ? [{ pan_encrypted: 'x', pan_last4: '234F', dob_encrypted: null, cams_password_encrypted: null, holds: 'unknown', gmail_backfill_done: false }]
        : [],
    );
    const decrypt = jest.spyOn(await import('../../../src/agent/tokenCrypto'), 'decryptToken').mockResolvedValue(PAN);
    const bad = await handleCas(event('POST', '/cas/cams-password', { password: 'nodigits#' }), { env, db });
    expect(JSON.parse(bad.body).error.code).toBe('INVALID_PASSWORD');
    const ok = await handleCas(event('POST', '/cas/cams-password', { password: ' Mine2026# ' }), { env, db });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).not.toContain('Mine2026#');
    expect(db.calls.some((c) => c.text.includes('SET cams_password_encrypted') && c.values?.[0] === 'user_cas')).toBe(true);
    // Retry CAMS emails that did not open, for this user only.
    expect(db.calls.some((c) => c.text.includes("status = 'wrong_password'") && c.values?.[0] === 'user_cas')).toBe(true);
    decrypt.mockRestore();
  });

  it('rejects account coverage values other than cas / kite', async () => {
    const res = await handleCas(event('PUT', '/cas/accounts/{id}', { coveredBy: 'zerodha' }), { env, db: recordingDb() });
    expect(res.statusCode).toBe(400);
  });

  it('refuses uploads before the PAN is saved or when the file is not a PDF', async () => {
    const db = recordingDb((text) => {
      if (text.includes('FROM india_identities')) return [];
      if (text.includes('INSERT INTO cas_imports')) return [{ id: 'imp-1' }];
      return [];
    });
    // No identity yet: refused.
    const noId = await handleCas(event('POST', '/cas/upload', { fileName: 'a.pdf', dataBase64: PDF.toString('base64') }), { env, db, startAsync: jest.fn() });
    expect(JSON.parse(noId.body).error.code).toBe('IDENTITY_REQUIRED');

    const notPdf = await handleCas(event('POST', '/cas/upload', { fileName: 'a.pdf', dataBase64: Buffer.from('hello').toString('base64') }), { env, db });
    expect(JSON.parse(notPdf.body).error.code).toBe('NOT_A_PDF');
  });

  it('never returns internal errors on 5xx', async () => {
    const db = { query: async () => { throw new Error('relation "secret_table" does not exist'); } };
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await handleCas(event('GET', '/cas/status'), { env, db });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('secret_table');
    log.mockRestore();
  });
});
