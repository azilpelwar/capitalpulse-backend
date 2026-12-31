import { settledByNeighbours, type ChainPart } from '../../../src/agent/spending/balanceChain';

/** A card statement as the reader gave it: balances as read, rows adding `movement` to what is owed. */
function part(id: string, from: string, to: string, opening: number, closing: number, movement: number): ChainPart {
  const difference = Math.round((closing - (opening + movement)) * 100) / 100;
  return { id, from, to, check: difference === 0 ? 'match' : 'mismatch', difference, opening, closing };
}

describe('settledByNeighbours', () => {
  it('settles balances read the wrong way round when the statement before confirms it', () => {
    const jan = part('jan', '2031-01-01', '2031-01-31', 40, 250.5, 210.5);
    // Really 250.50 -> 90.25; the reader swapped the two.
    const feb = part('feb', '2031-02-01', '2031-02-28', 90.25, 250.5, -160.25);
    expect(feb.check).toBe('mismatch');
    expect([...settledByNeighbours([jan, feb])]).toEqual(['feb']);
  });

  it('settles a closing balance read with the wrong sign when the statement after confirms it', () => {
    // Really -20 (in credit) -> 75.
    const mar = part('mar', '2031-03-01', '2031-03-31', -20, -75, 95);
    const apr = part('apr', '2031-04-01', '2031-04-30', 75, 30, -45);
    expect([...settledByNeighbours([mar, apr])]).toEqual(['mar']);
  });

  it('carries on through several failed statements in a row', () => {
    const a = part('a', '2031-01-01', '2031-01-31', 0, 100, 100);
    const b = part('b', '2031-02-01', '2031-02-28', 60, 100, -40);
    const c = part('c', '2031-03-01', '2031-03-31', 85, 60, 25);
    const d = part('d', '2031-04-01', '2031-04-30', 10, 85, -75);
    expect([...settledByNeighbours([d, c, b, a])].sort()).toEqual(['b', 'c', 'd']);
  });

  it('leaves a statement alone when no statement next to it is settled', () => {
    const feb = part('feb', '2031-02-01', '2031-02-28', 90.25, 250.5, -160.25);
    const may = part('may', '2031-05-01', '2031-05-31', 90.25, 12, -78.25);
    expect(settledByNeighbours([feb]).size).toBe(0);
    expect(settledByNeighbours([feb, may]).size).toBe(0);
  });

  it('does not excuse a missing row', () => {
    const jan = part('jan', '2031-01-01', '2031-01-31', 40, 250.5, 210.5);
    // Balances read right, one 30.00 charge missing.
    const feb = part('feb', '2031-02-01', '2031-02-28', 250.5, 90.25, -190.25);
    const mar = part('mar', '2031-03-01', '2031-03-31', 90.25, 12, -78.25);
    expect(settledByNeighbours([jan, feb, mar]).size).toBe(0);
  });

  it('does not excuse rows that all point the wrong way', () => {
    const jan = part('jan', '2031-01-01', '2031-01-31', 40, 250.5, 210.5);
    // Balances read right (250.50 -> 90.25), every charge read as a payment and the reverse.
    const feb = part('feb', '2031-02-01', '2031-02-28', 250.5, 90.25, 160.25);
    const mar = part('mar', '2031-03-01', '2031-03-31', 90.25, 12, -78.25);
    expect(settledByNeighbours([jan, feb, mar]).size).toBe(0);
  });

  it('does not excuse one row pointing the wrong way that looks like a wrong sign', () => {
    // Really 100 -> 50: payment of 100, charge of 50. The charge was read as a payment,
    // so the rows fit a closing balance of -50. The statement after says 50.
    const feb = part('feb', '2031-02-01', '2031-02-28', 100, 50, -150);
    const jan = part('jan', '2031-01-01', '2031-01-31', 0, 100, 100);
    const mar = part('mar', '2031-03-01', '2031-03-31', 50, 80, 30);
    expect(settledByNeighbours([jan, feb, mar]).size).toBe(0);
    expect(settledByNeighbours([jan, feb]).size).toBe(0);
  });

  it('needs both balances and treats a statement that starts on the day the last one ended as next to it', () => {
    const jan = part('jan', '2031-01-01', '2031-02-01', 40, 250.5, 210.5);
    const feb = part('feb', '2031-02-01', '2031-02-28', 90.25, 250.5, -160.25);
    expect(settledByNeighbours([jan, feb]).has('feb')).toBe(true);
    expect(settledByNeighbours([jan, { ...feb, opening: null }]).size).toBe(0);
  });
});
