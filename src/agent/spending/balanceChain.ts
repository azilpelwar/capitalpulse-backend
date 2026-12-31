/**
 * Settles statements whose rows do not add up to the balances as they were
 * read, using the statements next to them.
 *
 * The rows of a statement are proven by `opening + movement = closing`. The
 * two balances come from the reader, which can put them the wrong way round
 * or give one the wrong sign. Then the check fails although no row is wrong.
 * A failed statement alone cannot tell a misread balance from a misread row:
 * swapped balances look exactly like every row pointing the wrong way.
 *
 * The statements around it can. A closing balance is the opening balance of
 * the statement that follows. So another reading of the two printed figures is
 * taken only when it adds up with the rows as read, no neighbour disagrees
 * with it, and a neighbour confirms a figure that the reading changed. A
 * statement with no settled neighbour stays unsettled.
 */

export type ChainPart = {
  id: string;
  from: string;
  to: string;
  check: string | null;
  /** Closing balance as read, minus the one the rows give. */
  difference: number | null;
  opening: number | null;
  closing: number | null;
};

const cents = (v: number) => Math.round(v * 100);
const day = (iso: string) => Math.round(Date.parse(`${iso}T00:00:00Z`) / 86_400_000);
/** One statement ends the day before the next starts, or on the same day. */
const follows = (earlierTo: string, laterFrom: string) => {
  const gap = day(laterFrom) - day(earlierTo);
  return gap === 0 || gap === 1;
};

/** The ids of the mismatched parts that their neighbours prove right. */
export function settledByNeighbours(parts: readonly ChainPart[]): Set<string> {
  const settled = new Map<string, { opening: number; closing: number }>();
  for (const p of parts) {
    if (p.check === 'match' && p.opening != null && p.closing != null) {
      settled.set(p.id, { opening: cents(p.opening), closing: cents(p.closing) });
    }
  }
  const open = parts.filter(
    (p) => p.check === 'mismatch' && p.opening != null && p.closing != null && p.difference != null,
  );
  const proven = new Set<string>();
  for (let changed = true; changed; ) {
    changed = false;
    for (const p of open) {
      if (proven.has(p.id)) continue;
      const [o, c] = [cents(p.opening!), cents(p.closing!)];
      // What the rows add to the balance, taken back out of the failed check.
      const movement = c - o - cents(p.difference!);
      const before = parts.filter((n) => n.id !== p.id && settled.has(n.id) && follows(n.to, p.from)).map((n) => settled.get(n.id)!.closing);
      const after = parts.filter((n) => n.id !== p.id && settled.has(n.id) && follows(p.to, n.from)).map((n) => settled.get(n.id)!.opening);
      if (before.length === 0 && after.length === 0) continue;
      const figures = [...new Set([o, -o, c, -c])];
      const reading = figures
        .flatMap((opening) => figures.map((closing) => ({ opening, closing })))
        .find(
          (r) =>
            r.opening + movement === r.closing &&
            before.every((b) => b === r.opening) &&
            after.every((a) => a === r.closing) &&
            ((r.opening !== o && before.length > 0) || (r.closing !== c && after.length > 0)),
        );
      if (!reading) continue;
      settled.set(p.id, reading);
      proven.add(p.id);
      changed = true;
    }
  }
  return proven;
}
