/**
 * Category names for the chat: the label of a key, and the key a user's (or
 * the model's) wording means. Built-in categories come from
 * SPENDING_CATEGORIES and custom ones from `user_categories`, so a category
 * the user adds later is found with no change here.
 */
import { SPENDING_CATEGORIES, type SpendingCategory } from './categories.js';
import type { CustomCategory } from './db.js';

/** Same labels as the web app's Spending page. */
export const BUILT_IN_CATEGORY_LABELS: Record<SpendingCategory, string> = {
  housing: 'Rent & mortgage',
  groceries: 'Groceries',
  dining: 'Dining',
  transport: 'Transport',
  vehicle: 'Car loan & lease',
  shopping: 'Shopping',
  bills: 'Bills & utilities',
  subscriptions: 'Subscriptions',
  loans: 'Loans',
  childcare: 'Childcare & school',
  travel: 'Travel',
  health: 'Health',
  entertainment: 'Entertainment',
  home: 'Home',
  personal: 'Personal care',
  fees: 'Fees & interest',
  cash: 'Cash withdrawals',
  people: 'Payments to people',
  other: 'Other',
};

export type CategoryOption = { key: string; label: string };

/** Every category the user can have rows under: built-in first, then their own. */
export function categoryOptions(custom: readonly CustomCategory[]): CategoryOption[] {
  return [
    ...SPENDING_CATEGORIES.map((key) => ({ key, label: BUILT_IN_CATEGORY_LABELS[key] })),
    ...custom.map((c) => ({ key: c.key, label: c.label })),
  ];
}

/** Label for a reported category key (see toCategoryKey). Unknown keys read as "Other". */
export function categoryLabelFor(key: string, custom: readonly CustomCategory[]): string {
  const found = categoryOptions(custom).find((o) => o.key === key);
  return found ? found.label : BUILT_IN_CATEGORY_LABELS.other;
}

function words(text: string): string[] {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0);
}

export type CategoryMatch =
  | { ok: true; key: string; label: string }
  | { ok: false; options: CategoryOption[] };

/**
 * Find the one category `text` means. Tried in order, and a step only counts
 * when exactly one category fits: the key itself, the whole label, then every
 * word of `text` appearing in the label or key ("utilities" finds "Bills &
 * utilities"). A custom category wins a tie with a built-in one, because the
 * user named it. No match returns the list so the caller can ask.
 */
export function findCategory(text: string, custom: readonly CustomCategory[]): CategoryMatch {
  const options = categoryOptions(custom);
  const raw = text.trim().toLowerCase();
  const wanted = words(text);
  if (wanted.length === 0) return { ok: false, options };

  const pick = (matches: CategoryOption[]): CategoryOption | null => {
    if (matches.length === 1) return matches[0] ?? null;
    const own = matches.filter((m) => custom.some((c) => c.key === m.key));
    return own.length === 1 ? (own[0] ?? null) : null;
  };

  const steps: Array<(o: CategoryOption) => boolean> = [
    (o) => o.key === raw,
    (o) => words(o.label).join(' ') === wanted.join(' '),
    (o) => {
      const have = new Set([...words(o.label), ...words(o.key.replace(/^c_/, ''))]);
      return wanted.every((w) => have.has(w));
    },
  ];
  for (const step of steps) {
    const found = pick(options.filter(step));
    if (found) return { ok: true, key: found.key, label: found.label };
  }
  return { ok: false, options };
}
