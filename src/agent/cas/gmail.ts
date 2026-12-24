/**
 * Import CAS statements from the user's connected Gmail (gmail.readonly).
 *
 * Senders (docs/INDIA_CAS.md):
 *   depository  eCAS@cdslstatement.com (seen in a real inbox, Dec 2026)
 *               NSDL-CAS@nsdl.co.in (reported publicly; not yet seen in a real inbox)
 *   rta         donotreply@camsonline.com, samfs@kfintech.com, only with
 *               "Consolidated Account Statement" in the subject (they send
 *               other mailbacks too)
 *   CAS_EXTRA_SENDERS="addr:depository,addr:rta" adds more without a deploy of code.
 *
 * Statements for another PAN in the same inbox (an HUF, a spouse) do not open
 * with this user's PAN and are recorded as 'not_mine' and never retried.
 *
 * The PDF is read from Gmail, parsed in memory by the casParser Lambda and
 * never stored. No model reads any email or attachment.
 */
import { withTransaction, type SpendingPool } from '../spending/db.js';
import { createGmailApi, type GmailApi } from '../spending/gmail/api.js';
import { senderAddress } from '../spending/gmail/banks.js';
import { header, type GmailMessage, type GmailMessagePart } from '../spending/gmail/mime.js';
import { accessTokenFor, type GmailConnectionRow, type GmailSyncDeps } from '../spending/gmail/sync.js';
import { rebuildCasHoldings } from './apply.js';
import { settleFolios } from './folios.js';
import { loadIdentity, passwordCandidates, type IndiaIdentity } from './identity.js';
import type { CasParser } from './parserClient.js';
import { MAX_CAS_PDF_BYTES, processCasPdf, type ImportStatus } from './process.js';
import { saveTotalCheck } from './totals.js';
import type { CasSource } from './types.js';

export const CAS_SENDERS: Readonly<Record<string, Exclude<CasSource, 'upload'>>> = {
  'ecas@cdslstatement.com': 'depository',
  'nsdl-cas@nsdl.co.in': 'depository',
  'donotreply@camsonline.com': 'rta',
  'samfs@kfintech.com': 'rta',
};

export function casImportEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CAS_IMPORT_ENABLED === 'true';
}

export function casSenders(env: NodeJS.ProcessEnv = process.env): Record<string, Exclude<CasSource, 'upload'>> {
  const out: Record<string, Exclude<CasSource, 'upload'>> = { ...CAS_SENDERS };
  for (const entry of (env.CAS_EXTRA_SENDERS ?? '').split(',')) {
    const [addr, kind] = entry.trim().toLowerCase().split(':');
    if (addr && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr) && (kind === 'depository' || kind === 'rta')) out[addr] = kind;
  }
  return out;
}

export function buildCasQuery(senders: Record<string, string>, opts: { newerThanDays?: number } = {}): string {
  const dep = Object.entries(senders).filter(([, k]) => k === 'depository').map(([a]) => `from:${a}`);
  const rta = Object.entries(senders).filter(([, k]) => k === 'rta').map(([a]) => `from:${a}`);
  const parts = [...dep];
  if (rta.length) parts.push(`((${rta.join(' OR ')}) subject:"Consolidated Account Statement")`);
  const since = opts.newerThanDays ? ` newer_than:${opts.newerThanDays}d` : '';
  return `(${parts.join(' OR ')}) has:attachment${since}`;
}

type PdfRef = { attachmentId: string | null; data: string | null; fileName: string };

/** First PDF attachment in a message (CAS mails carry exactly one). */
export function findPdf(part: GmailMessagePart | undefined): PdfRef | null {
  if (!part) return null;
  const fileName = (part as { filename?: string }).filename ?? '';
  const type = (part.mimeType ?? '').toLowerCase();
  const isPdf = type === 'application/pdf' || (type === 'application/octet-stream' && /\.pdf$/i.test(fileName)) || /\.pdf$/i.test(fileName);
  if (isPdf && (part.body?.attachmentId || part.body?.data)) {
    return { attachmentId: part.body?.attachmentId ?? null, data: part.body?.attachmentId ? null : part.body?.data ?? null, fileName: fileName.slice(0, 200) };
  }
  for (const child of part.parts ?? []) {
    const found = findPdf(child);
    if (found) return found;
  }
  return null;
}

export type CasGmailDeps = GmailSyncDeps & {
  parser: CasParser;
  /** Stop starting new statements after this many in one run. */
  maxPerRun?: number;
};

export type CasGmailResult = { looked: number; imported: number; notMine: number; failed: number; backfillDone: boolean };

async function importMessage(
  pool: SpendingPool,
  api: GmailApi,
  deps: CasGmailDeps,
  identity: NonNullable<Awaited<ReturnType<typeof loadIdentity>>>,
  senders: Record<string, Exclude<CasSource, 'upload'>>,
  id: string,
  today: string,
): Promise<ImportStatus | 'skipped'> {
  const message: GmailMessage = await api.getMessage(id);
  const sender = senderAddress(header(message.payload, 'From')) ?? '';
  const source = senders[sender];
  const internal = Number(message.internalDate);
  const inserted = await pool.query(
    `INSERT INTO cas_imports (user_id, source, gmail_message_id, sender, received_at, status)
     VALUES ($1, 'gmail', $2, $3, CASE WHEN $4::double precision IS NULL THEN NULL ELSE to_timestamp($4 / 1000.0) END, 'running')
     ON CONFLICT (user_id, gmail_message_id) WHERE gmail_message_id IS NOT NULL DO NOTHING
     RETURNING id::text AS id`,
    [identity.userId, id, sender.slice(0, 254), Number.isFinite(internal) && internal > 0 ? internal : null],
  );
  const importId = (inserted.rows[0] as { id: string } | undefined)?.id;
  if (!importId) return 'skipped';

  const pdfRef = source ? findPdf(message.payload) : null;
  if (!source || !pdfRef) {
    await pool.query(`UPDATE cas_imports SET status = 'not_cas', error_code = 'NO_PDF', updated_at = now() WHERE id = $1::uuid`, [importId]);
    return 'not_cas';
  }
  await pool.query(`UPDATE cas_imports SET file_name = $2 WHERE id = $1::uuid`, [importId, pdfRef.fileName || null]);
  const data = pdfRef.data ?? (pdfRef.attachmentId ? (await api.getAttachment(id, pdfRef.attachmentId)).data : '');
  const pdf = Buffer.from(data, 'base64url');
  if (pdf.length > MAX_CAS_PDF_BYTES) {
    await pool.query(`UPDATE cas_imports SET status = 'failed', error_code = 'TOO_LARGE', updated_at = now() WHERE id = $1::uuid`, [importId]);
    return 'failed';
  }
  return processCasPdf(pool, deps.parser, { importId, identity, pdf, source, today });
}

/**
 * The newest depository statement decides which older folios were redeemed,
 * so its totals must be checked. One imported before that check existed is
 * read from Gmail once more, for the check only.
 */
async function recheckNewest(pool: SpendingPool, api: GmailApi, parser: CasParser, identity: IndiaIdentity): Promise<void> {
  const r = await pool.query(
    `SELECT id::text AS id, gmail_message_id, total_check IS NOT NULL AS checked
       FROM cas_imports
      WHERE user_id = $1 AND status IN ('imported', 'history') AND cas_type IS NULL AND issuer IS NOT NULL AND period_to IS NOT NULL
      ORDER BY period_to DESC, created_at DESC LIMIT 1`,
    [identity.userId],
  );
  const row = r.rows[0] as { id: string; gmail_message_id: string | null; checked: boolean } | undefined;
  if (!row || row.checked || !row.gmail_message_id) return;
  const pdfRef = findPdf((await api.getMessage(row.gmail_message_id)).payload);
  if (!pdfRef) return;
  const data = pdfRef.data ?? (pdfRef.attachmentId ? (await api.getAttachment(row.gmail_message_id, pdfRef.attachmentId)).data : '');
  const result = await parser({
    pdf: Buffer.from(data, 'base64url'),
    passwords: passwordCandidates(identity, 'depository').map((c) => c.value),
    pan: identity.pan,
  });
  if (result.ok) await saveTotalCheck(pool, row.id, result);
}

/** Import new CAS emails for one Gmail connection. Never throws for one bad message. */
export async function syncCasGmail(
  pool: SpendingPool,
  conn: GmailConnectionRow,
  deps: CasGmailDeps,
): Promise<CasGmailResult> {
  const now = deps.now ?? Date.now;
  const deadline = deps.deadline ?? now() + 200_000;
  const maxPerRun = deps.maxPerRun ?? 12;
  const out: CasGmailResult = { looked: 0, imported: 0, notMine: 0, failed: 0, backfillDone: false };

  const identity = await loadIdentity(pool, conn.userId);
  if (!identity) return out;

  const api = deps.api ?? createGmailApi(deps.fetch ?? fetch, await accessTokenFor(pool, conn, deps));
  try {
    await recheckNewest(pool, api, deps.parser, identity);
  } catch (error) {
    console.error('cas total check failed', { name: (error as Error)?.name });
  }
  // Folio rows stored before a rule changed are settled even when no new statement arrives.
  await withTransaction(pool, async (tx) => {
    if ((await settleFolios(tx, conn.userId)) > 0) await rebuildCasHoldings(tx, conn.userId);
  });

  const senders = casSenders();
  const q = buildCasQuery(senders, identity.gmailBackfillDone ? { newerThanDays: 45 } : {});
  const today = new Date(now()).toISOString().slice(0, 10);

  let pageToken: string | null = null;
  let complete = false;
  outer: for (let page = 0; page < 20; page += 1) {
    const res = await api.listMessages({ q, pageToken, maxResults: 100 });
    const known = res.ids.length
      ? new Set(
          (
            await pool.query(
              `SELECT gmail_message_id FROM cas_imports WHERE user_id = $1 AND gmail_message_id = ANY($2::text[])`,
              [conn.userId, res.ids],
            )
          ).rows.map((r) => String((r as { gmail_message_id: string }).gmail_message_id)),
        )
      : new Set<string>();
    for (const id of res.ids) {
      if (known.has(id)) continue;
      if (out.looked >= maxPerRun || now() > deadline - 45_000) break outer;
      out.looked += 1;
      try {
        const status = await importMessage(pool, api, deps, identity, senders, id, today);
        if (status === 'imported' || status === 'history') out.imported += 1;
        if (status === 'not_mine') out.notMine += 1;
        if (status === 'failed') out.failed += 1;
      } catch (error) {
        out.failed += 1;
        console.error('cas gmail import failed', { name: (error as Error)?.name });
        await pool.query(
          `UPDATE cas_imports SET status = 'failed', error_code = 'IMPORT_FAILED', updated_at = now()
            WHERE user_id = $1 AND gmail_message_id = $2 AND status = 'running'`,
          [conn.userId, id],
        );
      }
    }
    pageToken = res.nextPageToken;
    if (!pageToken) {
      complete = true;
      break;
    }
  }

  if (complete && !identity.gmailBackfillDone) {
    await pool.query(`UPDATE india_identities SET gmail_backfill_done = true, updated_at = now() WHERE user_id = $1`, [conn.userId]);
    out.backfillDone = true;
  }
  return out;
}
