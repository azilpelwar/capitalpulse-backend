/** Payments to people (Interac e-transfer, Zelle, UPI person-to-person...), read from the bank's text. */

const PERSON_TRANSFER = /\bE-?\s?TRANSFERS?\b|\bINTERAC\b.*\bTRANSFER|\b(ZELLE|VENMO|P2[AP])\b/i;
const CAME_BACK = /\b(CANCEL\w*|RECLAIM\w*|RETURN\w*|REVERS\w*|EXPIRED|DECLINED)\b/i;
/** Words around the name that say how it was sent, not to whom. */
const NOISE =
  /\b(INTERAC|E-?\s?TRANSFERS?|TRANSFERS?|TFR|TRF|SENT|SEND|RECEIVED|AUTO-?DEPOSIT|ONLINE|MOBILE|BANKING|PAYMENT|TO|FROM|REF|CANCEL\w*|RECLAIM\w*|RETURN\w*|REVERS\w*|EXPIRED|DECLINED|ZELLE|VENMO|P2[AP]|UPI|IMPS|NEFT)\b/gi;

export function isPersonTransfer(text: string): boolean {
  return PERSON_TRANSFER.test(text);
}

/** A sent transfer that was cancelled or not accepted: the money is back. */
export function isReturnedTransfer(text: string): boolean {
  return isPersonTransfer(text) && CAME_BACK.test(text);
}

/**
 * One stable name per person, without the reference code that changes on
 * every transfer: "E-TRANSFER SENT EXAMPLE PERSON K7Q2ZD" ->
 * "E-transfer EXAMPLE PERSON".
 */
export function personTransferName(text: string): string {
  const name = text
    .replace(NOISE, ' ')
    .split(/[^\p{L}\p{N}'.]+/u)
    .filter((w) => /\p{L}/u.test(w) && !/\p{N}/u.test(w))
    .join(' ')
    .trim();
  return `E-transfer ${name || '(no name)'}`.slice(0, 200);
}

const lastToken = (text: string) => text.trim().split(/\s+/).pop() ?? '';

/**
 * personTransferName over all of a user's transfers. A reference code made of
 * letters only looks like a last name, so one person would be two payees. When
 * the same person also has lines that end in a code with digits, a last word
 * as long as those codes is a code too.
 */
export function stablePeople(texts: readonly string[]): (text: string) => string {
  const codeLengths = new Map<string, Set<number>>();
  for (const text of texts) {
    if (!isPersonTransfer(text)) continue;
    const code = lastToken(text);
    if (!/\p{N}/u.test(code)) continue;
    const name = personTransferName(text);
    codeLengths.set(name, new Set([...(codeLengths.get(name) ?? []), code.length]));
  }
  return (text) => {
    const name = personTransferName(text);
    const code = lastToken(text);
    if (!/^\p{Lu}+$/u.test(code) || !name.endsWith(` ${code}`)) return name;
    const without = name.slice(0, -code.length - 1);
    return codeLengths.get(without)?.has(code.length) ? without : name;
  };
}

/** The payee a stored row is known by: its saved clean name, or the one its text gives. */
export function payeeOf(row: { merchant: string; description: string }): string {
  if (!isPersonTransfer(row.description) || row.merchant.startsWith('E-transfer ')) return row.merchant;
  return personTransferName(row.description);
}
