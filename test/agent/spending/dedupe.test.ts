import { matchEmailDuplicates, type DedupeRow } from '../../../src/agent/spending/dedupe';

const e = (id: string, date: string, amount: number, last4 = '1111', transactionType = 'debit'): DedupeRow => ({
  id, date, amount, last4, transactionType,
});

describe('matchEmailDuplicates', () => {
  it('matches same card, amount and direction within ±3 days', () => {
    const dups = matchEmailDuplicates(
      [e('e1', '2026-12-10', 12.34), e('e2', '2026-12-10', 12.34, '0000'), e('e3', '2026-12-01', 12.34)],
      [e('p1', '2026-12-13', 12.34)],
    );
    expect([...dups]).toEqual(['e1']);
  });

  it('does not match outside the window, a different amount or direction', () => {
    expect(matchEmailDuplicates([e('e1', '2026-12-10', 12.34)], [e('p1', '2026-12-14', 12.34)]).size).toBe(0);
    expect(matchEmailDuplicates([e('e1', '2026-12-10', 12.34)], [e('p1', '2026-12-10', 12.35)]).size).toBe(0);
    expect(
      matchEmailDuplicates([e('e1', '2026-12-10', 12.34)], [e('p1', '2026-12-10', 12.34, '1111', 'credit')]).size,
    ).toBe(0);
  });

  it('is one-to-one: two emails need two Plaid rows', () => {
    const emails = [e('e1', '2026-12-10', 5), e('e2', '2026-12-10', 5)];
    expect(matchEmailDuplicates(emails, [e('p1', '2026-12-10', 5)]).size).toBe(1);
    expect(matchEmailDuplicates(emails, [e('p1', '2026-12-10', 5), e('p2', '2026-12-11', 5)]).size).toBe(2);
  });

  it('prefers the closest Plaid date', () => {
    // e1 (10th) should take p2 (10th), leaving p1 (12th) for e2 (12th).
    const dups = matchEmailDuplicates(
      [e('e1', '2026-12-10', 5), e('e2', '2026-12-13', 5)],
      [e('p1', '2026-12-12', 5), e('p2', '2026-12-10', 5)],
    );
    expect(dups.size).toBe(2);
  });

  it('skips email rows without last4', () => {
    expect(matchEmailDuplicates([{ ...e('e1', '2026-12-10', 5), last4: null }], [e('p1', '2026-12-10', 5)]).size).toBe(0);
  });
});
