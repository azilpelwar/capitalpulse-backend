import type { LogoOptions } from './logos/run.js';
import type { ClassifyOptions, FetchSourcesOptions } from './sectors/types.js';
import type { SnapshotOptions } from './snapshot/run.js';
import type { Market, RunOptions } from './types.js';

const USAGE =
  'usage: sync | backfill --days N [--market IN|US|CA] [--symbols A,B] [--fx-only] [--prices-only] [--dry-run] | portfolio-snapshot [--force] [--dry-run] | fetch-sources [--dry-run] [--source tmx|tmx_etp --file <path>] | classify [--dry-run] [--mode all|unclassified] | logos [--dry-run] [--limit N]';

export type ParsedArgs =
  | { ok: true; command: 'sync' | 'backfill'; options: RunOptions }
  | { ok: true; command: 'portfolio-snapshot'; options: SnapshotOptions }
  | { ok: true; command: 'fetch-sources'; options: FetchSourcesOptions }
  | { ok: true; command: 'classify'; options: ClassifyOptions }
  | { ok: true; command: 'logos'; options: LogoOptions }
  | { ok: false; message: string };

function isMarket(value: string): value is Market {
  return value === 'IN' || value === 'US' || value === 'CA';
}

export function parseArgs(argv: string[]): ParsedArgs {
  const [command, ...rest] = argv;
  if (command === 'portfolio-snapshot') {
    return parseSnapshot(rest);
  }
  if (command === 'fetch-sources') {
    return parseFetchSources(rest);
  }
  if (command === 'classify') {
    return parseClassify(rest);
  }
  if (command === 'logos') {
    return parseLogos(rest);
  }
  if (command !== 'sync' && command !== 'backfill') {
    return { ok: false, message: USAGE };
  }

  const options: RunOptions = { fxOnly: false, pricesOnly: false, dryRun: false };
  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i];
    switch (flag) {
      case '--days': {
        const raw = rest[i + 1];
        i += 1;
        const days = Number(raw);
        if (!raw || !Number.isInteger(days) || days <= 0) {
          return { ok: false, message: '--days requires a positive integer' };
        }
        options.days = days;
        break;
      }
      case '--market': {
        const raw = rest[i + 1];
        i += 1;
        if (!raw || !isMarket(raw)) {
          return { ok: false, message: '--market must be IN, US, or CA' };
        }
        options.market = raw;
        break;
      }
      case '--symbols': {
        const raw = rest[i + 1];
        i += 1;
        if (!raw) {
          return { ok: false, message: '--symbols requires a comma-separated list' };
        }
        options.symbols = raw.split(',').map((symbol) => symbol.trim().toUpperCase()).filter(Boolean);
        break;
      }
      case '--fx-only':
        options.fxOnly = true;
        break;
      case '--prices-only':
        options.pricesOnly = true;
        break;
      case '--dry-run':
        options.dryRun = true;
        break;
      default:
        return { ok: false, message: `unknown argument ${flag ?? ''}` };
    }
  }

  if (command === 'backfill' && options.days == null) {
    return { ok: false, message: 'backfill requires --days' };
  }
  if (options.fxOnly && options.pricesOnly) {
    return { ok: false, message: '--fx-only and --prices-only cannot be combined' };
  }
  return { ok: true, command, options };
}

function parseSnapshot(rest: string[]): ParsedArgs {
  const options: SnapshotOptions = { force: false, dryRun: false };
  for (const flag of rest) {
    switch (flag) {
      case '--force':
        options.force = true;
        break;
      case '--dry-run':
        options.dryRun = true;
        break;
      default:
        return { ok: false, message: `unknown argument ${flag}` };
    }
  }
  return { ok: true, command: 'portfolio-snapshot', options };
}

function parseFetchSources(rest: string[]): ParsedArgs {
  const options: FetchSourcesOptions = { dryRun: false };
  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i];
    switch (flag) {
      case '--dry-run':
        options.dryRun = true;
        break;
      case '--source': {
        const raw = rest[i + 1];
        i += 1;
        if (raw !== 'tmx' && raw !== 'tmx_etp') {
          return { ok: false, message: '--source must be tmx or tmx_etp (with --file)' };
        }
        options.source = raw;
        break;
      }
      case '--file': {
        const raw = rest[i + 1];
        i += 1;
        if (!raw) {
          return { ok: false, message: '--file requires a path' };
        }
        options.filePath = raw;
        break;
      }
      default:
        return { ok: false, message: `unknown argument ${flag ?? ''}` };
    }
  }
  if (options.filePath && options.source !== 'tmx' && options.source !== 'tmx_etp') {
    return { ok: false, message: '--file requires --source tmx or --source tmx_etp' };
  }
  if (options.source && !options.filePath) {
    return { ok: false, message: '--source requires --file <path>' };
  }
  return { ok: true, command: 'fetch-sources', options };
}

/**
 * Sector classify CLI — reads S3 snapshots only (never live HTTP).
 * Named separately from snapshot/classify.ts (price-status classification).
 */
function parseClassify(rest: string[]): ParsedArgs {
  const options: ClassifyOptions = { dryRun: false, mode: 'all' };
  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i];
    switch (flag) {
      case '--dry-run':
        options.dryRun = true;
        break;
      case '--mode': {
        const raw = rest[i + 1];
        i += 1;
        if (raw !== 'all' && raw !== 'unclassified') {
          return { ok: false, message: '--mode must be all or unclassified' };
        }
        options.mode = raw;
        break;
      }
      case '--unclassified-only':
        options.mode = 'unclassified';
        break;
      default:
        return { ok: false, message: `unknown argument ${flag ?? ''}` };
    }
  }
  return { ok: true, command: 'classify', options };
}

function parseLogos(rest: string[]): ParsedArgs {
  const options: LogoOptions = { dryRun: false };
  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i];
    switch (flag) {
      case '--dry-run':
        options.dryRun = true;
        break;
      case '--limit': {
        const raw = rest[i + 1];
        i += 1;
        const limit = Number(raw);
        if (!raw || !Number.isInteger(limit) || limit <= 0) {
          return { ok: false, message: '--limit requires a positive integer' };
        }
        options.limit = limit;
        break;
      }
      default:
        return { ok: false, message: `unknown argument ${flag ?? ''}` };
    }
  }
  return { ok: true, command: 'logos', options };
}
