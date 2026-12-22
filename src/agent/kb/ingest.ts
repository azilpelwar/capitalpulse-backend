/**
 * Help-library ingest: makes kb_documents / kb_chunks match the kb/ folder.
 *
 * Safe to run at any time. An article is embedded again only when its text
 * changed (content_hash), and an article whose file is gone is removed, so the
 * chat can't quote help that no longer exists. Runs after each deploy and once
 * a day (handlers/kbSync.ts), or by hand with `yarn kb:ingest`.
 */
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { isFeatureKey, type FeatureKey } from '../features.js';
import { withTransaction, type SpendingPool } from '../spending/db.js';
import { EMBEDDING_DIMS, EMBEDDING_MODEL_ID, getEmbedder, vectorLiteral, type Embedder } from './embed.js';

const CHUNK_CHARS = 2000;
/** Bump when chunking or the embedded text changes, so every article is embedded again. */
const FORMAT_VERSION = 'v2';
const INGEST_LOCK_KEY = 733028;

export const KB_STATUSES = ['supported', 'partial', 'unsupported', 'reference'] as const;
export type KbStatus = (typeof KB_STATUSES)[number];

export type KbArticle = {
  slug: string;
  title: string;
  status: KbStatus;
  /** Optional feature this article is about; the chat says when it is off. */
  feature: FeatureKey | null;
  /** Source files whose behaviour the article describes. */
  covers: string[];
  chunks: string[];
};

function splitFrontMatter(markdown: string): { meta: Map<string, string>; body: string } {
  const text = markdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  const meta = new Map<string, string>();
  if (!match) return { meta, body: text };
  for (const line of match[1]!.split('\n')) {
    const colon = line.indexOf(':');
    if (colon > 0) meta.set(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }
  return { meta, body: text.slice(match[0].length) };
}

/** One chunk per `## ` section; a long section is split on blank lines. */
function chunkBody(body: string): string[] {
  const chunks: string[] = [];
  for (const section of body.split(/\n(?=## )/)) {
    const heading = /^## .*/.exec(section.trim())?.[0] ?? '';
    let current = '';
    for (const part of section.trim().split(/\n\n+/)) {
      if (current && `${current}\n\n${part}`.length > CHUNK_CHARS) {
        chunks.push(current);
        current = heading ? `${heading}\n\n${part}` : part;
      } else {
        current = current ? `${current}\n\n${part}` : part;
      }
    }
    if (current) chunks.push(current);
  }
  return chunks;
}

export function parseKbMarkdown(slug: string, markdown: string): KbArticle {
  const { meta, body: raw } = splitFrontMatter(markdown);
  const lines = raw.split('\n');
  const title = lines.find((line) => line.startsWith('# '))?.slice(2).trim() || slug;
  const body = lines
    .filter((line) => !line.startsWith('# ') && !line.startsWith('> Draft'))
    .join('\n')
    .trim();

  const status = (meta.get('status') ?? 'reference') as KbStatus;
  if (!KB_STATUSES.includes(status)) throw new Error(`kb/${slug}.md: unknown status "${status}"`);
  const feature = meta.get('feature') ?? null;
  if (feature !== null && !isFeatureKey(feature)) {
    throw new Error(`kb/${slug}.md: unknown feature "${feature}"`);
  }
  const covers = (meta.get('covers') ?? '')
    .replace(/^\[|\]$/g, '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  const chunks = chunkBody(body);
  return { slug, title, status, feature, covers, chunks: chunks.length > 0 ? chunks : [title] };
}

/** Every article in `dir`, sorted by slug. */
export async function readKbArticles(dir: string): Promise<KbArticle[]> {
  const files = (await readdir(dir)).filter((name) => name.endsWith('.md')).sort();
  return Promise.all(
    files.map(async (file) =>
      parseKbMarkdown(file.replace(/\.md$/, ''), await readFile(path.join(dir, file), 'utf8')),
    ),
  );
}

function hashOf(article: KbArticle): string {
  const { title, status, feature, chunks } = article;
  return createHash('sha256')
    .update(JSON.stringify([FORMAT_VERSION, EMBEDDING_MODEL_ID, title, status, feature, chunks]))
    .digest('hex');
}

export type IngestResult = { documents: number; chunks: number; updated: number; removed: number };

export async function ingestKnowledge(
  db: SpendingPool,
  dir: string,
  embed: Embedder = getEmbedder(),
): Promise<IngestResult> {
  const articles = await readKbArticles(dir);
  // A packaging mistake must not empty the help library.
  if (articles.length === 0) throw new Error('No help articles found');

  const stored = await db.query(`SELECT slug, content_hash FROM kb_documents`);
  const hashes = new Map(
    (stored.rows as Array<{ slug: string; content_hash: string | null }>).map((row) => [row.slug, row.content_hash]),
  );

  let updated = 0;
  for (const article of articles) {
    const hash = hashOf(article);
    if (hashes.get(article.slug) === hash) continue;
    // Embed before the transaction: a model call must not hold a lock, and a
    // failed one leaves the old article in place.
    const vectors: string[] = [];
    for (const content of article.chunks) {
      const embedding = await embed(`${article.title}\n\n${content}`);
      if (embedding.length !== EMBEDDING_DIMS) throw new Error(`Bad embedding length for ${article.slug}`);
      vectors.push(vectorLiteral(embedding));
    }
    await withTransaction(db, async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock($1)`, [INGEST_LOCK_KEY]);
      const doc = await tx.query(
        `INSERT INTO kb_documents (slug, title, status, feature, content_hash)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (slug) DO UPDATE
           SET title = EXCLUDED.title, status = EXCLUDED.status, feature = EXCLUDED.feature,
               content_hash = EXCLUDED.content_hash, updated_at = now()
         RETURNING id::text AS id`,
        [article.slug, article.title, article.status, article.feature, hash],
      );
      const id = (doc.rows[0] as { id: string }).id;
      await tx.query(`DELETE FROM kb_chunks WHERE document_id = $1::uuid`, [id]);
      for (const [index, content] of article.chunks.entries()) {
        await tx.query(
          `INSERT INTO kb_chunks (document_id, chunk_index, content, embedding)
           VALUES ($1::uuid, $2, $3, $4::vector)`,
          [id, index, content, vectors[index]],
        );
      }
    });
    updated += 1;
  }

  const gone = await db.query(`DELETE FROM kb_documents WHERE slug <> ALL($1::text[]) RETURNING slug`, [
    articles.map((article) => article.slug),
  ]);
  return {
    documents: articles.length,
    chunks: articles.reduce((n, article) => n + article.chunks.length, 0),
    updated,
    removed: gone.rows.length,
  };
}
