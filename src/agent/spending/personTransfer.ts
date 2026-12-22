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
