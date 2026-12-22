/**
 * NAV history backfill against a disposable Postgres (CI=true or
 * RUN_DB_SMOKE=1). Synthetic users, ISINs and NAVs only; AMFI is never called.
 */
import { backfillNavHistory, BACKFILL_DAYS } from '../../../src/agent/cas/navBackfill';
import { runCasEvent } from '../../../src/agent/handlers/cas';
import { asDb, closeSpendingDb, openSpendingDb, shouldRunSpendingDb, SPEND_USER } from '../spending/spendingDb';

const USER = SPEND_USER.A;
const FUND_A = 'INF000000716';
const FUND_B = 'INF000000724';
const FUND_NEW = 'INF000000732';
const ALL = [FUND_A, FUND_B, FUND_NEW];
// A Tuesday.
const NOW = Date.parse('2026-12-22T19:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

type Client = Awaited<ReturnType<typeof openSpendingDb>>;

async function clean(c: Client) {
  await c.query(`DELETE FROM mf_folios WHERE user_id = $1 AND isin = ANY($2::text[])`, [USER, ALL]);
  await c.query(`DELETE FROM mf_nav_history WHERE isin = ANY($1::text[])`, [ALL]);
  await c.query(`DELETE FROM mf_nav_backfill WHERE isin = ANY($1::text[])`, [ALL]);
}

async function hold(c: Client, isin: string) {
  await c.query(
    `INSERT INTO mf_folios (user_id, folio, isin, scheme, units, as_of) VALUES ($1, $2, $3, 'Example Fund', 10, '2026-12-01')`,
    [USER, `F/${isin.slice(-3)}`, isin],
  );
}

/** A stand-in for AMFI: every weekday has NAVs, except the listed holidays; FUND_NEW exists only since `newSince`. */
function fakeAmfi(holidays: string[] = [], newSince = '2026-10-01') {
  const asked: string[] = [];
  const fetchDay = async (date: string) => {
    asked.push(date);
    const navs = new Map<string, number>();
    if (holidays.includes(date)) return navs;
    const n = Math.round((NOW - Date.parse(`${date}T00:00:00Z`)) / DAY);
    navs.set(FUND_A, 100 + n / 100);
    navs.set(FUND_B, 50 + n / 100);
    navs.set('INF000000999', 1);
    if (date >= newSince) navs.set(FUND_NEW, 10 + n / 100);
    return navs;
  };
  return { asked, fetchDay };
}

const history = async (c: Client, isin: string) =>
  (await c.query<{ d: string; nav: number }>(`SELECT nav_date::text AS d, nav::float AS nav FROM mf_nav_history WHERE isin = $1 ORDER BY nav_date`, [isin])).rows;

(shouldRunSpendingDb ? describe : describe.skip)('NAV history backfill (Postgres)', () => {
  beforeEach(async () => clean(await openSpendingDb()));
  afterAll(async () => {
    await clean(await openSpendingDb());
    await closeSpendingDb();
  });

  it('fills a year for the funds held, only adds rows, and does nothing on the next run', async () => {
    const c = await openSpendingDb();
    await hold(c, FUND_A);
    // The daily job already stored yesterday's NAV: the backfill must not change it.
    await c.query(`INSERT INTO mf_nav_history (isin, nav_date, nav) VALUES ($1, '2026-12-21', 777)`, [FUND_A]);
    // 2026-08-07 is a Friday outside the daily zone: a holiday.
    const amfi = fakeAmfi(['2026-08-07']);
    const first = await backfillNavHistory(asDb(c), { fetchDay: amfi.fetchDay, now: () => NOW, pauseMs: 0 });
    expect(first).toMatchObject({ funds: 1, complete: true });
    expect(first.dates).toBe(amfi.asked.length);
    // Roughly 64 weekdays of the daily zone plus one day for each of about 40 weeks.
    expect(first.dates).toBeGreaterThan(95);
    expect(first.dates).toBeLessThan(115);

    const rows = await history(c, FUND_A);
    expect(rows.find((r) => r.d === '2026-12-21')).toEqual({ d: '2026-12-21', nav: 777 });
    expect(first.added).toBe(rows.length - 1);
    // The oldest point is about a year back, and nothing is from a weekend.
    expect(Date.parse(rows[0]!.d)).toBeLessThan(NOW - 360 * DAY);
    expect(Date.parse(rows[0]!.d)).toBeGreaterThanOrEqual(Date.parse(iso(NOW - BACKFILL_DAYS * DAY)));
    for (const r of rows) expect([0, 6]).not.toContain(new Date(`${r.d}T00:00:00Z`).getUTCDay());
    // The holiday Friday has no row; the Thursday before it stands in for that week.
    expect(rows.some((r) => r.d === '2026-08-07')).toBe(false);
    expect(rows.some((r) => r.d === '2026-08-06')).toBe(true);
    // Every week of the year has a point.
    const weeks = new Set(rows.map((r) => Math.floor((Date.parse(r.d) + 3 * DAY) / (7 * DAY))));
    expect(weeks.size).toBeGreaterThanOrEqual(52);
    // A fund nobody holds is not stored.
    expect(await history(c, 'INF000000999')).toEqual([]);

    const again = fakeAmfi();
    expect(await backfillNavHistory(asDb(c), { fetchDay: again.fetchDay, now: () => NOW, pauseMs: 0 })).toEqual({ funds: 0, dates: 0, added: 0, complete: true });
    expect(again.asked).toEqual([]);
  });

  it('stops at its budget and the next run continues where it stopped', async () => {
    const c = await openSpendingDb();
    await hold(c, FUND_A);
    const one = fakeAmfi();
    const first = await backfillNavHistory(asDb(c), { fetchDay: one.fetchDay, now: () => NOW, pauseMs: 0, maxDates: 10 });
    expect(first).toMatchObject({ funds: 1, dates: 10, added: 10, complete: false });
    const two = fakeAmfi();
    const second = await backfillNavHistory(asDb(c), { fetchDay: two.fetchDay, now: () => NOW, pauseMs: 0 });
    expect(second.complete).toBe(true);
    // No date is asked for twice.
    expect(one.asked.filter((d) => two.asked.includes(d))).toEqual([]);
    expect(two.asked[0]! < one.asked[one.asked.length - 1]!).toBe(true);
  });

  it('a failed download moves nothing forward, so no date is skipped', async () => {
    const c = await openSpendingDb();
    await hold(c, FUND_A);
    let calls = 0;
    const flaky = async (date: string) => {
      calls += 1;
      if (calls === 4) throw new Error('timeout');
      return new Map([[FUND_A, 1 + calls]]);
    };
    const first = await backfillNavHistory(asDb(c), { fetchDay: flaky, now: () => NOW, pauseMs: 0 });
    expect(first).toMatchObject({ dates: 3, added: 3, complete: false });
    const retry = fakeAmfi();
    await backfillNavHistory(asDb(c), { fetchDay: retry.fetchDay, now: () => NOW, pauseMs: 0, maxDates: 1 });
    // 2026-12-21, 18, 17 were done; the failed 2026-12-16 is asked again.
    expect(retry.asked).toEqual(['2026-12-16']);
  });

  it('a fund bought later is filled on the next run, and a young fund is not asked for again', async () => {
    const c = await openSpendingDb();
    await hold(c, FUND_A);
    await backfillNavHistory(asDb(c), { fetchDay: fakeAmfi().fetchDay, now: () => NOW, pauseMs: 0 });
    const before = await history(c, FUND_A);

    await hold(c, FUND_NEW);
    const amfi = fakeAmfi([], '2026-10-01');
    const run = await backfillNavHistory(asDb(c), { fetchDay: amfi.fetchDay, now: () => NOW, pauseMs: 0 });
    expect(run).toMatchObject({ funds: 1, complete: true });
    const fresh = await history(c, FUND_NEW);
    expect(fresh[0]!.d).toBe('2026-10-01');
    expect(run.added).toBe(fresh.length);
    // The fund that was already covered is untouched.
    expect(await history(c, FUND_A)).toEqual(before);
    // The young fund has no older NAVs; it is marked covered, so the next run asks nothing.
    const idle = fakeAmfi();
    expect((await backfillNavHistory(asDb(c), { fetchDay: idle.fetchDay, now: () => NOW, pauseMs: 0 })).funds).toBe(0);
    expect(idle.asked).toEqual([]);
  });

  it('the nightly price job runs the backfill after pricing, and survives its failure', async () => {
    const c = await openSpendingDb();
    const env = { CAS_IMPORT_ENABLED: 'true' } as NodeJS.ProcessEnv;
    const ok = await runCasEvent({ casJob: 'navBackfill' }, { db: asDb(c), env, navBackfill: async () => ({ funds: 2, dates: 5, added: 9, complete: true }) });
    expect(ok).toEqual({ funds: 2, dates: 5, added: 9, complete: true });
    const failed = await runCasEvent({ casJob: 'navBackfill' }, { db: asDb(c), env, navBackfill: async () => { throw new Error('boom'); } });
    expect(failed).toEqual({ failed: true });
    expect(await runCasEvent({ casJob: 'navBackfill' }, { db: asDb(c), env: {} as NodeJS.ProcessEnv })).toEqual({ skipped: 'disabled' });
  });
});
