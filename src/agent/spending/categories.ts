/**
 * Spending categories and how a card transaction gets one.
 *
 * Precedence: the user's own override (merchant_categories) wins, then Plaid's
 * personal_finance_category, then what Plaid said about the same merchant on
 * another of the user's accounts ('learned'), then the keyword rules below,
 * then 'other'. No AI is used (Ankur, Dec 21): Gmail-derived merchant text
 * stays inside our own rules.
 *
 * Users can add their own categories (user_categories, migration 019). Their
 * keys look like 'c_coffee_runs' and never collide with a built-in key.
 *
 * Merchant text is untrusted input. It is only matched against fixed keyword
 * lists here; it is never interpreted.
 */
import { isGenericPayee } from './payeeName.js';
import { isPersonTransfer } from './personTransfer.js';

export const SPENDING_CATEGORIES = [
  'housing',
  'groceries',
  'dining',
  'transport',
  'vehicle',
  'shopping',
  'bills',
  'subscriptions',
  'loans',
  'childcare',
  'travel',
  'health',
  'entertainment',
  'home',
  'personal',
  'fees',
  'cash',
  'people',
  'other',
] as const;

export type SpendingCategory = (typeof SPENDING_CATEGORIES)[number];

export type CategorySource = 'plaid' | 'rule' | 'user' | 'learned';

export function isSpendingCategory(value: unknown): value is SpendingCategory {
  return (
    typeof value === 'string' &&
    (SPENDING_CATEGORIES as readonly string[]).includes(value)
  );
}

/** Key of a user-defined category: 'c_' + 1..40 of [a-z0-9_]. */
const CUSTOM_KEY_RE = /^c_[a-z0-9_]{1,40}$/;

export function isCustomCategoryKey(value: unknown): value is string {
  return typeof value === 'string' && CUSTOM_KEY_RE.test(value);
}

/** A built-in category or a well-formed custom key (existence is checked elsewhere). */
export function isCategoryKey(value: unknown): value is string {
  return isSpendingCategory(value) || isCustomCategoryKey(value);
}

/**
 * The category a row is reported under: a built-in key, or a custom key the
 * user still has; anything else (unset, or a custom category since deleted)
 * is 'other'. One rule for every spending endpoint.
 */
export function toCategoryKey(value: string | null, custom: ReadonlySet<string>): string {
  if (isSpendingCategory(value)) return value;
  return value !== null && custom.has(value) ? value : 'other';
}

/**
 * Key for a new custom category label: "Car & parking!" -> "c_car_parking".
 * Returns null when the label has no letters or digits.
 */
export function customCategoryKey(label: string): string | null {
  const slug = label
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40)
    .replace(/_+$/g, '');
  return slug ? `c_${slug}` : null;
}

/** Display label for a new custom category: trimmed, single spaces, 1..40 chars. */
export function cleanCategoryLabel(label: unknown): string | null {
  if (typeof label !== 'string') return null;
  const s = label.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  if (s.length === 0 || s.length > 40) return null;
  return s;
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
  RENT_AND_UTILITIES_RENT: 'housing',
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
  LOAN_PAYMENTS_MORTGAGE_PAYMENT: 'housing',
  LOAN_PAYMENTS_CAR_PAYMENT: 'vehicle',
  LOAN_PAYMENTS_PERSONAL_LOAN_PAYMENT: 'loans',
  LOAN_PAYMENTS_STUDENT_LOAN_PAYMENT: 'loans',
  LOAN_PAYMENTS_OTHER_PAYMENT: 'loans',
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
  // Specific names that a broader word further down would get wrong.
  { category: 'entertainment', words: ['ROGERS CENTRE', 'ROGERS ARENA', 'SCOTIABANK ARENA', 'BUDWEISER STAGE'] },
  { category: 'bills', words: ['ENBRIDGE'] },
  { category: 'transport', words: ['CANADIAN TIRE GAS', 'COSTCO GAS', 'COSTCO FUEL', 'INDIGO PARK'] },
  { category: 'travel', words: ['ENTERPRISE RENT', 'BUDGET RENT', 'RENT CAR', 'CAR RENTAL'] },
  {
    category: 'vehicle',
    words: [
      'CAR LOAN', 'CAR LEASE', 'CAR PAYMENT', 'CAR FINANC*', 'AUTO LOAN', 'AUTO LEASE', 'AUTO LEASING', 'AUTO FINANC*', 'AUTOMOTIVE FINANC*', 'MOTOR FINANC*',
      'VEHICLE LOAN', 'VEHICLE LEASE', 'VEHICLE LEASING', 'VEHICLE FINANC*',
    ],
  },
  { category: 'housing', words: ['MORTGAGE*', 'MTG', 'HYPOTHEQUE', 'RENT', 'CONDO*', 'STRATA', 'LANDLORD', 'PROPERTY MANAGEMENT', 'PROPERTY MGMT'] },
  { category: 'loans', words: ['LOAN', 'LOANS', 'LENDING'] },
  { category: 'childcare', words: ['DAYCARE', 'DAY CARE', 'CHILDCARE', 'CHILD CARE', 'PRESCHOOL', 'MONTESSORI', 'TUITION'] },
  { category: 'dining', words: ['UBER EATS', 'UBEREATS', 'DOORDASH', 'SKIP THE DISHES', 'SKIPTHEDISHES', 'FANTUAN', 'RITUAL'] },
  {
    category: 'subscriptions',
    words: [
      'NETFLIX', 'SPOTIFY', 'DISNEY PLUS', 'DISNEYPLUS', 'CRAVE', 'APPLE COM BILL', 'GOOGLE STORAGE', 'GOOGLE ONE',
      'YOUTUBE PREMIUM', 'YOUTUBEPREMIUM', 'PRIME VIDEO', 'AMAZON PRIME', 'PATREON', 'SUBSCRIPTION', 'OPENAI', 'CHATGPT',
      'ANTHROPIC', 'CLAUDE AI', 'ADOBE', 'DROPBOX', 'ICLOUD', 'AUDIBLE', 'KINDLE UNLTD', 'MICROSOFT', 'MSFT',
      'NYTIMES', 'GLOBE AND MAIL', 'PARAMOUNT', 'HOTSTAR', 'SONYLIV', 'ZEE', 'GITHUB', 'NOTION', 'CANVA',
    ],
  },
  {
    category: 'groceries',
    words: [
      'GROCER*', 'SUPERMARKET', 'SUPERSTORE', 'FOOD BASICS', 'NO FRILLS', 'NOFRILLS', 'LOBLAWS', 'METRO', 'SOBEYS',
      'FRESHCO', 'FARM BOY', 'FARMBOY', 'WALMART SUPERCENTER', 'COSTCO WHOLESALE', 'WHOLE FOODS', 'FOODLAND',
      'ZEHRS', 'FORTINOS', 'VALU MART', 'YOUR INDEPENDENT', 'LONGO', 'NATIONS FRESH', 'ADONIS', 'BULK BARN',
      'PATEL BROTHERS', 'IQBAL', 'BLUE SKY', 'FRUITS', 'PRODUCE', 'BUTCHER*', 'MEAT', 'HALAL', 'MARKET',
      'SPICE', 'INSTACART', 'VOILA', 'PC EXPRESS', 'GROCERY', 'FOODS', 'BAZAAR', 'SEAFOOD', 'DAIRY', 'BIGBASKET', 'BLINKIT', 'ZEPTO', 'DMART',
    ],
  },
  {
    category: 'dining',
    words: [
      'RESTAURANT*', 'RESTO', 'CAFE', 'COFFEE', 'TIM HORTONS', 'STARBUCKS', 'MCDONALD*', 'PIZZA*', 'SUSHI', 'BURGER*',
      'BAKERY', 'BISTRO', 'GRILL', 'DINER', 'PUB', 'BAR', 'KITCHEN', 'FOOD HAL*', 'FOOD COURT', 'FOOD TRUCK', 'PATIO',
      'TAVERN', 'BRASSERIE', 'EATERY', 'EATS', 'TAQUERIA', 'SHAWARMA', 'BIRYANI', 'CURRY', 'DHABA', 'TANDOOR*',
      'MASALA', 'NOODLE*', 'RAMEN', 'PHO', 'THAI', 'WINGS', 'CHICKEN', 'SUBWAY', 'WENDY*', 'POPEYES', 'KFC',
      'DOMINO*', 'HARVEY*', 'MARY BROWN*', 'CHIPOTLE', 'BOOSTER JUICE', 'SECOND CUP', 'BALZAC*', 'BOSTON PIZZA',
      'SWISS CHALET', 'KELSEY*', 'MONTANA*', 'SCADDABUSH', 'EARLS', 'CACTUS CLUB', 'THE KEG', 'DELI', 'BAGEL*',
      'DONUT*', 'GELATO', 'ICE CREAM', 'BUBBLE TEA', 'CHATIME', 'TEA', 'JUICE', 'BREWERY', 'BREW*', 'LOUNGE',
      'PANERA', 'OSMOW*', 'FRESHII', 'BARBURRITO', 'MUCHO BURRITO', 'BURRITO*', 'TACO*', 'POKE', 'OLIVE GARDEN', 'SWEETS',
      'PIZZERIA', 'TRATTORIA', 'RISTORANTE', 'STEAKHOUSE', 'BBQ', 'CREAMERY', 'CATERING', 'CUISINE', 'DIM SUM', 'DUMPLING*', 'DOSA', 'CHAI',
      'ESPRESSO', 'ROASTER*', 'CREPE*', 'FALAFEL', 'KEBAB*', 'SWIGGY', 'ZOMATO',
    ],
  },
  {
    category: 'transport',
    words: [
      'UBER', 'LYFT', 'PRESTO', 'TTC', 'GO TRANSIT', 'METROLINX', 'UP EXPRESS', 'BIKE SHARE', 'COMMUNAUTO',
      'PETRO*', 'ESSO', 'SHELL', 'PIONEER', 'ULTRAMAR', 'HUSKY', 'CHEVRON', 'MOBIL', 'GAS', 'FUEL',
      'PARKING', 'IMPARK', 'HONK', 'PAYBYPHONE', 'PRECISE PARKLINK', 'ETR',
      'CAR WASH', 'WASH', 'DETAIL*', 'AUTO*', 'COLLISION', 'MECHANIC*', 'GARAGE', 'LUBE', 'MIDAS', 'TIRES',
      'KAL TIRE', 'TAXI', 'CAB', 'TRANSIT', 'TOLL*', 'PETROLEUM', 'PETROL', 'FASTAG', 'RAPIDO', 'METRO RAIL', 'MAZDA', 'TOYOTA', 'HONDA', 'NISSAN', 'HYUNDAI', 'KIA', 'FORD', 'CHEVROLET', 'GMC', 'BMW',
      'MERCEDES', 'AUDI', 'VOLKSWAGEN', 'VW', 'SUBARU', 'LEXUS', 'ACURA', 'TESLA', 'VOLVO', 'JEEP', 'DODGE',
    ],
  },
  {
    category: 'travel',
    words: [
      'AIR CANADA', 'WESTJET', 'PORTER', 'FLAIR', 'AIRLINE*', 'AIRWAYS', 'AIR INDIA', 'EMIRATES', 'LUFTHANSA',
      'KLM', 'AIRPORT', 'GTAA', 'DUTY FREE', 'HOTEL*', 'MOTEL', 'INN', 'RESORT', 'HOSTEL', 'AIRBNB', 'EXPEDIA',
      'BOOKING COM', 'TRIVAGO', 'VIA RAIL', 'MARRIOTT', 'HILTON', 'HYATT', 'ENTERPRISE RENT', 'AVIS', 'HERTZ',
      'BUDGET RENT', 'NATIONAL CAR', 'MAKEMYTRIP', 'IRCTC', 'AIRLINES', 'INDIGO AIR', 'TRAVEL*', 'CAR RENTAL', 'AGODA', 'VISA APPLICATION',
    ],
  },
  {
    category: 'health',
    words: [
      'PHARMA*', 'SHOPPERS DRUG', 'REXALL', 'DRUG MART', 'DRUG*', 'GUARDIAN', 'DENT*', 'CLINIC', 'MEDICAL',
      'OPTOMETR*', 'OPTICAL', 'PHYSIO*', 'CHIRO*', 'HOSPITAL', 'APOTHECARY', 'WELLNESS', 'ORTHO*', 'DIAGNOSTIC*', 'THERAPY', 'LIFELABS', 'DYNACARE', 'VET*', 'ANIMAL HOSP*',
    ],
  },
  {
    category: 'bills',
    words: [
      'HYDRO', 'ENBRIDGE', 'ALECTRA', 'RELIANCE', 'ENERCARE', 'ROGERS', 'BELL CANADA', 'BELL MOBILITY', 'TELUS',
      'FIDO', 'KOODO', 'VIRGIN PLUS', 'VIRGIN MOBILE', 'FREEDOM MOBILE', 'PUBLIC MOBILE', 'CHATR', 'LUCKY MOBILE',
      'TEKSAVVY', 'INSURANCE', 'INSUR*', 'UTILIT*', 'TELECOM', 'INTERNET', 'CITY OF', 'TAX', 'SERVICEONTARIO',
      'SERVICE ONTARIO', 'RECEIVER GENERAL', 'CRA', 'ELECTRIC*', 'POWER', 'ENERGY', 'WATER', 'BROADBAND', 'WIRELESS', 'AIRTEL', 'JIO', 'MUNICIPAL*',
    ],
  },
  {
    category: 'entertainment',
    words: [
      'CINEPLEX', 'CINEMA', 'THEATRE', 'THEATER', 'TICKETMASTER', 'STUBHUB', 'STEAM', 'PLAYSTATION', 'XBOX',
      'NINTENDO', 'MUSEUM', 'CONCERT', 'GOLF', 'BOWL*', 'ARCADE', 'RIPLEY*', 'CN TOWER', 'WONDERLAND', 'ZOO',
      'AQUARIUM', 'SKI', 'BOOKMYSHOW',
    ],
  },
  {
    category: 'home',
    words: [
      'HOME DEPOT', 'RONA', 'LOWES', 'IKEA', 'CANADIAN TIRE', 'HOME HARDWARE', 'STRUCTUBE', 'WAYFAIR', 'HARDWARE',
      'FURNITURE', 'HOMESENSE', 'BED BATH', 'LEON*', 'THE BRICK', 'SLEEP COUNTRY', 'LUMBER', 'GARDEN*', 'NURSERY',
      'PLUMB*', 'CLEANING', 'MOVING', 'STORAGE', 'PAINT*',
    ],
  },
  {
    category: 'personal',
    words: [
      'SALON', 'BARBER*', 'SPA', 'GYM', 'FITNESS', 'GOODLIFE', 'YOGA', 'SEPHORA', 'BEAUTY', 'NAIL*', 'LASER',
      'WAX*', 'MASSAGE', 'DRY CLEAN*', 'CLEANERS', 'LAUNDR*', 'TAILOR*', 'COSMETIC*',
    ],
  },
  { category: 'fees', words: ['ANNUAL FEE', 'INTEREST CHARGE', 'PURCHASE INTEREST', 'CASH ADVANCE FEE', 'OVERLIMIT FEE', 'LATE FEE', 'SERVICE CHARGE', 'FOREIGN TRANSACTION FEE', 'MONTHLY FEE', 'NSF', 'OVERDRAFT', 'BANK FEE', 'WIRE FEE', 'TRANSACTION FEE', 'CONVERSION FEE', 'INTEREST'] },
  {
    category: 'shopping',
    words: [
      'AMAZON', 'AMZN', 'WALMART', 'COSTCO', 'BEST BUY', 'WINNERS', 'MARSHALLS', 'HUDSON BAY', 'DOLLARAMA', 'DOLLAR',
      'GIANT TIGER', 'INDIGO', 'CHAPTERS', 'APPLE STORE', 'STAPLES', 'MICHAELS', 'SPORT CHEK', 'SPORTCHEK',
      'DECATHLON', 'LULULEMON', 'ROOTS', 'ARITZIA', 'SIMONS', 'UNIQLO', 'ZARA', 'OLD NAVY', 'GAP', 'NIKE', 'ADIDAS',
      'TEMU', 'SHEIN', 'ETSY', 'EBAY', 'ALIEXPRESS', 'SHOPIFY', 'TOYS', 'STORE', 'SHOP', 'MALL', 'BOUTIQUE',
      'OUTLET', 'FLIPKART', 'MYNTRA',
    ],
  },
];

/** Common card-processor prefixes: "SQ *", "TST* ", "PAYPAL *", "SP * ". */
export const PROCESSOR_PREFIX = /^\s*(SQ|TST|SP|PAYPAL|PP|IC|ZTL|DD)\s*\*\s*/iu;

/** Upper-case words made of letters only: any alphabet, accents dropped. */
export function letterWords(text: string): string[] {
  const plain = text.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').normalize('NFC').toUpperCase();
  return plain.replace(/[^\p{L}\p{M}]+/gu, ' ').split(' ').filter(Boolean);
}

/**
 * Normalized merchant key used for overrides and rules: upper case, letters
 * only (any alphabet, accents dropped), store numbers and processor prefixes
 * removed, single spaces, max 100.
 * "SQ *EXAMPLE GROCER #123 TORONTO" -> "EXAMPLE GROCER TORONTO".
 */
export function normalizeMerchantKey(merchant: string | null | undefined): string {
  if (typeof merchant !== 'string') return '';
  const all = letterWords(merchant.slice(0, 300).replace(PROCESSOR_PREFIX, ''));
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

/** A keyword rule loaded from category_keyword_rules (checked before CATEGORY_RULES). */
export type KeywordRule = { keyword: string; category: string };

/** Well-formed rule keyword: normalized words, optional trailing `*`. */
export function isRuleKeyword(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 100 && /^[A-Z]+( [A-Z]+)*\*?$/.test(value);
}

/** First matching database rule for a normalized key, or null. */
function dbRuleCategory(key: string, rules: ReadonlyArray<KeywordRule> | undefined): string | null {
  if (!key || !rules) return null;
  for (const rule of rules) {
    if (isRuleKeyword(rule.keyword) && isCategoryKey(rule.category) && containsWord(key, rule.keyword)) {
      return rule.category;
    }
  }
  return null;
}

/**
 * Look up a merchant in a key -> category map: exact key first, then the
 * longest stored key that is a whole-word prefix of it. So a pick for
 * "UNCLE JACKS" also covers "UNCLE JACKS TORONTO" and "UNCLE JACKS MISSISSAUGA"
 * later, with no code change. Single short words (under 4 letters) only
 * match exactly, so "THE" or "BAR" can't swallow other merchants.
 */
export function lookupMerchant(map: ReadonlyMap<string, string> | undefined, key: string): string | undefined {
  if (!map || !key) return undefined;
  const exact = map.get(key);
  if (exact !== undefined) return exact;
  const words = key.split(' ');
  for (let n = words.length - 1; n >= 1; n -= 1) {
    const prefix = words.slice(0, n).join(' ');
    if (n === 1 && prefix.length < 4) break;
    const hit = map.get(prefix);
    if (hit !== undefined) return isAnotherShop(prefix, key) ? undefined : hit;
  }
  return undefined;
}

/** Words that only say it is a shop, not what kind. */
const SHOP_WORDS = new Set(['STORE', 'STORES', 'SHOP', 'SHOPS', 'OUTLET', 'MALL', 'CENTRE', 'CENTER']);

/**
 * "EXAMPLE GAS" and "EXAMPLE PHARMACY" sell something else than "EXAMPLE", so
 * an answer about "EXAMPLE" is not about them; "EXAMPLE SPRINGFIELD" is the
 * same shop. Told apart by the added words: they have a category of their own.
 */
export function isAnotherShop(prefix: string, key: string): boolean {
  const added = key.slice(prefix.length + 1).split(' ').filter((w) => !SHOP_WORDS.has(w)).join(' ');
  const usual = ruleCategory(prefix);
  const own = ruleCategory(added);
  if (own !== null) return own !== usual;
  const whole = ruleCategory(key);
  return added !== '' && whole !== null && usual !== null && whole !== usual;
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

/** Cash taken out: at a machine, over the counter, or on a card. */
const CASH_OUT =
  /\b(?:ATM|ABM|CASH|NFS|GAB)\b[\s\-/:]*(?:CASH\s*)?(?:WITHDRAWALS?|WITHDRAWL?|WDL|WD|WTHDRWL|RETRAIT|DEBIT)\b|\b(?:RETRAIT|WITHDRAWAL)\b.*\b(?:ATM|ABM|GAB|CASH)\b|\bCASH ADVANCE\b|^\s*(?:ATM|ABM)\b(?!.*\b(?:REFUND|ADJUSTMENT)\b)/i;
/** What a bank charges for itself, a machine or a network: "PLUS - SC", "INTERAC FEE", "ATM SERVICE CHARGE". */
const BANK_CHARGE =
  /^\s*(?:ATM|ABM|PLUS|CIRRUS|MAESTRO|INTERAC|NETWORK)\b[\s\-/:]*(?:ATM|ABM)?[\s\-/:]*S\/?C\b|^(?!.*\bPURCHASE\b).*\b(?:ATM|ABM|PLUS|CIRRUS|MAESTRO|INTERAC|NETWORK|WIRE|E-?\s?TRANSFER|NEFT|IMPS|RTGS|SMS|OVERDRAFT|ACCOUNT|CASH ADVANCE)\b.*\b(?:SERVICE CHARGE|FEES?|FRAIS|CHARGES?|CHRGS?|CHGS?)\b/i;

/**
 * Lines that say what they are whoever the payee is: a bank's charge, cash
 * taken out, or money sent to a person. Read from the bank's own text, because
 * the clean name of a transfer is just somebody's name.
 */
export function moneyOutCategory(description: string | null | undefined): SpendingCategory | null {
  if (!description) return null;
  if (BANK_CHARGE.test(description)) return 'fees';
  if (CASH_OUT.test(description)) return 'cash';
  return isPersonTransfer(description) ? 'people' : null;
}

/** `category` is a built-in category or a user's custom key (from an override). */
export type CategoryDecision = { category: string; source: CategorySource | null };

/**
 * Resolve a category: user override, then Plaid, then what the line itself
 * says (moneyOutCategory), then learned, then
 * database keyword rules, then built-in rules, then 'other'. Overrides and
 * learned entries also match by whole-word prefix (see lookupMerchant). `overrides` maps normalized merchant key -> category (built-in
 * or custom key); `learned` maps normalized merchant key -> the category Plaid
 * gave that merchant on another of the user's accounts.
 */
export function resolveCategory(args: {
  merchant: string | null | undefined;
  /** The bank's own text, when `merchant` is a cleaned name. */
  description?: string | null;
  plaid?: PlaidPersonalFinanceCategory;
  overrides?: ReadonlyMap<string, string>;
  learned?: ReadonlyMap<string, string>;
  /** Database keyword rules, already in precedence order. */
  keywordRules?: ReadonlyArray<KeywordRule>;
}): CategoryDecision {
  const key = normalizeMerchantKey(args.merchant);
  // A pick for one line that names nobody is not about the next one.
  const override = isGenericPayee(key) ? undefined : lookupMerchant(args.overrides, key);
  if (isCategoryKey(override)) return { category: override, source: 'user' };
  const fromPlaid = mapPlaidCategory(args.plaid);
  if (fromPlaid) return { category: fromPlaid, source: 'plaid' };
  const own = moneyOutCategory(args.description ?? args.merchant);
  if (own) return { category: own, source: 'rule' };
  const learned = lookupMerchant(args.learned, key);
  if (isSpendingCategory(learned) && learned !== 'other') return { category: learned, source: 'learned' };
  const fromDb = dbRuleCategory(key, args.keywordRules);
  if (fromDb) return { category: fromDb, source: 'rule' };
  const fromRule = ruleCategory(args.merchant);
  if (fromRule) return { category: fromRule, source: 'rule' };
  return { category: 'other', source: null };
}
