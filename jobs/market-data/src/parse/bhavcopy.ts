import { parse } from 'csv-parse/sync';
import type { BhavRow } from '../types.js';

function num(value: string | undefined): number | null {
  if (value == null || value.trim() === '') {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function prefer(rows: BhavRow[]): BhavRow | null {
  if (rows.length === 0) {
    return null;
  }
  const eq = rows.find((row) => row.series === 'EQ');
  if (eq) {
    return eq;
  }
  const seriesA = rows.find((row) => row.series === 'A');
  return seriesA ?? rows[0] ?? null;
}

export function parseBhavcopyCsv(csvText: string): BhavRow[] {
  const records = parse(csvText, {
    columns: true,
    skip_empty_lines: true,
    relax_column_count: true,
    trim: true,
  }) as Record<string, string>[];

  const rows: BhavRow[] = [];
  for (const record of records) {
    const close = num(record.ClsPric);
    if (close == null || close <= 0) {
      continue;
    }
    rows.push({
      priceDate: (record.TradDt ?? '').slice(0, 10),
      isin: (record.ISIN ?? '').trim(),
      ticker: (record.TckrSymb ?? '').trim().toUpperCase(),
      series: (record.SctySrs ?? '').trim().toUpperCase(),
      ...(record.FinInstrmNm?.trim() ? { name: record.FinInstrmNm.trim().slice(0, 255) } : {}),
      open: num(record.OpnPric),
      high: num(record.HghPric),
      low: num(record.LwPric),
      close,
      prevClose: num(record.PrvsClsgPric),
      volume: num(record.TtlTradgVol),
    });
  }
  return rows;
}

export function matchBhavcopy(
  rows: BhavRow[],
  target: { isin: string | null; symbol: string },
): BhavRow | null {
  const symbol = target.symbol.toUpperCase();
  if (target.isin) {
    const byIsin = rows.filter((row) => row.isin === target.isin);
    const matched = prefer(byIsin);
    if (matched) {
      return matched;
    }
  }
  return prefer(rows.filter((row) => row.ticker === symbol));
}
