/**
 * Category names in chat: labels and finding the category a wording means.
 */
import { SPENDING_CATEGORIES } from '../../../src/agent/spending/categories';
import {
  BUILT_IN_CATEGORY_LABELS,
  categoryLabelFor,
  categoryOptions,
  findCategory,
} from '../../../src/agent/spending/categoryLookup';

const CUSTOM = [
  { key: 'c_pets', label: 'Pets' },
  { key: 'c_kids_school', label: 'Kids & school' },
];

describe('categoryOptions', () => {
  it('lists every built-in category, then the user\'s own', () => {
    const options = categoryOptions(CUSTOM);
    expect(options.map((o) => o.key)).toEqual([...SPENDING_CATEGORIES, 'c_pets', 'c_kids_school']);
    expect(Object.keys(BUILT_IN_CATEGORY_LABELS).sort()).toEqual([...SPENDING_CATEGORIES].sort());
  });
});

describe('categoryLabelFor', () => {
  it('labels built-in and custom keys, and anything else as Other', () => {
    expect(categoryLabelFor('bills', CUSTOM)).toBe('Bills & utilities');
    expect(categoryLabelFor('c_pets', CUSTOM)).toBe('Pets');
    expect(categoryLabelFor('c_deleted', CUSTOM)).toBe('Other');
  });
});

describe('findCategory', () => {
  it('finds a category by key or by label, whatever the case', () => {
    expect(findCategory('dining', [])).toEqual({ ok: true, key: 'dining', label: 'Dining' });
    expect(findCategory(' Dining ', [])).toMatchObject({ ok: true, key: 'dining' });
    expect(findCategory('Bills & Utilities', [])).toMatchObject({ ok: true, key: 'bills' });
    expect(findCategory('c_pets', CUSTOM)).toEqual({ ok: true, key: 'c_pets', label: 'Pets' });
  });

  it('finds a category from part of its label', () => {
    expect(findCategory('utilities', [])).toMatchObject({ ok: true, key: 'bills' });
    expect(findCategory('school', CUSTOM)).toMatchObject({ ok: true, key: 'c_kids_school' });
    expect(findCategory('personal care', [])).toMatchObject({ ok: true, key: 'personal' });
  });

  it('finds a category the user added, with no list in the code', () => {
    const later = [...CUSTOM, { key: 'c_cottage_trips', label: 'Cottage trips' }];
    expect(findCategory('Cottage trips', later)).toEqual({ ok: true, key: 'c_cottage_trips', label: 'Cottage trips' });
    expect(findCategory('cottage', later)).toMatchObject({ ok: true, key: 'c_cottage_trips' });
  });

  it('prefers the user\'s own category when a name fits both', () => {
    const own = [{ key: 'c_home_office', label: 'Home office' }];
    expect(findCategory('home', own)).toMatchObject({ ok: true, key: 'home' });
    expect(findCategory('office', own)).toMatchObject({ ok: true, key: 'c_home_office' });
    // "Trips" fits the built-in Travel? No: only the user's "Road trips" has the word.
    expect(findCategory('trips', [{ key: 'c_road_trips', label: 'Road trips' }])).toMatchObject({ ok: true, key: 'c_road_trips' });
    // A word in both a built-in and a custom label goes to the custom one.
    expect(findCategory('care', [{ key: 'c_pet_care', label: 'Pet care' }])).toMatchObject({ ok: true, key: 'c_pet_care' });
  });

  it('returns the options when nothing or more than one thing fits', () => {
    const none = findCategory('restaurants', CUSTOM);
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.options).toEqual(categoryOptions(CUSTOM));
    const two = [
      { key: 'c_car_fuel', label: 'Car fuel' },
      { key: 'c_car_repairs', label: 'Car repairs' },
    ];
    expect(findCategory('car', two).ok).toBe(false);
    expect(findCategory('  ', CUSTOM).ok).toBe(false);
  });
});
