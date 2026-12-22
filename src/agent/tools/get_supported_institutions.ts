/**
 * get_supported_institutions — which banks, cards and brokers Add connection
 * offers and how each one connects. Reads the live `institutions` table, so a
 * bank added there is known to the chat with no deploy and no article change.
 */
import { z } from 'zod';
import { isFeatureOn } from '../features.js';
import { loadInstitutions, type Institution } from '../institutions/catalog.js';
import { hasParser } from '../spending/gmail/parsers.js';
import { TOOL_LABELS } from './labels.js';
import type { ToolContext, ToolDefinition } from './registry.js';
import { withReadOnlyTx } from './shared/readOnly.js';

/** More matches than this come back as names only. */
const DETAIL_CAP = 5;

export const getSupportedInstitutionsInput = z
  .object({
    /** Bank, card or broker name. Leave out for the whole list. */
    name: z.string().trim().min(1).max(80).optional(),
  })
  .strict();

export type GetSupportedInstitutionsInput = z.infer<typeof getSupportedInstitutionsInput>;

const KIND = { 'ca-banks': 'bank or card', 'in-banks': 'bank or card', brokers: 'broker' } as const;

const FIRST_CHOICE = {
  'plaid-investments': 'Plaid: sign in on the broker\'s own page. Brings holdings.',
  'plaid-spending': 'Plaid: sign in on the bank\'s own page. Brings card, chequing and savings transactions.',
  alerts: 'Not on Plaid. Import statements, and keep up with Gmail alerts or bank texts on an iPhone.',
  kite: "Zerodha's Kite sign-in. Brings stock and ETF holdings.",
} as const;

const words = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Whole-word match in either direction, so "td" finds TD but not "ltd". */
export function matchesInstitution(row: Institution, query: string): boolean {
  const wanted = ` ${words(query)} `;
  if (wanted.trim() === '') return false;
  return [row.name, ...row.aliases].some((label) => {
    const own = ` ${words(label)} `;
    return own.trim() !== '' && (own.includes(wanted) || wanted.includes(own));
  });
}

function detail(row: Institution) {
  const isBank = row.group !== 'brokers';
  const gmailOn = isFeatureOn('gmail_alerts');
  const phoneOn = isFeatureOn('iphone_capture');
  const otherWays: string[] = [];
  if (isBank) {
    otherWays.push('Statement import (CSV or PDF)');
    if (gmailOn) otherWays.push('Gmail alert emails');
    if (phoneOn) otherWays.push(row.group === 'in-banks' ? 'Bank texts on an iPhone' : 'Apple Pay taps on an iPhone');
  } else {
    if (row.fallback === 'questrade' && isFeatureOn('questrade')) otherWays.push("Questrade's own API token");
    if (row.method !== 'kite') otherWays.push('Add the holdings by hand on Holdings');
  }
  return {
    name: row.name,
    kind: KIND[row.group],
    country: row.country,
    firstChoice: FIRST_CHOICE[row.method],
    ...(row.method === 'alerts' ? {} : { otherWaysIfThatFails: otherWays }),
    ...(row.method === 'alerts' ? { availableWays: otherWays } : {}),
    ...(isBank
      ? {
          gmailAlerts: !gmailOn
            ? 'Connecting Gmail is not switched on right now'
            : hasParser(row.gmailParser)
              ? 'Read automatically'
              : row.gmailSenders.length > 0
                ? 'Collected for review; some layouts are read automatically'
                : 'The user first picks the alert sender with "Find in my Gmail"',
        }
      : {}),
    ...(row.hint ? { hint: row.hint } : {}),
    ...(row.statementSteps.length > 0 ? { statementDownloadSteps: row.statementSteps } : {}),
    ...(row.statementNote ? { statementNote: row.statementNote } : {}),
  };
}

const PLAID_NOTE =
  'Listed means Add connection offers it. A Plaid sign-in can still fail, because the bank and Plaid decide that.';

export async function getSupportedInstitutionsHandler(
  input: GetSupportedInstitutionsInput,
  ctx: ToolContext,
): Promise<unknown> {
  const rows = await withReadOnlyTx(ctx.db, (db) => loadInstitutions(db));
  if (input.name === undefined) {
    const names = (group: Institution['group']) => rows.filter((r) => r.group === group).map((r) => r.name);
    return {
      total: rows.length,
      canadianBanksAndCards: names('ca-banks'),
      indianBanks: names('in-banks'),
      brokers: names('brokers'),
      note: PLAID_NOTE,
    };
  }
  const found = rows.filter((row) => matchesInstitution(row, input.name!));
  if (found.length === 0) {
    return {
      found: false,
      message:
        'Not in the list. The user can still try "Not listed? Connect another bank or broker" in Add connection, import a statement for a bank or card, or add holdings by hand. Do not say it is supported.',
    };
  }
  return found.length > DETAIL_CAP
    ? { found: true, names: found.map((row) => row.name), message: 'Several match. Ask which one.' }
    : { found: true, institutions: found.map(detail), note: PLAID_NOTE };
}

export const getSupportedInstitutionsTool: ToolDefinition<typeof getSupportedInstitutionsInput> = {
  name: 'get_supported_institutions',
  label: TOOL_LABELS.get_supported_institutions,
  input: getSupportedInstitutionsInput,
  handler: getSupportedInstitutionsHandler,
};
