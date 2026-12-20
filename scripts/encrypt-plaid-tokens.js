#!/usr/bin/env node
/**
 * One-time backfill: encrypt plaid_items.access_token values that are still
 * plaintext (rows created before token encryption shipped).
 *
 * Safe to run more than once: rows already starting with `enc:v1:` are skipped.
 * Prints counts only, never a token.
 *
 * Needs the same DB_* variables as the app and TOKEN_ENCRYPTION_KEY set to the
 * SAME value the Lambdas use (SSM /capitalpulse/dev/TOKEN_ENCRYPTION_KEY).
 *
 *   node --env-file=.env scripts/encrypt-plaid-tokens.js            # dry run
 *   node --env-file=.env scripts/encrypt-plaid-tokens.js --apply    # write
 */
const { getPool, closePool } = require('../src/database/connection');
const { encryptToken, decryptToken, isEncrypted } = require('../src/shared/token-crypto');

async function run({ apply, pool = getPool(), log = console.log } = {}) {
  const { rows } = await pool.query('SELECT id, access_token FROM plaid_items ORDER BY id');
  const plain = rows.filter((r) => !isEncrypted(r.access_token));
  log(`plaid_items: ${rows.length} rows, ${plain.length} not encrypted`);
  if (!apply) {
    log('Dry run. Re-run with --apply to encrypt them.');
    return { total: rows.length, plaintext: plain.length, updated: 0 };
  }
  let updated = 0;
  for (const row of plain) {
    const encrypted = await encryptToken(row.access_token);
    // Verify before writing so a bad key can never destroy a token.
    if ((await decryptToken(encrypted)) !== row.access_token) {
      throw new Error(`Round-trip check failed for plaid_items.id=${row.id}; nothing written for this row`);
    }
    // The WHERE guard keeps a concurrent re-link from being overwritten.
    const res = await pool.query(
      'UPDATE plaid_items SET access_token = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND access_token = $3',
      [encrypted, row.id, row.access_token],
    );
    updated += res.rowCount;
  }
  log(`Encrypted ${updated} rows.`);
  return { total: rows.length, plaintext: plain.length, updated };
}

if (require.main === module) {
  run({ apply: process.argv.includes('--apply') })
    .then(() => closePool())
    .catch(async (error) => {
      console.error('encrypt-plaid-tokens failed:', error.message);
      await closePool().catch(() => {});
      process.exit(1);
    });
}

module.exports = { run };
