import {
  CATEGORY_RULES,
  cleanCategoryLabel,
  customCategoryKey,
  isCategoryKey,
  isCustomCategoryKey,
  isRuleKeyword,
  isSpendingCategory,
  lookupMerchant,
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
    // Real RBC alert merchants that used to land in Other (Dec 2026).
    ['QUEEN?S CROSS FOOD HAL', 'dining'],
    ['DIL SE PATIO', 'dining'],
    ['ONTOP WASH AND DETAILI', 'transport'],
    ['401 DIXIE MAZDA', 'transport'],
    ['IMPARK S2P', 'transport'],
    ['TORONTO PARKING AUTHOR', 'transport'],
    ['VIRGIN PLUS', 'bills'],
    ['INDIGO - BAY ADELAIDE', 'shopping'],
    ['TIM HORTONS #2952', 'dining'],
    // Order-sensitive names.
    ['SHOPPERS DRUG MART #123', 'health'],
    ['ENBRIDGE GAS', 'bills'],
    ['ROGERS CENTRE', 'entertainment'],
    ['CANADIAN TIRE GAS BAR', 'transport'],
    ['CANADIAN TIRE #123', 'home'],
    ['GOOGLE STORAGE', 'subscriptions'],
    ['OLIVE GARDEN', 'dining'],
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

  it('accepts a custom category key as an override', () => {
    const overrides = new Map([['EXAMPLE GROCER', 'c_costco_runs']]);
    expect(resolveCategory({ merchant: 'EXAMPLE GROCER', overrides })).toEqual({ category: 'c_costco_runs', source: 'user' });
  });

  it('learned Plaid category beats rules but not Plaid or the user', () => {
    const learned = new Map([['EXAMPLE GROCER', 'shopping'], ['UNCLE EXAMPLE', 'dining']]);
    expect(resolveCategory({ merchant: 'EXAMPLE GROCER #4', learned })).toEqual({ category: 'shopping', source: 'learned' });
    expect(resolveCategory({ merchant: 'UNCLE EXAMPLE', learned })).toEqual({ category: 'dining', source: 'learned' });
    expect(resolveCategory({ merchant: 'EXAMPLE GROCER', learned, plaid: { primary: 'TRAVEL' } }).source).toBe('plaid');
    expect(
      resolveCategory({ merchant: 'EXAMPLE GROCER', learned, overrides: new Map([['EXAMPLE GROCER', 'home']]) }).source,
    ).toBe('user');
  });

  it('ignores a learned value that is not a built-in category', () => {
    const learned = new Map([['EXAMPLE GROCER', 'c_custom'], ['ZZQX WIDGETS', 'other']]);
    expect(resolveCategory({ merchant: 'EXAMPLE GROCER', learned }).source).toBe('rule');
    expect(resolveCategory({ merchant: 'ZZQX WIDGETS', learned })).toEqual({ category: 'other', source: null });
  });

  it('ignores an override that is not a known category', () => {
    const overrides = new Map([['EXAMPLE GROCER', 'not-a-category']]);
    expect(resolveCategory({ merchant: 'EXAMPLE GROCER', overrides }).source).toBe('rule');
  });
});

describe('custom category keys', () => {
  it('slugs a label into a c_ key', () => {
    expect(customCategoryKey('Car & parking!')).toBe('c_car_parking');
    expect(customCategoryKey('  Kids  ')).toBe('c_kids');
    expect(customCategoryKey('Café')).toBe('c_cafe');
    expect(customCategoryKey('!!!')).toBeNull();
    expect(customCategoryKey('x'.repeat(80))).toBe(`c_${'x'.repeat(40)}`);
  });

  it('recognises built-in and custom keys only', () => {
    expect(isCustomCategoryKey('c_kids')).toBe(true);
    expect(isCustomCategoryKey('kids')).toBe(false);
    expect(isCustomCategoryKey('c_Kids')).toBe(false);
    expect(isCustomCategoryKey(`c_${'a'.repeat(41)}`)).toBe(false);
    expect(isCategoryKey('dining')).toBe(true);
    expect(isCategoryKey('c_kids')).toBe(true);
    expect(isCategoryKey('payment')).toBe(false);
  });

  it('cleans labels', () => {
    expect(cleanCategoryLabel('  Kids   stuff ')).toBe('Kids stuff');
    expect(cleanCategoryLabel('')).toBeNull();
    expect(cleanCategoryLabel('x'.repeat(41))).toBeNull();
    expect(cleanCategoryLabel(42)).toBeNull();
  });
});

describe('generalizing beyond exact merchants', () => {
  it('matches overrides and learned entries by whole-word prefix', () => {
    const map = new Map([['UNCLE JACKS', 'dining'], ['BAR', 'travel']]);
    expect(lookupMerchant(map, 'UNCLE JACKS')).toBe('dining');
    expect(lookupMerchant(map, 'UNCLE JACKS TORONTO')).toBe('dining');
    expect(lookupMerchant(map, 'UNCLE JACKSON')).toBeUndefined();
    // Short single words only match exactly.
    expect(lookupMerchant(map, 'BAR EXAMPLE')).toBeUndefined();
    expect(lookupMerchant(map, '')).toBeUndefined();
    expect(resolveCategory({ merchant: 'UNCLE JACKS #4 MISSISSAUGA', overrides: map })).toEqual({
      category: 'dining',
      source: 'user',
    });
  });

  it('database keyword rules come before built-in rules and after learned', () => {
    const keywordRules = [
      { keyword: 'ZZQX*', category: 'c_hobbies' },
      { keyword: 'EXAMPLE GROCER', category: 'shopping' },
    ];
    expect(resolveCategory({ merchant: 'ZZQXWIDGETS LTD', keywordRules })).toEqual({ category: 'c_hobbies', source: 'rule' });
    expect(resolveCategory({ merchant: 'EXAMPLE GROCER', keywordRules })).toEqual({ category: 'shopping', source: 'rule' });
    expect(
      resolveCategory({ merchant: 'EXAMPLE GROCER', keywordRules, learned: new Map([['EXAMPLE GROCER', 'travel']]) }).source,
    ).toBe('learned');
    // Malformed rules are ignored.
    expect(resolveCategory({ merchant: 'EXAMPLE GROCER', keywordRules: [{ keyword: 'example grocer', category: 'home' }] }).category).toBe(
      'groceries',
    );
    expect(isRuleKeyword('FOOD HAL*')).toBe(true);
    expect(isRuleKeyword('FOOD  HALL')).toBe(false);
    expect(isRuleKeyword('*')).toBe(false);
  });
});

describe('what a line says about itself', () => {
  const category = (description: string) => resolveCategory({ merchant: description, description }).category;
  it.each([
    ['ATM WITHDRAWAL - AB123456', 'cash'],
    ['ABM WITHDRAWAL 0001', 'cash'],
    ['ATM/CASH WDL/000111/SAMPLE CITY', 'cash'],
    ['NFS*CASH WDL*01-01-26', 'cash'],
    ['CASH ADVANCE SAMPLE CITY', 'cash'],
    ['PLUS - SC', 'fees'],
    ['CIRRUS - SC', 'fees'],
    ['INTERAC - SC-1234', 'fees'],
    ['NETWORK TRANSACTION FEE', 'fees'],
    ['CASH ADVANCE FEE', 'fees'],
    ['INTERAC E-TRANSFER FEE', 'fees'],
    ['MONTHLY ACCOUNT FEE', 'fees'],
    ['E-TRANSFER SENT ROBIN SAMPLE A1B2C3', 'people'],
    ['MORTGAGE PAYMENT 000111', 'housing'],
    ['EXAMPLE CONDO CORP 12', 'housing'],
    ['EXAMPLE AUTO FINANCE 0042', 'vehicle'],
    ['STUDENT LOAN 0042', 'loans'],
    ['SAMPLE DAYCARE', 'childcare'],
    ['EXAMPLE RENT A CAR', 'travel'],
    ['PERSONAL LOAN 000111', 'loans'],
    // Not what they first look like.
    ['EXAMPLE PLUS CHARLESTON SC', 'other'],
    ['INTERAC PURCHASE SCHOOL FEES', 'other'],
    ['EXAMPLE PLUS COFFEE', 'dining'],
    ['BUDGET RENT A CAR', 'travel'],
  ])('%s: %s', (text, expected) => {
    expect(category(text)).toBe(expected);
  });

  it('never beats the user or the bank', () => {
    const line = { merchant: 'Robin Sample', description: 'E-TRANSFER SENT ROBIN SAMPLE A1B2C3' };
    expect(resolveCategory({ ...line, overrides: new Map([['ROBIN SAMPLE', 'home']]) })).toEqual({ category: 'home', source: 'user' });
    expect(resolveCategory({ ...line, plaid: { primary: 'MEDICAL' } }).category).toBe('health');
  });
});
