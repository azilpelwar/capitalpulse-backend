/**
 * Help library rules. The chat repeats these articles to users, so they must
 * be well formed, free of internals, and in step with the code they describe.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { deterministicEmbedding, EMBEDDING_DIMS } from '../../src/agent/kb/embed';
import { FEATURES } from '../../src/agent/features';
import { MAX_CUSTOM_CATEGORIES } from '../../src/agent/handlers/spendingCategories';
import { parseKbMarkdown } from '../../src/agent/kb/ingest';
import { MEMORY_MAX_PER_USER } from '../../src/agent/memory/policy';
import { MAX_STATEMENT_ROWS } from '../../src/agent/spending/statements';
import { SPENDING_CATEGORIES } from '../../src/agent/spending/categories';
import { MAX_ACTIVE_WIDGET_TOKENS } from '../../src/agent/spending/widgetTokens';

const ROOT = path.join(__dirname, '../..');
const KB = path.join(ROOT, 'kb');
const read = (file: string): string => readFileSync(path.join(ROOT, file), 'utf8');

const articles = readdirSync(KB)
  .filter((name) => name.endsWith('.md'))
  .map((name) => {
    const markdown = readFileSync(path.join(KB, name), 'utf8');
    return { name, markdown, ...parseKbMarkdown(name.replace(/\.md$/, ''), markdown) };
  });
const text = (slug: string): string => articles.find((a) => a.slug === slug)!.markdown;

const CORE_TITLES = [
  'TFSA',
  'RRSP',
  'FHSA',
  'NRE and NRO accounts',
  'How CapitalPulse computes net worth',
  'Profit and loss',
  'Day change',
  'FX conversion',
  'What CapitalPulse supports and does not support',
];

/** Things only the owner or a developer needs; none may reach a user through chat. */
const INTERNAL = [
  /\b[A-Z]{2,}(?:_[A-Z]+)+\b/, // env var names
  /\b(?:lambda|serverless|cloudwatch|postgres|bedrock|titan|dynamodb|eventbridge|migration|webhook|endpoint)\b/i,
  /\b(?:sql|jwt|oauth|ssm|iam)\b/i,
  /\b[a-z]+_[a-z]+(?:_[a-z]+)*\b/, // table and column names
  /\b(?:pull request|PR \d+|deploy)\b/i,
  /`/,
];

describe('help library', () => {
  it.each(articles.map((a) => [a.name, a] as const))('%s is well formed', (_name, article) => {
    expect(article.markdown).toMatch(/^---\nstatus: /);
    expect(article.markdown).toMatch(/\n# \S/);
    expect(article.chunks.every((chunk) => chunk.length > 0 && chunk.length <= 2100)).toBe(true);
    // Product articles name the code they describe; a moved or removed file fails here.
    if (article.status !== 'reference') expect(article.covers.length).toBeGreaterThan(0);
    for (const file of article.covers) expect([file, existsSync(path.join(ROOT, file))]).toEqual([file, true]);
  });

  it.each(articles.map((a) => [a.name, a] as const))('%s has no internals, amounts or limits', (_name, article) => {
    const body = `${article.title}\n${article.chunks.join('\n')}`;
    expect(body).not.toMatch(/\$\d/);
    expect(body.toLowerCase()).not.toContain('contribution limit');
    for (const pattern of INTERNAL) expect(body).not.toMatch(pattern);
  });

  it('has the core explainers with unique titles', () => {
    const titles = articles.map((a) => a.title);
    for (const title of CORE_TITLES) expect(titles).toContain(title);
    expect(new Set(titles).size).toBe(titles.length);
  });

  it('has exactly one article for each optional feature', () => {
    const named = articles.map((a) => a.feature).filter((f) => f !== null);
    expect(named.sort()).toEqual(Object.keys(FEATURES).sort());
  });

  it('rejects an unknown status or feature', () => {
    expect(() => parseKbMarkdown('x', '---\nstatus: maybe\n---\n# X\n\nY')).toThrow('unknown status');
    expect(() => parseKbMarkdown('x', '---\nstatus: supported\nfeature: nope\n---\n# X\n\nY')).toThrow('unknown feature');
  });

  it('splits on sections and repeats the heading when a section is long', () => {
    const long = Array.from({ length: 5 }, () => 'word '.repeat(120).trim()).join('\n\n');
    const { chunks } = parseKbMarkdown('x', `# X\n\nIntro\n\n## One\n\n${long}\n\n## Two\n\nEnd`);
    expect(chunks[0]).toBe('Intro');
    expect(chunks.filter((c) => c.startsWith('## One')).length).toBeGreaterThan(1);
    expect(chunks.at(-1)).toBe('## Two\n\nEnd');
  });
});

/** Facts quoted in articles, checked against the code. Fix the article when one fails. */
describe('help library matches the code', () => {
  const yml = read('serverless.yml');
  const schedule = (fn: string): string =>
    new RegExp(`\\n {2}${fn}:\\n[\\s\\S]*?- schedule:\\n([\\s\\S]*?)\\n {4}environment`).exec(yml)![1]!;

  it('Plaid transactions do not sync by themselves', () => {
    // If this schedule is switched on, update manage-connections, plaid-connections
    // and spending-dashboard, and the tool text in get_connection_status.ts.
    expect(schedule('spendingSync')).toContain('enabled: false');
    expect(text('manage-connections')).toContain('Plaid bank and card transactions: only when you press');
  });

  it('Gmail alerts are checked every ten minutes', () => {
    expect(schedule('gmailSync')).toMatch(/rate\(10 minutes\)\s+enabled: true/);
    expect(text('manage-connections')).toContain('about every ten minutes');
  });

  it('lists every built-in spending category', () => {
    const words = (value: string): string => value.toLowerCase().replace(/&/g, 'and').replace(/[^a-z]+/g, ' ');
    for (const category of SPENDING_CATEGORIES) expect(words(text('spending-categories'))).toContain(words(category));
  });

  it('quotes the real limits', () => {
    expect(text('spending-categories')).toContain(`up to ${MAX_CUSTOM_CATEGORIES}`);
    expect(text('statement-import')).toContain(`up to ${MAX_STATEMENT_ROWS.toLocaleString('en-US')} transactions`);
    expect(text('display-links')).toContain(`up to ${MAX_ACTIVE_WIDGET_TOKENS} links`);
    expect(text('memories')).toContain(`up to ${MEMORY_MAX_PER_USER}.`);
  });
});

describe('deterministic test embedding', () => {
  it('gives coffee-like text a shared direction', () => {
    const coffee = deterministicEmbedding('coffee');
    const starbucks = deterministicEmbedding('STARBUCKS #1234');
    expect(coffee).toHaveLength(EMBEDDING_DIMS);
    expect(starbucks[0]).toBe(1);
    expect(coffee[0]).toBe(1);
    expect(deterministicEmbedding('salary')[0]).toBe(0);
  });
});
