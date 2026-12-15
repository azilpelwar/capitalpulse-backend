import {
  CATEGORY_RULES,
  isSpendingCategory,
  mapPlaidCategory,
  normalizeMerchantKey,
  resolveCategory,
  ruleCategory,
} from '../../../src/agent/spending/categories';

describe('normalizeMerchantKey', () => {
  it('upper-cases, drops store numbers and processor prefixes', () => {
    expect(normalizeMerchantKey('SQ *Example Grocer #123 Toronto')).toBe('EXAMPLE GROCER TORONTO');
    expect(normalizeMerchantKey('  example   grocer  ')).toBe('EXAMPLE GROCER');
    expect(normalizeMerchantKey('TST* Example Cafe 0042')).toBe('EXAMPLE CAFE');
  });

  it('keeps single letters only when nothing else is left', () => {
    expect(normalizeMerchantKey('A&W')).toBe('A W');
    expect(normalizeMerchantKey('EXAMPLE STORE 12A')).toBe('EXAMPLE STORE');
  });

  it('handles empty and non-string input', () => {
    expect(normalizeMerchantKey('')).toBe('');
    expect(normalizeMerchantKey('1234 #!')).toBe('');
    expect(normalizeMerchantKey(null)).toBe('');
    expect(normalizeMerchantKey(undefined)).toBe('');
  });

  it('caps length', () => {
    expect(normalizeMerchantKey('AB '.repeat(500)).length).toBeLessThanOrEqual(100);
  });
});

describe('ruleCategory', () => {
  it.each([
    ['EXAMPLE GROCER', 'groceries'],
    ['EXAMPLE SUPERMARKET 22', 'groceries'],
    ['EXAMPLE RESTAURANT', 'dining'],
    ['UBER EATS', 'dining'],
    ['UBER CANADA/UBERTRIP', 'transport'],
    ['PRESTO FARE', 'transport'],
    ['PETRO-CANADA 123', 'transport'],
    ['ESSO 4455', 'transport'],
    ['NETFLIX.COM', 'subscriptions'],
    ['SPOTIFY P1234', 'subscriptions'],
    ['EXAMPLE PHARMACY', 'health'],
    ['EXAMPLE PHARMAPLUS', 'health'],
    ['EXAMPLE HOTEL', 'travel'],
    ['ANNUAL FEE', 'fees'],
    ['EXAMPLE HARDWARE', 'home'],
  ])('%s -> %s', (merchant, expected) => {
    expect(ruleCategory(merchant)).toBe(expected);
  });

  it('returns null when nothing matches', () => {
    expect(ruleCategory('ZZQX WIDGETS')).toBeNull();
    expect(ruleCategory('')).toBeNull();
  });

  it('does not match a word inside another word', () => {
    // BAR is a dining word; BARGAIN must not count.
    expect(ruleCategory('BARGAIN ZONE')).toBeNull();
  });

  it('every rule word is already in normalized form', () => {
    for (const rule of CATEGORY_RULES) {
      for (const word of rule.words) {
        const plain = word.endsWith('*') ? word.slice(0, -1) : word;
        expect(normalizeMerchantKey(plain)).toBe(plain);
        expect(isSpendingCategory(rule.category)).toBe(true);
      }
    }
  });
});

describe('mapPlaidCategory', () => {
  it('maps detailed before primary', () => {
    expect(mapPlaidCategory({ primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_GROCERIES' })).toBe('groceries');
    expect(mapPlaidCategory({ primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_RESTAURANT' })).toBe('dining');
    expect(mapPlaidCategory({ primary: 'BANK_FEES', detailed: 'BANK_FEES_INTEREST_CHARGE' })).toBe('fees');
    expect(mapPlaidCategory({ primary: 'TRANSPORTATION', detailed: 'TRANSPORTATION_GAS' })).toBe('transport');
  });

  it('returns null for missing, unknown or too-broad categories', () => {
    expect(mapPlaidCategory(null)).toBeNull();
    expect(mapPlaidCategory({})).toBeNull();
    expect(mapPlaidCategory({ primary: 'SOMETHING_NEW' })).toBeNull();
    expect(mapPlaidCategory({ primary: 'GENERAL_SERVICES', detailed: 'GENERAL_SERVICES_OTHER' })).toBeNull();
  });
});

describe('resolveCategory precedence', () => {
  const plaid = { primary: 'GENERAL_MERCHANDISE', detailed: 'GENERAL_MERCHANDISE_OTHER' };

  it('user override beats Plaid and rules', () => {
    const overrides = new Map([['EXAMPLE GROCER', 'home']]);
    expect(resolveCategory({ merchant: 'Example Grocer #9', plaid, overrides })).toEqual({
      category: 'home',
      source: 'user',
    });
  });

  it('Plaid beats rules', () => {
    expect(resolveCategory({ merchant: 'EXAMPLE GROCER', plaid })).toEqual({ category: 'shopping', source: 'plaid' });
  });

  it('rule when Plaid has no opinion, else other', () => {
    expect(resolveCategory({ merchant: 'EXAMPLE GROCER' })).toEqual({ category: 'groceries', source: 'rule' });
    expect(resolveCategory({ merchant: 'ZZQX WIDGETS' })).toEqual({ category: 'other', source: null });
  });

  it('ignores an override that is not a known category', () => {
    const overrides = new Map([['EXAMPLE GROCER', 'not-a-category']]);
    expect(resolveCategory({ merchant: 'EXAMPLE GROCER', overrides }).source).toBe('rule');
  });
});
