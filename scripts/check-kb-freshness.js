#!/usr/bin/env node
/**
 * Lists help articles whose covered code changed without the article changing,
 * as a CI warning (never a failure: many code changes don't alter behaviour).
 * An article names its code in the `covers:` front matter.
 *
 *   node scripts/check-kb-freshness.js <base-ref>
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const KB_DIR = path.join(__dirname, '..', 'kb');

/**
 * @param {string[]} changed repo-relative paths changed since the base
 * @param {{ file: string, markdown: string }[]} articles
 */
function staleArticles(changed, articles) {
  const changedSet = new Set(changed);
  return articles.flatMap(({ file, markdown }) => {
    if (changedSet.has(`kb/${file}`)) return [];
    const covers = /^covers: *\[(.*)\]$/m.exec(markdown)?.[1] ?? '';
    const hits = covers
      .split(',')
      .map((item) => item.trim())
      .filter((item) => changedSet.has(item));
    return hits.length > 0 ? [{ file, hits }] : [];
  });
}

function main() {
  const base = process.argv[2];
  if (!base) {
    console.error('Usage: check-kb-freshness.js <base-ref>');
    process.exit(2);
  }
  const changed = execFileSync('git', ['diff', '--name-only', base, 'HEAD'], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  const articles = fs
    .readdirSync(KB_DIR)
    .filter((name) => name.endsWith('.md'))
    .map((file) => ({ file, markdown: fs.readFileSync(path.join(KB_DIR, file), 'utf8') }));
  const stale = staleArticles(changed, articles);
  for (const { file, hits } of stale) {
    console.log(`::warning file=kb/${file}::Check that this help article is still right: ${hits.join(', ')} changed.`);
  }
  console.log(stale.length === 0 ? 'Help articles: nothing to check.' : `${stale.length} help article(s) to check.`);
}

if (require.main === module) main();

module.exports = { staleArticles };
