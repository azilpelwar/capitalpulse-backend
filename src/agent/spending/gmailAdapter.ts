/**
 * Fetch RBC / MBNA card-alert emails from Gmail for emailSync.
 *
 * Off unless SPENDING_EMAIL_SYNC_ENABLED === 'true'. Uses the existing Gmail
 * connection (gmail_connections + GmailService token refresh); it never
 * creates connections, and Gmail OAuth for new connections stays paused.
 *
 * Query: `from:(rbc.com OR mbna.ca) newer_than:Nd`, includeSpamTrash true
 * (bank alerts are sometimes filtered to spam). The query is only a coarse
 * filter; emailParsers re-checks the sender domain and the subject.
 */
import path from 'node:path';
import { MAX_BODY_CHARS, type EmailMessage } from './emailParsers.js';

export function isSpendingEmailSyncEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SPENDING_EMAIL_SYNC_ENABLED === 'true';
}

export function buildCardAlertQuery(daysBack: number): string {
  const days = Number.isFinite(daysBack) ? Math.min(Math.max(Math.floor(daysBack), 1), 90) : 7;
  return `from:(rbc.com OR mbna.ca) newer_than:${days}d`;
}

type GmailHeader = { name?: string | null; value?: string | null };
type GmailPart = {
  mimeType?: string | null;
  body?: { data?: string | null } | null;
  parts?: GmailPart[] | null;
  headers?: GmailHeader[] | null;
};

/** The slice of googleapis' gmail_v1.Gmail we use. */
export type GmailLike = {
  users: {
    messages: {
      list: (params: {
        userId: string;
        q: string;
        includeSpamTrash: boolean;
        maxResults: number;
        pageToken?: string;
      }) => Promise<{
        data: { messages?: Array<{ id?: string | null }> | null; nextPageToken?: string | null };
      }>;
      get: (params: { userId: string; id: string; format: 'full' }) => Promise<{
        data: { id?: string | null; payload?: GmailPart | null };
      }>;
    };
  };
};

function decodeBase64Url(data: string | null | undefined): string {
  if (!data) return '';
  try {
    return Buffer.from(data, 'base64url').toString('utf8');
  } catch {
    return '';
  }
}

/** Walk MIME parts; prefer text/plain, fall back to text/html. */
export function extractBody(payload: GmailPart | null | undefined): string {
  let plain = '';
  let html = '';
  const stack: GmailPart[] = payload ? [payload] : [];
  let visited = 0;
  while (stack.length > 0 && visited < 50) {
    const part = stack.pop()!;
    visited += 1;
    const mime = (part.mimeType ?? '').toLowerCase();
    if (mime === 'text/plain' && !plain) plain = decodeBase64Url(part.body?.data);
    else if (mime === 'text/html' && !html) html = decodeBase64Url(part.body?.data);
    else if (!part.parts && part.body?.data && !plain) plain = decodeBase64Url(part.body.data);
    for (const child of part.parts ?? []) stack.push(child);
  }
  return (plain || html).slice(0, MAX_BODY_CHARS);
}

export async function fetchCardAlertEmails(
  gmail: GmailLike,
  daysBack = 7,
  maxMessages = 200,
): Promise<EmailMessage[]> {
  const q = buildCardAlertQuery(daysBack);
  const ids: string[] = [];
  let pageToken: string | undefined;
  do {
    const params: Parameters<GmailLike['users']['messages']['list']>[0] = {
      userId: 'me',
      q,
      includeSpamTrash: true,
      maxResults: 100,
    };
    if (pageToken) params.pageToken = pageToken;
    const res = await gmail.users.messages.list(params);
    for (const m of res.data.messages ?? []) if (m.id) ids.push(m.id);
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken && ids.length < maxMessages);

  const out: EmailMessage[] = [];
  for (const id of ids.slice(0, maxMessages)) {
    const res = await gmail.users.messages.get({ userId: 'me', id, format: 'full' });
    const headers = res.data.payload?.headers ?? [];
    const header = (name: string) =>
      headers.find((h) => (h.name ?? '').toLowerCase() === name)?.value ?? '';
    out.push({
      id: res.data.id ?? id,
      from: header('from').slice(0, 500),
      subject: header('subject').slice(0, 500),
      date: header('date').slice(0, 100),
      body: extractBody(res.data.payload),
    });
  }
  return out;
}

type GmailServiceCtor = new () => { getAuthenticatedClient: (userId: string) => Promise<unknown> };

/**
 * Load the legacy JS GmailService. Compiled code lives in dist/spending and
 * the JS in src/functions; under ts-jest this file runs from src/agent.
 */
function loadGmailService(): GmailServiceCtor {
  const candidates = [
    path.join(__dirname, '..', '..', 'src', 'functions', 'gmail-auth', 'gmailService.js'),
    path.join(__dirname, '..', '..', 'functions', 'gmail-auth', 'gmailService.js'),
  ];
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      return require(candidate) as GmailServiceCtor;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('GmailService not found');
}

/** Authenticated Gmail client for a user with an existing connection. */
export async function getGmailClientForUser(userId: string): Promise<GmailLike> {
  const GmailService = loadGmailService();
  const service = new GmailService();
  return (await service.getAuthenticatedClient(userId)) as GmailLike;
}
