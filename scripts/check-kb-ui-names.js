#!/usr/bin/env node
/**
 * Checks that every **bold** screen, button and field name in kb/ still exists
 * in the web app's source. Needs a checkout of the web repo next to this one:
 *
 *   yarn kb:check-ui [../capitalpulse-web]
 */
const fs = require('fs');
const path = require('path');

const KB_DIR = path.join(__dirname, '..', 'kb');

const normalize = (text) =>
  text
    .replace(/&amp;/g, '&')
    .replace(/&apos;|\\'|’/g, "'")
    .replace(/\s+/g, ' ');

/** @param {string} source all web source text @param {{ file: string, markdown: string }[]} articles */
function missingUiNames(source, articles) {
  const haystack = normalize(source);
  return articles.flatMap(({ file, markdown }) =>
    [...markdown.matchAll(/\*\*([^*]+)\*\*/g)]
      .map((match) => normalize(match[1]))
      .filter((name) => !haystack.includes(name))
      .map((name) => ({ file, name })),
  );
}

function readSource(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .map((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === 'mocks' ? '' : readSource(full);
      return /\.tsx?$/.test(entry.name) && !/test/i.test(entry.name) ? fs.readFileSync(full, 'utf8') : '';
    })
    .join('\n');
}

function main() {
  const web = path.resolve(process.argv[2] ?? path.join(__dirname, '..', '..', 'capitalpulse-web'));
  const articles = fs
    .readdirSync(KB_DIR)
    .filter((name) => name.endsWith('.md'))
    .map((file) => ({ file, markdown: fs.readFileSync(path.join(KB_DIR, file), 'utf8') }));
  const missing = missingUiNames(readSource(path.join(web, 'src')), articles);
  for (const { file, name } of missing) console.error(`kb/${file}: "${name}" is not in the web app`);
  if (missing.length > 0) process.exit(1);
  console.log('Every screen and button name in kb/ exists in the web app.');
}

if (require.main === module) main();

module.exports = { missingUiNames };
