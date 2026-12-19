/**
 * Spending categories and how a card transaction gets one.
 *
 * Precedence: the user's own override (merchant_categories) wins, then Plaid's
 * personal_finance_category, then the keyword rules below, then 'other'.
 *
 * Merchant text is untrusted input. It is only matched against fixed keyword
 * lists here; it is never interpreted.
 */

export const SPENDING_CATEGORIES = [
  'groceries',
  'dining',
  'transport',
  'shopping',
  'bills',
  'subscriptions',
  'travel',
  'health',
  'entertainment',
  'home',
  'personal',
  'fees',
  'other',
] as const;

export type SpendingCategory = (typeof SPENDING_CATEGORIES)[number];

export type CategorySource = 'plaid' | 'rule' | 'user';

export function isSpendingCategory(value: unknown): value is SpendingCategory {
  return (
    typeof value === 'string' &&
    (SPENDING_CATEGORIES as readonly string[]).includes(value)
  );
}

/** Plaid personal_finance_category (PFCv1/v2 share these primaries). */
export type PlaidPersonalFinanceCategory = {
  primary?: string | null;
  detailed?: string | null;
} | null | undefined;

const DETAILED_MAP: Record<string, SpendingCategory> = {
  FOOD_AND_DRINK_GROCERIES: 'groceries',
  GENERAL_MERCHANDISE_SUPERSTORES: 'shopping',
  GENERAL_MERCHANDISE_PHARMACIES_AND_SUPPLEMENTS: 'health',
  GENERAL_SERVICES_INSURANCE: 'bills',
  GENERAL_SERVICES_POSTAGE_AND_SHIPPING: 'other',
  RENT_AND_UTILITIES_TELEPHONE: 'bills',
  RENT_AND_UTILITIES_INTERNET_AND_CABLE: 'bills',
  RENT_AND_UTILITIES_RENT: 'home',
  ENTERTAINMENT_TV_AND_MOVIES: 'entertainment',
  ENTERTAINMENT_MUSIC_AND_AUDIO: 'entertainment',
  TRANSPORTATION_GAS: 'transport',
  TRANSPORTATION_TAXIS_AND_RIDE_SHARES: 'transport',
  TRANSPORTATION_PUBLIC_TRANSIT: 'transport',
  TRANSPORTATION_PARKING: 'transport',
  TRAVEL_FLIGHTS: 'travel',
  TRAVEL_LODGING: 'travel',
  TRAVEL_RENTAL_CARS: 'travel',
  PERSONAL_CARE_GYMS_AND_FITNESS_CENTERS: 'personal',
  PERSONAL_CARE_HAIR_AND_BEAUTY: 'personal',
  // Loan payments from a chequing account are real spending (card payments are not; see isPlaidCardPayment).
  LOAN_PAYMENTS_MORTGAGE_PAYMENT: 'home',
  LOAN_PAYMENTS_CAR_PAYMENT: 'transport',
  LOAN_PAYMENTS_PERSONAL_LOAN_PAYMENT: 'bills',
  LOAN_PAYMENTS_STUDENT_LOAN_PAYMENT: 'bills',
  LOAN_PAYMENTS_OTHER_PAYMENT: 'bills',
};

const PRIMARY_MAP: Record<string, SpendingCategory> = {
  FOOD_AND_DRINK: 'dining',
  GENERAL_MERCHANDISE: 'shopping',
  HOME_IMPROVEMENT: 'home',
  MEDICAL: 'health',
  PERSONAL_CARE: 'personal',
  GENERAL_SERVICES: 'other',
  GOVERNMENT_AND_NON_PROFIT: 'bills',
  TRANSPORTATION: 'transport',
  TRAVEL: 'travel',
  RENT_AND_UTILITIES: 'bills',
  ENTERTAINMENT: 'entertainment',
  BANK_FEES: 'fees',
  LOAN_PAYMENTS: 'other',
  TRANSFER_IN: 'other',
  TRANSFER_OUT: 'other',
  INCOME: 'other',
};

/**
 * Map Plaid's personal_finance_category to ours. Returns null when Plaid has
 * no opinion (missing, or a primary we don't know), so the caller can fall
 * back to keyword rules.
 */
export function mapPlaidCategory(
  pfc: PlaidPersonalFinanceCategory,
): SpendingCategory | null {
  if (!pfc) return null;
  const detailed = typeof pfc.detailed === 'string' ? pfc.detailed.toUpperCase() : '';
  const primary = typeof pfc.primary === 'string' ? pfc.primary.toUpperCase() : '';
  if (detailed && DETAILED_MAP[detailed]) return DETAILED_MAP[detailed];
  if (detailed.startsWith('BANK_FEES_')) return 'fees';
  if (primary && PRIMARY_MAP[primary]) {
    const mapped = PRIMARY_MAP[primary];
    // GENERAL_SERVICES / transfers are too broad to beat a keyword rule.
    return mapped === 'other' ? null : mapped;
  }
  return null;
}

/** Plaid primaries that are money movement, not spend. */
export function isPlaidTransferLike(pfc: PlaidPersonalFinanceCategory): boolean {
  const primary = typeof pfc?.primary === 'string' ? pfc.primary.toUpperCase() : '';
  return primary === 'TRANSFER_IN' || primary === 'TRANSFER_OUT' || primary === 'LOAN_PAYMENTS';
}

/**
 * Money movement out of a chequing or savings account that is not spend:
 * transfers (to savings, a brokerage, another person) and credit card payments
 * (the card's own purchases are already counted). Other loan payments
 * (mortgage, car, student) do count. A loan payment Plaid gives no detail for
 * is left out, so a card payment is never counted twice.
 */
export function isPlaidBankNonSpend(pfc: PlaidPersonalFinanceCategory): boolean {
  const primary = typeof pfc?.primary === 'string' ? pfc.primary.toUpperCase() : '';
  const detailed = typeof pfc?.detailed === 'string' ? pfc.detailed.toUpperCase() : '';
  if (primary === 'TRANSFER_IN' || primary === 'TRANSFER_OUT') return true;
  if (primary === 'LOAN_PAYMENTS' || detailed.startsWith('LOAN_PAYMENTS_')) {
    return !(
      detailed === 'LOAN_PAYMENTS_MORTGAGE_PAYMENT' ||
      detailed === 'LOAN_PAYMENTS_CAR_PAYMENT' ||
      detailed === 'LOAN_PAYMENTS_PERSONAL_LOAN_PAYMENT' ||
      detailed === 'LOAN_PAYMENTS_STUDENT_LOAN_PAYMENT' ||
      detailed === 'LOAN_PAYMENTS_OTHER_PAYMENT'
    );
  }
  return false;
}

/** Money into a bank account that is income (pay, interest), not a refund of spend. */
export function isPlaidIncome(pfc: PlaidPersonalFinanceCategory): boolean {
  const primary = typeof pfc?.primary === 'string' ? pfc.primary.toUpperCase() : '';
  return primary === 'INCOME';
}

/**
 * Keyword rules on the normalized merchant key. Order matters: the first
 * matching rule wins, so more specific words go first (e.g. UBER EATS before
 * UBER). Words are generic merchant types plus a few large Canadian chains.
 */
export const CATEGORY_RULES: ReadonlyArray<{ category: SpendingCategory; words: readonly string[] }> = [
  { category: 'dining', words: ['UBER EATS', 'UBEREATS', 'DOORDASH', 'SKIP THE DISHES', 'SKIPTHEDISHES'] },
  {
    category: 'subscriptions',
    words: ['NETFLIX', 'SPOTIFY', 'DISNEY PLUS', 'DISNEYPLUS', 'CRAVE', 'APPLE COM BILL', 'GOOGLE STORAGE', 'YOUTUBE PREMIUM', 'PRIME VIDEO', 'AMAZON PRIME', 'PATREON', 'SUBSCRIPTION'],
  },
  {
    category: 'groceries',
    words: ['GROCER*', 'SUPERMARKET', 'SUPERSTORE', 'FOOD BASICS', 'NO FRILLS', 'NOFRILLS', 'LOBLAWS', 'METRO', 'SOBEYS', 'FRESHCO', 'FARM BOY', 'FARMBOY', 'WALMART SUPERCENTER', 'COSTCO WHOLESALE'],
  },
  {
    category: 'dining',
    words: ['RESTAURANT', 'RESTO', 'CAFE', 'COFFEE', 'TIM HORTONS', 'STARBUCKS', 'MCDONALD*', 'PIZZA', 'SUSHI', 'BURGER', 'BAKERY', 'BISTRO', 'GRILL', 'DINER', 'PUB', 'BAR', 'KITCHEN',],
  },
  {
    category: 'transport',
    words: ['UBER', 'LYFT', 'PRESTO', 'TTC', 'GO TRANSIT', 'PETRO', 'ESSO', 'SHELL', 'PIONEER', 'ULTRAMAR', 'HUSKY', 'CHEVRON', 'GAS', 'FUEL', 'PARKING', 'IMPARK', 'ETR'],
  },
  {
    category: 'travel',
    words: ['AIR CANADA', 'WESTJET', 'PORTER', 'AIRLINE', 'AIRWAYS', 'HOTEL', 'MOTEL', 'AIRBNB', 'EXPEDIA', 'BOOKING COM', 'VIA RAIL', 'MARRIOTT', 'HILTON', 'ENTERPRISE RENT', 'AVIS', 'HERTZ'],
  },
  {
    category: 'health',
    words: ['PHARMA*', 'SHOPPERS DRUG', 'REXALL', 'DRUG MART', 'DENT*', 'CLINIC', 'MEDICAL', 'OPTOMETR*', 'PHYSIO*', 'HOSPITAL'],
  },
  {
    category: 'bills',
    words: ['HYDRO', 'ENBRIDGE', 'ROGERS', 'BELL CANADA', 'TELUS', 'FIDO', 'KOODO', 'VIRGIN PLUS', 'FREEDOM MOBILE', 'INSURANCE', 'UTILIT*', 'TELECOM', 'INTERNET', 'CITY OF', 'TAX'],
  },
  {
    category: 'entertainment',
    words: ['CINEPLEX', 'CINEMA', 'THEATRE', 'THEATER', 'TICKETMASTER', 'STEAM', 'PLAYSTATION', 'XBOX', 'NINTENDO', 'MUSEUM', 'CONCERT'],
  },
  {
    category: 'home',
    words: ['HOME DEPOT', 'RONA', 'LOWES', 'IKEA', 'CANADIAN TIRE', 'HOME HARDWARE', 'STRUCTUBE', 'WAYFAIR', 'HARDWARE', 'FURNITURE'],
  },
  {
    category: 'personal',
    words: ['SALON', 'BARBER', 'SPA', 'GYM', 'FITNESS', 'GOODLIFE', 'YOGA', 'SEPHORA', 'BEAUTY'],
  },
  { category: 'fees', words: ['ANNUAL FEE', 'INTEREST CHARGE', 'PURCHASE INTEREST', 'CASH ADVANCE FEE', 'OVERLIMIT FEE', 'LATE FEE', 'SERVICE CHARGE', 'FOREIGN TRANSACTION FEE'] },
  {
    category: 'shopping',
    words: ['AMAZON', 'AMZN', 'WALMART', 'COSTCO', 'BEST BUY', 'WINNERS', 'HUDSON BAY', 'DOLLARAMA', 'INDIGO', 'APPLE STORE', 'STORE', 'SHOP', 'MALL', 'BOUTIQUE', 'OUTLET'],
  },
];

/**
 * Normalized merchant key used for overrides and rules: upper case, letters
 * only, store numbers and processor prefixes removed, single spaces, max 100.
 * "SQ *EXAMPLE GROCER #123 TORONTO" -> "EXAMPLE GROCER TORONTO".
 */
export function normalizeMerchantKey(merchant: string | null | undefined): string {
  if (typeof merchant !== 'string') return '';
  let s = merchant.slice(0, 300).toUpperCase();
  // Common card-processor prefixes: "SQ *", "TST* ", "PAYPAL *", "SP * ".
  s = s.replace(/^\s*(SQ|TST|SP|PAYPAL|PP|IC|ZTL|DD)\s*\*\s*/u, '');
  s = s.replace(/[^A-Z]+/g, ' ');
  const all = s.split(' ').filter((t) => t.length > 0);
  // Drop single letters left over from store codes ("#12A"), unless that
  // would leave nothing (e.g. "A&W").
  const longer = all.filter((t) => t.length > 1);
  const tokens = longer.length > 0 ? longer : all;
  return tokens.join(' ').slice(0, 100).trim();
}

/**
 * Whole-word (or whole-phrase) match on the normalized key. A trailing `*`
 * makes the last word a stem: `PHARMA*` matches PHARMACY and PHARMAPRIX.
 */
function containsWord(key: string, word: string): boolean {
  if (word.endsWith('*')) {
    const stem = word.slice(0, -1);
    return ` ${key}`.includes(` ${stem}`);
  }
  return ` ${key} `.includes(` ${word} `);
}

/** Keyword rule category for a merchant, or null when no rule matches. */
export function ruleCategory(merchant: string | null | undefined): SpendingCategory | null {
  const key = normalizeMerchantKey(merchant);
  if (!key) return null;
  for (const rule of CATEGORY_RULES) {
    for (const word of rule.words) {
      if (containsWord(key, word)) return rule.category;
    }
  }
  return null;
}

export type CategoryDecision = { category: SpendingCategory; source: CategorySource | null };

/**
 * Resolve a category: user override, then Plaid, then rule, then 'other'.
 * `overrides` maps normalized merchant key -> category.
 */
export function resolveCategory(args: {
  merchant: string | null | undefined;
  plaid?: PlaidPersonalFinanceCategory;
  overrides?: ReadonlyMap<string, string>;
}): CategoryDecision {
  const key = normalizeMerchantKey(args.merchant);
  const override = key ? args.overrides?.get(key) : undefined;
  if (isSpendingCategory(override)) return { category: override, source: 'user' };
  const fromPlaid = mapPlaidCategory(args.plaid);
  if (fromPlaid) return { category: fromPlaid, source: 'plaid' };
  const fromRule = ruleCategory(args.merchant);
  if (fromRule) return { category: fromRule, source: 'rule' };
  return { category: 'other', source: null };
}
