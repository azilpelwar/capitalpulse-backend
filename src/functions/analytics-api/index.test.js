/**
 * Analytics history query validation and point shaping.
 */

jest.mock('../../database/models/analytics', () => ({
    getNetWorthHistory: jest.fn(),
    getOverallSummary: jest.fn(),
    getCurrencies: jest.fn(),
    getBrokers: jest.fn(),
    getDataFreshness: jest.fn(),
    getPerformanceSummary: jest.fn(),
    getTopWinners: jest.fn(),
    getTopLosers: jest.fn(),
    getPnlByCurrency: jest.fn(),
    getCurrencyAllocation: jest.fn(),
    getBrokerAllocation: jest.fn(),
    getAccountTypeAllocation: jest.fn(),
    getTopHoldings: jest.fn(),
    getCashAccounts: jest.fn()
}));

jest.mock('../../database/models/accuracy', () => ({
    getAccuracyChecks: jest.fn(async () => ({ status: 'ok', issues: [], notChecked: [] }))
}));

const analyticsModel = require('../../database/models/analytics');
const accuracyModel = require('../../database/models/accuracy');
const { handler } = require('./index');

function authed(query) {
    return {
        httpMethod: 'GET',
        queryStringParameters: query,
        requestContext: { authorizer: { userId: 'user_123' } }
    };
}

describe('analytics history', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    test('rejects an unknown range', async () => {
        const response = await handler(authed({ action: 'history', range: 'bad' }));
        const body = JSON.parse(response.body);

        expect(response.statusCode).toBe(400);
        expect(body.error).toBe('Invalid parameters');
        expect(analyticsModel.getNetWorthHistory).not.toHaveBeenCalled();
    });

    test('rejects a currency outside USD, CAD, INR, EUR, GBP', async () => {
        const response = await handler(authed({
            action: 'history',
            range: '1Y',
            currency: 'JPY'
        }));

        expect(response.statusCode).toBe(400);
        expect(analyticsModel.getNetWorthHistory).not.toHaveBeenCalled();
    });

    test('defaults to 1Y and USD and returns an empty series', async () => {
        analyticsModel.getNetWorthHistory.mockResolvedValue([]);

        const response = await handler(authed({ action: 'history' }));
        const body = JSON.parse(response.body);
        const today = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'America/Toronto',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
        }).format(new Date());

        expect(response.statusCode).toBe(200);
        expect(body.currency).toBe('USD');
        expect(body.range).toBe('1Y');
        expect(body.points).toEqual([]);
        expect(body.firstActualDate).toBeNull();
        expect(analyticsModel.getNetWorthHistory).toHaveBeenCalledWith(
            'user_123',
            expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
            'USD'
        );
        const startDate = analyticsModel.getNetWorthHistory.mock.calls[0][1];
        expect(startDate < today).toBe(true);
        expect(startDate.slice(0, 4)).toBe(String(Number(today.slice(0, 4)) - 1));
    });

    test('drops points with missing FX and reports the first actual snapshot', async () => {
        analyticsModel.getNetWorthHistory.mockResolvedValue([
            { date: '2025-10-20', value: '100.50', estimated: true, missing_fx: '0' },
            { date: '2025-10-21', value: '10.00', estimated: true, missing_fx: '2' },
            { date: new Date('2026-10-17T00:00:00.000Z'), value: '200.25', estimated: false, missing_fx: 0 }
        ]);

        const response = await handler(authed({
            action: 'history',
            range: '3M',
            currency: 'cad'
        }));
        const body = JSON.parse(response.body);

        expect(response.statusCode).toBe(200);
        expect(body.currency).toBe('CAD');
        expect(body.range).toBe('3M');
        expect(body.points).toEqual([
            { date: '2025-10-20', value: 100.5, estimated: true, source: 'estimated' },
            { date: '2026-10-17', value: 200.25, estimated: false, source: 'actual' }
        ]);
        expect(body.firstActualDate).toBe('2026-10-17');
        expect(typeof body.points[0].value).toBe('number');
        expect(analyticsModel.getNetWorthHistory).toHaveBeenCalledWith(
            'user_123',
            expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
            'CAD'
        );
    });

    test('labels rebuilt days and reports the first one', async () => {
        analyticsModel.getNetWorthHistory.mockResolvedValue([
            { date: '2026-01-02', value: '50.00', estimated: true, rebuilt: false, missing_fx: 0 },
            { date: '2026-03-02', value: '75.00', estimated: false, rebuilt: true, missing_fx: 0 },
            { date: '2026-12-21', value: '90.00', estimated: false, rebuilt: false, missing_fx: 0 }
        ]);

        const response = await handler(authed({ action: 'history', range: '1Y', currency: 'CAD' }));
        const body = JSON.parse(response.body);

        expect(body.points.map((p) => p.source)).toEqual(['estimated', 'rebuilt', 'actual']);
        expect(body.points.map((p) => p.estimated)).toEqual([true, false, false]);
        expect(body.firstRebuiltDate).toBe('2026-03-02');
        expect(body.firstActualDate).toBe('2026-12-21');
    });
});

describe('analytics history ends on the current investments total', () => {
    const today = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Toronto',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(new Date());

    beforeEach(() => {
        jest.clearAllMocks();
    });

    test('appends today with the summary total, in the requested currency', async () => {
        analyticsModel.getNetWorthHistory.mockResolvedValue([
            { date: '2026-01-02', value: '50.00', estimated: true, rebuilt: false, missing_fx: 0 }
        ]);
        analyticsModel.getOverallSummary.mockResolvedValue({ total_value: '1234.567', holdings_count: '3' });

        const response = await handler(authed({ action: 'history', range: '1Y', currency: 'INR' }));
        const body = JSON.parse(response.body);

        expect(analyticsModel.getOverallSummary).toHaveBeenCalledWith('user_123', 'INR', today);
        expect(body.current).toEqual({ date: today, value: 1234.57 });
        expect(body.points[body.points.length - 1]).toEqual({
            date: today,
            value: 1234.57,
            estimated: false,
            source: 'actual'
        });
        expect(body.points).toHaveLength(2);
    });

    test('replaces a point already dated today', async () => {
        analyticsModel.getNetWorthHistory.mockResolvedValue([
            { date: '2026-01-02', value: '50.00', estimated: true, rebuilt: false, missing_fx: 0 },
            { date: today, value: '90.00', estimated: true, rebuilt: false, missing_fx: 0 }
        ]);
        analyticsModel.getOverallSummary.mockResolvedValue({ total_value: '95', holdings_count: 1 });

        const body = JSON.parse((await handler(authed({ action: 'history' }))).body);

        expect(body.points.map((p) => [p.date, p.value])).toEqual([['2026-01-02', 50], [today, 95]]);
    });

    test('adds nothing when there are no holdings', async () => {
        analyticsModel.getNetWorthHistory.mockResolvedValue([]);
        analyticsModel.getOverallSummary.mockResolvedValue({ total_value: null, holdings_count: '0' });

        const body = JSON.parse((await handler(authed({ action: 'history' }))).body);

        expect(body.points).toEqual([]);
        expect(body.current).toBeNull();
    });
});

describe('analytics summary and performance display currency', () => {
    const freshness = {
        pricesAsOf: '2026-11-27',
        pricesAsOfByMarket: {},
        stalePriceCount: 0,
        fxAsOf: '2026-11-27',
        lastSnapshotDate: '2026-11-27',
        lastSync: null
    };

    beforeEach(() => {
        jest.clearAllMocks();
        analyticsModel.getCurrencies.mockResolvedValue(['INR', 'USD']);
        analyticsModel.getBrokers.mockResolvedValue(['kite']);
        analyticsModel.getDataFreshness.mockResolvedValue(freshness);
        analyticsModel.getTopWinners.mockResolvedValue([]);
        analyticsModel.getTopLosers.mockResolvedValue([]);
        analyticsModel.getPnlByCurrency.mockResolvedValue([]);
    });

    test('summary defaults to CAD and labels the converted totals', async () => {
        analyticsModel.getOverallSummary.mockResolvedValue({
            total_value: '280.00',
            total_invested: '182.00',
            total_pnl: '98.00',
            holdings_count: '3',
            missing_fx_count: '1'
        });

        const response = await handler(authed({ action: 'summary' }));
        const body = JSON.parse(response.body);

        expect(response.statusCode).toBe(200);
        expect(analyticsModel.getOverallSummary).toHaveBeenCalledWith('user_123', 'CAD');
        expect(body.currency).toBe('CAD');
        expect(body.totalValue).toBe(280);
        expect(body.missingFxCount).toBe(1);
        expect(body.message).toBeUndefined();
    });

    test('summary carries the accuracy checks, in the same currency', async () => {
        analyticsModel.getOverallSummary.mockResolvedValue({ total_value: '280.00', holdings_count: '3' });
        const checks = {
            status: 'attention',
            issues: [{ code: 'counted_twice', severity: 'high', title: 'Same position from two sources', detail: 'x', count: 1, amount: 250, currency: 'INR', items: [] }],
            notChecked: []
        };
        accuracyModel.getAccuracyChecks.mockResolvedValueOnce(checks);

        const response = await handler(authed({ action: 'summary', currency: 'INR' }));

        expect(accuracyModel.getAccuracyChecks).toHaveBeenCalledWith('user_123', 'INR');
        expect(JSON.parse(response.body).accuracy).toEqual(checks);
    });

    test('summary passes an explicit currency through', async () => {
        analyticsModel.getOverallSummary.mockResolvedValue({ holdings_count: '0' });

        const response = await handler(authed({ action: 'summary', currency: 'inr' }));
        const body = JSON.parse(response.body);

        expect(analyticsModel.getOverallSummary).toHaveBeenCalledWith('user_123', 'INR');
        expect(body.currency).toBe('INR');
        expect(body.message).toBe('No holdings found');
    });

    test('performance rejects an unsupported currency with 400', async () => {
        const response = await handler(authed({ action: 'performance', currency: 'EUR' }));

        expect(response.statusCode).toBe(400);
        expect(analyticsModel.getPerformanceSummary).not.toHaveBeenCalled();
    });

    test('performance summary is converted into the requested currency', async () => {
        analyticsModel.getPerformanceSummary.mockResolvedValue({
            total_value: '100',
            total_invested: '80',
            total_pnl: '20',
            holdings_count: '1',
            missing_fx_count: '0'
        });

        const response = await handler(authed({ action: 'performance', currency: 'USD' }));
        const body = JSON.parse(response.body);

        expect(analyticsModel.getPerformanceSummary).toHaveBeenCalledWith('user_123', 'USD');
        expect(body.currency).toBe('USD');
        expect(body.summary.currency).toBe('USD');
        expect(body.summary.totalPnl).toBe(20);
        expect(body.summary.missingFxCount).toBe(0);
    });
});

describe('analytics allocation cash', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        analyticsModel.getCurrencyAllocation.mockResolvedValue([{ currency: 'CAD', value: '100', holdings_count: '1', percentage: '100' }]);
        analyticsModel.getBrokerAllocation.mockResolvedValue([]);
        analyticsModel.getAccountTypeAllocation.mockResolvedValue([]);
        analyticsModel.getTopHoldings.mockResolvedValue([]);
    });

    test('returns chequing/savings in their own currency, summed per currency only', async () => {
        analyticsModel.getCashAccounts.mockResolvedValue([
            { id: 'ba_1', institution: 'Wealthsimple', account_name: 'Chequing', account_type: 'checking', mask: '2222', currency: 'CAD', balance: '1503.12', last_synced: '2026-12-20T20:00:00Z' },
            { id: 'ba_2', institution: 'Wealthsimple', account_name: 'Savings', account_type: 'savings', mask: null, currency: 'CAD', balance: '8016', last_synced: null },
            { id: 'ba_3', institution: 'Wealthsimple', account_name: 'USD Chequing', account_type: 'checking', mask: '3333', currency: 'usd', balance: '200.5', last_synced: null },
        ]);
        const response = await handler(authed({ action: 'allocation' }));
        const body = JSON.parse(response.body);

        expect(response.statusCode).toBe(200);
        expect(analyticsModel.getCashAccounts).toHaveBeenCalledWith('user_123');
        expect(body.cash.byCurrency).toEqual([
            { currency: 'CAD', value: 9519.12, accountsCount: 2 },
            { currency: 'USD', value: 200.5, accountsCount: 1 },
        ]);
        expect(body.cash.accounts[0]).toEqual({
            id: 'ba_1', institution: 'Wealthsimple', accountName: 'Chequing', accountType: 'checking',
            mask: '2222', currency: 'CAD', balance: 1503.12, asOf: '2026-12-20T20:00:00.000Z',
        });
        // Holdings slices are unchanged by cash.
        expect(body.byCurrency).toEqual([{ currency: 'CAD', value: 100, holdingsCount: 1, percentage: 100 }]);
    });

    test('returns an empty cash section when nothing is linked', async () => {
        analyticsModel.getCashAccounts.mockResolvedValue([]);
        const body = JSON.parse((await handler(authed({ action: 'allocation' }))).body);
        expect(body.cash).toEqual({ accounts: [], byCurrency: [] });
    });
});
