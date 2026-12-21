/**
 * Turn a Gmail API message (format=full) into plain text for the parsers.
 *
 * Bank alerts are often HTML-only (RBC sends no text/plain part), so HTML is
 * reduced to text: style/script/head and comments dropped, block tags become
 * line breaks, entities decoded, whitespace collapsed per line.
 */

export type GmailHeader = { name: string; value: string };

export type GmailMessagePart = {
  mimeType?: string;
  headers?: GmailHeader[];
  body?: { data?: string; size?: number; attachmentId?: string };
  parts?: GmailMessagePart[];
};

export type GmailMessage = {
  id: string;
  threadId?: string;
  labelIds?: string[];
  internalDate?: string;
  snippet?: string;
  payload?: GmailMessagePart;
};

export type ExtractedEmail = {
  id: string;
  from: string;
  subject: string;
  /** Milliseconds since epoch (Gmail internalDate), or null. */
  receivedAt: number | null;
  text: string;
};

const MAX_TEXT = 20_000;

export function header(part: GmailMessagePart | undefined, name: string): string {
  const target = name.toLowerCase();
  return part?.headers?.find((h) => h.name.toLowerCase() === target)?.value ?? '';
}

/** Gmail uses base64url without padding. */
export function decodeBase64Url(data: string): string {
  return Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  rsquo: "'",
  lsquo: "'",
  rdquo: '"',
  ldquo: '"',
  ndash: '-',
  mdash: '-',
  hellip: '...',
  reg: '(R)',
  copy: '(c)',
  trade: '(TM)',
  zwnj: '',
  zwj: '',
  shy: '',
  rupee: '₹',
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, ent: string) => {
    if (ent[0] === '#') {
      const code = ent[1] === 'x' || ent[1] === 'X' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return '';
      // Non-breaking hyphen, figure space, combining grapheme joiner etc. -> plain forms.
      if (code === 0x2011) return '-';
      if (code === 0x2007 || code === 0xa0) return ' ';
      if (code === 0x34f) return '';
      return String.fromCodePoint(code);
    }
    const named = NAMED_ENTITIES[ent.toLowerCase()];
    return named ?? match;
  });
}

/** Strip an HTML document to readable text, one block per line. */
export function htmlToText(html: string): string {
  let s = html;
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<(style|script|head|title)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(p|div|tr|td|th|li|h[1-6]|table)\s*>/gi, '\n');
  s = s.replace(/<[^>]+>/g, ' ');
  return normalizeText(decodeEntities(s));
}

/** Collapse spaces within lines, drop empty lines and invisible padding characters. */
export function normalizeText(s: string): string {
  return s
    .replace(/[\u034f\u200b-\u200d\u2060\ufeff\u00ad]/g, '')
    .replace(/[\u00a0\u2007\u202f]/g, ' ')
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n');
}

function collect(part: GmailMessagePart | undefined, out: { plain: string[]; html: string[] }): void {
  if (!part) return;
  const type = (part.mimeType ?? '').toLowerCase();
  if (part.body?.data && !part.body.attachmentId) {
    if (type === 'text/plain') out.plain.push(decodeBase64Url(part.body.data));
    else if (type === 'text/html') out.html.push(decodeBase64Url(part.body.data));
  }
  for (const child of part.parts ?? []) collect(child, out);
}

/**
 * Body text of a message. HTML is preferred when present, because some banks
 * put placeholder text in text/plain; text/plain is the fallback.
 */
export function messageText(message: GmailMessage): string {
  const out = { plain: [] as string[], html: [] as string[] };
  collect(message.payload, out);
  const text =
    out.html.length > 0
      ? htmlToText(out.html.join('\n'))
      : normalizeText(decodeEntities(out.plain.join('\n')));
  return text.slice(0, MAX_TEXT);
}

export function extractEmail(message: GmailMessage): ExtractedEmail {
  const internal = Number(message.internalDate);
  return {
    id: message.id,
    from: header(message.payload, 'From'),
    subject: decodeEntities(header(message.payload, 'Subject')).slice(0, 300),
    receivedAt: Number.isFinite(internal) && internal > 0 ? internal : null,
    text: messageText(message),
  };
}
