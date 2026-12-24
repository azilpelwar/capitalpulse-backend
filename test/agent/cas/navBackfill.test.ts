/** NAV history backfill: the pure parts. Synthetic ISINs and NAVs only. */
import {
  amfiDateParam,
  backfillNavHistory,
  fetchNavHistoryDay,
  mondayOf,
  nextBackfillDate,
  parseNavHistoryFile,
} from '../../../src/agent/cas/navBackfill';

const FILE = [
  'Scheme Code;Scheme Name;ISIN Div Payout/ISIN Growth;ISIN Div Reinvestment;Net Asset Value;Repurchase Price;Sale Price;Date',
  '',
  'Open Ended Schemes ( Equity Scheme - Flexi Cap Fund )',
  '',
  'Example Mutual Fund',
  '900001;Example Flexi Cap Fund - Direct Growth;INF000000021;;110.2500;;;18-Dec-2026',
  '900002;Example Flexi Cap Fund - IDCW;INF000000039;INF000000047;21.5;;;18-Dec-2026',
  '900003;Example Pool - Unclaimed;;;10.0000;;;18-Dec-2026',
  '900004;Example Debt Fund;INF000000054;;N.A.;;;18-Dec-2026',
  '900005;Example Stale Fund;INF000000062;;12;;;17-Dec-2026',
].join('\r\n');

describe('parseNavHistoryFile', () => {
  it('reads ISIN -> NAV for the date, from the history layout (name before the ISINs)', () => {
    const navs = parseNavHistoryFile(FILE, '2026-12-18');
    expect([...navs.entries()]).toEqual([
      ['INF000000021', 110.25],
      ['INF000000039', 21.5],
      ['INF000000047', 21.5],
    ]);
  });

  it('finds the columns by name when AMFI adds or moves some', () => {
    const file = [
      'Scheme Code;Scheme Name;Plan;Option;ISIN Div Payout/ISIN Growth;ISIN Div Reinvestment;Net Asset Value;Date',
      '900001;Example Flexi Cap Fund;Direct Plan;GROWTH;INF000000021;;23.42;18-Dec-2026',
    ].join('\n');
    expect([...parseNavHistoryFile(file, '2026-12-18')]).toEqual([['INF000000021', 23.42]]);
  });

  it('gives nothing for a page that is not NAV rows', () => {
    expect(parseNavHistoryFile('<html><body>No data found</body></html>', '2026-12-18').size).toBe(0);
  });
});

describe('fetchNavHistoryDay', () => {
  const respond = (body: string, ok = true, status = 200) =>
    (async () => ({ ok, status, text: async () => body })) as unknown as typeof fetch;

  it('asks AMFI for one date in its own date form', async () => {
    const urls: string[] = [];
    const fetchFn = (async (url: string) => {
      urls.push(url);
      return { ok: true, status: 200, text: async () => FILE };
    }) as unknown as typeof fetch;
    const navs = await fetchNavHistoryDay('2026-12-18', fetchFn);
    expect(urls).toEqual(['https://portal.amfiindia.com/DownloadNAVHistoryReport_Po.aspx?frmdt=18-Dec-2026']);
    expect(navs.get('INF000000021')).toBe(110.25);
    expect(amfiDateParam('2026-01-05')).toBe('05-Jan-2026');
  });

  it('treats the HTML "no data" page as a day without NAVs, and anything else as a failure', async () => {
    expect((await fetchNavHistoryDay('2026-12-19', respond('<HTML><body>nothing</body></HTML>'))).size).toBe(0);
    await expect(fetchNavHistoryDay('2026-12-18', respond('', false, 503))).rejects.toThrow('http 503');
    await expect(fetchNavHistoryDay('2026-12-18', respond('upstream timeout'))).rejects.toThrow('unexpected response');
  });
});

describe('nextBackfillDate', () => {
  // 2026-12-22 is a Tuesday.
  const today = '2026-12-22';
  const oldest = '2025-12-15';
  const noWeeks = () => false;

  it('walks every weekday of the recent zone, newest first, skipping weekends', () => {
    expect(nextBackfillDate(today, today, oldest, noWeeks)).toBe('2026-12-21');
    expect(nextBackfillDate('2026-12-21', today, oldest, noWeeks)).toBe('2026-12-18');
    expect(nextBackfillDate('2026-12-18', today, oldest, noWeeks)).toBe('2026-12-17');
  });

  it('takes one day a week before that: Friday, or the day before while the week has no NAVs', () => {
    // 2026-08-07 is a Friday, well outside the daily zone.
    expect(nextBackfillDate('2026-08-10', today, oldest, noWeeks)).toBe('2026-08-07');
    const got = new Set<string>();
    // The Friday was a holiday: the Thursday is tried next.
    expect(nextBackfillDate('2026-08-07', today, oldest, (m) => got.has(m))).toBe('2026-08-06');
    // Once the week has a point, the walk jumps to the Friday before.
    got.add(mondayOf('2026-08-06'));
    expect(mondayOf('2026-08-06')).toBe('2026-08-03');
    expect(nextBackfillDate('2026-08-06', today, oldest, (m) => got.has(m))).toBe('2026-07-31');
  });

  it('ends once the walk passes the oldest date', () => {
    expect(nextBackfillDate('2025-12-15', today, oldest, noWeeks)).toBeNull();
    expect(nextBackfillDate('2025-12-16', today, oldest, noWeeks)).toBe('2025-12-15');
  });
});

describe('backfillNavHistory before migration 029', () => {
  it('skips itself when its table is not there, and passes any other database error on', async () => {
    const missing = { query: async () => { throw Object.assign(new Error('relation "mf_nav_backfill" does not exist'), { code: '42P01' }); } };
    expect(await backfillNavHistory(missing)).toEqual({ funds: 0, dates: 0, added: 0, complete: false, skipped: 'not_migrated' });
    const broken = { query: async () => { throw Object.assign(new Error('connection lost'), { code: '08006' }); } };
    await expect(backfillNavHistory(broken)).rejects.toThrow('connection lost');
  });
});
