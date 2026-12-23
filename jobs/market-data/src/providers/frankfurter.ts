import { eachDate, monthSlices } from '../dates.js';
import { parseFrankfurter } from '../parse/frankfurter.js';
import { fetchBuffer } from '../retry.js';
import type { FxObservation } from '../types.js';

/** Always fetched, so the display currencies work before anything is held. */
export const BASE_QUOTES = ['CAD', 'INR', 'EUR', 'GBP'] as const;

/** The base quotes plus every currency the app holds money in (three-letter codes, not USD). */
export function fxQuotes(held: readonly string[]): string[] {
  const quotes = new Set<string>(BASE_QUOTES);
  for (const value of held) {
    const code = String(value ?? '').trim().toUpperCase();
    if (/^[A-Z]{3}$/.test(code) && code !== 'USD') {
      quotes.add(code);
    }
  }
  return [...quotes].sort();
}

async function fetchRange(from: string, to: string, quotes: readonly string[]): Promise<{ status: number; rows: FxObservation[] }> {
  const url = `https://api.frankfurter.dev/v2/rates?base=USD&quotes=${quotes.join(',')}&from=${from}&to=${to}`;
  const response = await fetchBuffer(url, {}, { retries: 2, provider: 'frankfurter', target: `${from}:${to}` });
  if (response.status !== 200) {
    return { status: response.status, rows: [] };
  }
  return { status: 200, rows: parseFrankfurter(JSON.parse(response.body.toString('utf8')) as unknown) };
}

export async function fetchFrankfurter(
  from: string,
  to: string,
  onCall: () => void,
  quotes: readonly string[] = BASE_QUOTES,
): Promise<FxObservation[]> {
  onCall();
  const first = await fetchRange(from, to, quotes);
  if (first.status === 200) {
    return first.rows;
  }
  const span = eachDate(from, to).length;
  if (first.status !== 400 || span <= 31) {
    throw new Error(`frankfurter http ${first.status}`);
  }
  const rows: FxObservation[] = [];
  for (const slice of monthSlices(from, to)) {
    onCall();
    const part = await fetchRange(slice.from, slice.to, quotes);
    if (part.status !== 200) {
      throw new Error(`frankfurter http ${part.status}`);
    }
    rows.push(...part.rows);
  }
  return rows;
}
