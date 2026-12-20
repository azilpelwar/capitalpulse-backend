/**
 * Cash balances (chequing and savings) for net worth.
 *
 * An institution can hold both bank and investment accounts (Wealthsimple:
 * chequing, USD chequing and savings next to TFSA, RRSP, FHSA...). The
 * investments link keeps only investment accounts in plaid_accounts; this
 * module stores the same item's depository accounts in bank_accounts, so
 * their balances count in net worth.
 *
 * - Rows are tagged source_metadata.feature = 'cash'. The Spending summary
 *   reads feature = 'spending' only, so these never show up there.
 * - The spending link already stores chequing/savings (feature 'spending')
 *   with a balance on every transactions sync. Analytics dedupes an account
 *   linked through both flows (see analytics.getCashAccounts).
 * - Credit cards are liabilities, not cash: never stored here.
 */

const { randomUUID } = require('crypto');

/** Same mapping as the spending sync (src/agent/spending/plaidSync.ts trackedAccountType). */
function cashAccountType(account) {
  if (!account || account.type !== 'depository') return null;
  return account.subtype === 'savings' ? 'savings' : 'checking';
}

/** Same last-4 rule the spending sync stores in bank_accounts. */
function cashLast4(mask) {
  if (typeof mask !== 'string') return null;
  const digits = mask.replace(/\D/g, '');
  return digits.length >= 4 ? digits.slice(-4) : digits.length > 0 ? digits : null;
}

function balanceCurrency(account) {
  const code = account.balances?.iso_currency_code || account.balances?.unofficial_currency_code || 'CAD';
  return String(code).toUpperCase().slice(0, 3);
}

function balanceAmount(account) {
  const current = account.balances?.current;
  return typeof current === 'number' && Number.isFinite(current) ? current : null;
}

/**
 * Upsert the item's chequing/savings accounts into bank_accounts and
 * deactivate cash rows Plaid no longer returns for this item.
 * @param {Object} db - pg client
 * @param {{id:number,user_id:string,institution_name:string}} item - plaid_items row
 * @param {Array} plaidAccounts - Plaid /accounts/get accounts
 * @returns {Promise<number>} number of cash accounts stored
 */
async function upsertCashAccounts(db, item, plaidAccounts) {
  const cash = (plaidAccounts || []).filter(a => cashAccountType(a));
  for (const acc of cash) {
    const type = cashAccountType(acc);
    await db.query(
      `INSERT INTO bank_accounts
         (id, user_id, bank_name, account_type, account_number_last4, currency,
          current_balance, source, source_metadata, plaid_account_id, is_active, last_synced)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'plaid', $8::jsonb, $9, true, CURRENT_TIMESTAMP)
       ON CONFLICT (user_id, plaid_account_id) WHERE plaid_account_id IS NOT NULL
       DO UPDATE SET
         bank_name = EXCLUDED.bank_name,
         account_type = EXCLUDED.account_type,
         account_number_last4 = EXCLUDED.account_number_last4,
         currency = EXCLUDED.currency,
         current_balance = EXCLUDED.current_balance,
         source_metadata = EXCLUDED.source_metadata,
         is_active = true,
         last_synced = CURRENT_TIMESTAMP,
         updated_at = CURRENT_TIMESTAMP`,
      [
        `ba_${randomUUID()}`,
        item.user_id,
        String(item.institution_name || 'Bank').slice(0, 255),
        type,
        cashLast4(acc.mask),
        balanceCurrency(acc),
        balanceAmount(acc),
        JSON.stringify({
          feature: 'cash',
          plaidItemId: item.id,
          accountName: String(acc.name || acc.official_name || (type === 'savings' ? 'Savings account' : 'Chequing account')).slice(0, 100),
        }),
        acc.account_id,
      ]
    );
  }
  // Closed or unshared accounts: stop counting them.
  await db.query(
    `UPDATE bank_accounts SET is_active = false, updated_at = CURRENT_TIMESTAMP
      WHERE user_id = $1 AND source = 'plaid' AND is_active = true
        AND source_metadata->>'feature' = 'cash'
        AND source_metadata->>'plaidItemId' = $2::text
        AND NOT (plaid_account_id = ANY($3::text[]))`,
    [item.user_id, String(item.id), cash.map(a => a.account_id)]
  );
  return cash.length;
}

module.exports = { cashAccountType, cashLast4, upsertCashAccounts };
