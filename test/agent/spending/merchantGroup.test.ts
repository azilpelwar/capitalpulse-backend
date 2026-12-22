/**
 * Read-time merchant grouping. Names are invented; the rules look at the shape
 * of the description only.
 */
import { normalizeMerchantKey } from '../../../src/agent/spending/categories';
import { legacyMerchantKey, merchantGroup } from '../../../src/agent/spending/merchantGroup';

const key = (s: string) => merchantGroup(s).key;

describe('merchantGroup: one merchant written several ways', () => {
  it('drops web endings, URL prefixes and paths', () => {
    for (const text of ['NORTHWIND.CA', 'Northwind.com', 'WWW.NORTHWIND.COM', 'https://www.northwind.co.uk', 'NORTHWIND.COM/BILL', 'NORTHWIND.CA*4K7TT21Z0']) {
      expect(key(text)).toBe('NORTHWIND');
    }
    expect(merchantGroup('Northwind.com').display).toBe('Northwind');
  });

  it('groups names with accents or in another alphabet', () => {
    expect(key('CAFÉ ÉTOILE #12')).toBe(key('CAFE ETOILE'));
    expect(key('東京カフェ 渋谷 #12')).toBe(key('東京カフェ 渋谷'));
    expect(key('東京カフェ')).not.toBe(key('京都カフェ'));
  });

  it('drops store and branch numbers with the word that labels them', () => {
    for (const text of ['NORTHWIND STORE #1234', 'NORTHWIND #88', 'Northwind Supercenter 3045', 'NORTHWIND STR 12A', 'NORTHWIND UNIT 7', 'NORTHWIND 00412']) {
      expect(key(text)).toBe('NORTHWIND');
    }
    expect(key('TAILSPIN CA0009')).toBe('TAILSPIN');
    expect(key('TAILSPIN FOODS T1234 #55')).toBe('TAILSPIN FOODS');
    expect(merchantGroup('NORTHWIND STORE #1234').display).toBe('NORTHWIND');
  });

  it('drops a trailing province, state or country code, and a city set apart in columns', () => {
    expect(key('TAILSPIN FOODS TORONTO ON')).toBe('TAILSPIN FOODS TORONTO');
    expect(key('TAILSPIN FOODS TORONTO ON CA')).toBe('TAILSPIN FOODS TORONTO');
    expect(key('TAILSPIN FOODS #204    TORONTO      ON')).toBe('TAILSPIN FOODS');
    expect(key('TAILSPIN FOODS   NORTH YORK   ON')).toBe('TAILSPIN FOODS');
    expect(key('TAILSPIN FOODS   SEATTLE   WA')).toBe('TAILSPIN FOODS');
  });

  it('drops payment processor prefixes, punctuation and repeated spaces', () => {
    expect(key('SQ *TAILSPIN   FOODS')).toBe('TAILSPIN FOODS');
    expect(key('TST* Tailspin-Foods.')).toBe('TAILSPIN FOODS');
    expect(key('PAYPAL *TAILSPINFOODS.COM')).toBe('TAILSPINFOODS');
    expect(merchantGroup("  Tailspin's   Foods,  ").display).toBe("Tailspin's Foods");
  });
});

describe('merchantGroup: different merchants stay apart', () => {
  it('keeps words that are part of the name', () => {
    const keys = [
      'NORTHWIND GROCER', 'NORTHWIND GARDEN CENTRE', 'NORTHWIND STORE', 'NORTHWIND PHARMACY', 'NORTHWIND AIR',
      'NORTHWIND AIRPORT PARKING', 'RIDEALONG *EATS', 'RIDEALONG *TRIP', 'TAILSPIN FOODS TORONTO', 'TAILSPIN FOODS OTTAWA',
      'NORTHWINDS', 'THE NORTHWIND',
    ].map(key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('does not read ordinary words as a location or a store label', () => {
    expect(key('Log Me In')).toBe('LOG ME IN'); // not written as a code
    expect(key('PIZZA ON')).toBe('PIZZA ON'); // too short to call the last word a province
    expect(key('STORE 24')).toBe('STORE'); // nothing before the label
    expect(key('CORNER SHOP')).toBe('CORNER SHOP'); // no number after it
    expect(key('ST.CLAIR BAKERY')).toBe('ST CLAIR BAKERY'); // an abbreviation, not a web ending
    expect(key('TAILSPIN FOODS  DOWNTOWN')).toBe('TAILSPIN FOODS DOWNTOWN'); // columns without a region code
  });

  it('keeps a first word with a digit, single letters and empty input as before', () => {
    expect(key('7-ELEVEN #123')).toBe('ELEVEN');
    expect(key('A&W')).toBe('A W');
    expect(key('#4521')).toBe(legacyMerchantKey('#4521'));
    expect(key('')).toBe('UNKNOWN');
    expect(merchantGroup(null).key).toBe('UNKNOWN');
  });

  it('never changes the key stored category picks use', () => {
    expect(normalizeMerchantKey('NORTHWIND.CA')).toBe('NORTHWIND CA');
    expect(normalizeMerchantKey('NORTHWIND STORE #1234')).toBe('NORTHWIND STORE');
    expect(normalizeMerchantKey('SQ *EXAMPLE GROCER #123 TORONTO')).toBe('EXAMPLE GROCER TORONTO');
    expect(legacyMerchantKey('NORTHWIND.CA')).toBe('NORTHWIND CA');
  });
});
