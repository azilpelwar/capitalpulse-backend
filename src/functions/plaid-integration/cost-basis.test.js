/**
 * Plaid holding money fields: average from cost_basis, never from current price.
 */
const { plaidHoldingMoney } = require('./cost-basis');

test('derives per-share average from total cost_basis', () => {
    const m = plaidHoldingMoney({ quantity: 4, institution_price: 150, cost_basis: 480 });

    expect(m.averagePrice).toBe(120);
    expect(m.totalInvested).toBe(480);
    expect(m.currentValue).toBe(600);
    expect(m.pnl).toBe(120);
    expect(m.costKnown).toBe(true);
});

test('null cost_basis leaves cost and P&L unknown instead of 0', () => {
    const m = plaidHoldingMoney({ quantity: 4, institution_price: 150, cost_basis: null });

    expect(m.averagePrice).toBe(0); // NOT NULL column placeholder; agent reads 0 as "cost unavailable"
    expect(m.totalInvested).toBeNull();
    expect(m.pnl).toBeNull();
    expect(m.currentValue).toBe(600);
    expect(m.costKnown).toBe(false);
});

test('zero quantity does not divide by zero', () => {
    const m = plaidHoldingMoney({ quantity: 0, institution_price: 10, cost_basis: 50 });

    expect(m.costKnown).toBe(false);
    expect(m.totalInvested).toBeNull();
});

test('a real zero cost_basis is kept (e.g. gifted shares)', () => {
    const m = plaidHoldingMoney({ quantity: 10, institution_price: 5, cost_basis: 0 });

    expect(m.averagePrice).toBe(0);
    expect(m.totalInvested).toBe(0);
    expect(m.pnl).toBe(50);
});

describe('currency (Wealthsimple: US stocks in a CAD account, 2026-12-20)', () => {
    const usd = { iso_currency_code: 'USD', market_identifier_code: 'XNAS' };

    test('stores the price currency, not the account currency on the holding', () => {
        const m = plaidHoldingMoney({ quantity: 2, institution_price: 300, iso_currency_code: 'CAD' }, usd, 'CAD');
        expect(m.currency).toBe('USD');
        expect(m.currentValue).toBe(600);
    });

    test('a US venue means USD even when the security is labelled CAD too', () => {
        const m = plaidHoldingMoney({ quantity: 1, institution_price: 300, iso_currency_code: 'CAD' },
            { iso_currency_code: 'CAD', market_identifier_code: 'XNYS' }, 'CAD');
        expect(m.currency).toBe('USD');
    });

    test('cost in the holding currency is converted with the rate implied by institution_value', () => {
        // 2 x 300 USD = 600 USD; institution says 840 CAD; cost 700 CAD -> 500 USD
        const m = plaidHoldingMoney(
            { quantity: 2, institution_price: 300, institution_value: 840, cost_basis: 700, iso_currency_code: 'CAD' },
            usd, 'CAD');
        expect(m.totalInvested).toBeCloseTo(500);
        expect(m.averagePrice).toBeCloseTo(250);
        expect(m.pnl).toBeCloseTo(100);
    });

    test('cost stays as-is when institution_value is in the price currency', () => {
        const m = plaidHoldingMoney(
            { quantity: 2, institution_price: 300, institution_value: 600, cost_basis: 500, iso_currency_code: 'CAD' },
            usd, 'CAD');
        expect(m.totalInvested).toBeCloseTo(500);
    });

    test('cost is left unknown when currencies differ and there is no institution_value', () => {
        const m = plaidHoldingMoney({ quantity: 2, institution_price: 300, cost_basis: 500, iso_currency_code: 'CAD' }, usd, 'CAD');
        expect(m.costKnown).toBe(false);
        expect(m.totalInvested).toBeNull();
    });

    test('a CAD listing stays CAD', () => {
        const m = plaidHoldingMoney({ quantity: 10, institution_price: 50, iso_currency_code: 'CAD' },
            { iso_currency_code: 'CAD', market_identifier_code: 'XTSE' }, 'CAD');
        expect(m.currency).toBe('CAD');
    });
});

test("uses the institution's value when units x price disagrees with it", () => {
    // A bond quoted per 100 of face value: 1000 x 98.5 is not what it is worth.
    const m = plaidHoldingMoney({ quantity: 1000, institution_price: 98.5, institution_value: 985, cost_basis: 1000 });

    expect(m.currentValue).toBe(985);
    expect(m.pnl).toBe(-15);
});

test('keeps units x price when the institution value only differs by rounding', () => {
    const m = plaidHoldingMoney({ quantity: 3, institution_price: 33.333, institution_value: 100, cost_basis: 90 });

    expect(m.currentValue).toBeCloseTo(99.999, 3);
});
