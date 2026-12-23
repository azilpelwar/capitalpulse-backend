/**
 * Reads AMFI's semicolon files (NAVAll.txt and the history download) by the
 * names in their header line, never by position: AMFI has added columns and
 * reordered them (Plan and Option in Dec 2026). A file without the columns
 * we need throws, so a new layout is a failed job, not a run that prices nothing.
 */
export type AmfiRow = {
  code: string;
  isins: string[];
  name: string | undefined;
  nav: number;
  date: string;
};

const ISIN_RE = /^IN[A-Z0-9]{9}[0-9]$/;

const COLUMNS = {
  code: /^scheme code$/i,
  isinGrowth: /^isin\b.*growth/i,
  isinReinvest: /^isin\b.*reinvest/i,
  name: /^scheme name$/i,
  plan: /^plan$/i,
  option: /^option$/i,
  nav: /^net asset value$/i,
  date: /^date$/i,
};
type Column = keyof typeof COLUMNS;
const REQUIRED: Column[] = ['code', 'isinGrowth', 'name', 'nav', 'date'];

function readHeader(line: string): Record<Column, number> {
  const names = line.split(';').map((c) => c.trim());
  const at = Object.fromEntries(
    Object.entries(COLUMNS).map(([key, re]) => [key, names.findIndex((n) => re.test(n))]),
  ) as Record<Column, number>;
  const missing = REQUIRED.filter((key) => at[key] < 0);
  if (missing.length > 0) throw new Error(`amfi file: no column for ${missing.join(', ')}`);
  return at;
}

/** Scheme name with the plan and option, when AMFI gives those in their own columns. */
function fullName(name: string, extras: string[]): string | undefined {
  let out = name;
  for (const extra of extras) {
    if (extra && extra !== '-' && !out.toLowerCase().includes(extra.toLowerCase())) out = out ? `${out} - ${extra}` : extra;
  }
  return out.slice(0, 255) || undefined;
}

/**
 * Calls `onRow` for each scheme with a NAV and `onHeading` for each line that
 * is not a table row (fund house and category headings). Schemes without a
 * NAV ("N.A.") or an ISIN ("-") are skipped.
 */
export function readAmfiFile(text: string, onRow: (row: AmfiRow) => void, onHeading: (line: string) => void = () => {}): void {
  let at: Record<Column, number> | null = null;
  for (const line of text.split(/\r?\n/)) {
    const cols = line.split(';').map((c) => c.trim());
    if (cols.length === 1) {
      if (cols[0]) onHeading(cols[0]);
      continue;
    }
    if (COLUMNS.code.test(cols[0])) {
      at = readHeader(line);
      continue;
    }
    if (!at) throw new Error('amfi file: no header line');
    const cell = (key: Column) => (at && at[key] >= 0 ? cols[at[key]] ?? '' : '');
    const nav = Number(cell('nav'));
    if (!/^\d+$/.test(cell('code')) || !Number.isFinite(nav) || nav <= 0) continue;
    const isins = [cell('isinGrowth'), cell('isinReinvest')].map((v) => v.toUpperCase()).filter((v) => ISIN_RE.test(v));
    if (isins.length === 0) continue;
    onRow({ code: cell('code'), isins, name: fullName(cell('name'), [cell('plan'), cell('option')]), nav, date: cell('date') });
  }
}
