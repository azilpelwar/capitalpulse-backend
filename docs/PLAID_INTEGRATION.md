# Plaid Backend Integration - Setup Complete

## What Was Implemented

### ✅ 1. Plaid SDK
- Already installed: `plaid@39.1.0` in package.json

### ✅ 2. Plaid Integration Lambda Function
- Created: `src/functions/plaid-integration/index.js`
- Handles 7 actions:
  - `create_link_token` - Initialize Plaid Link
  - `exchange_token` - Connect institution
  - `sync_holdings` - Sync one institution
  - `sync_all` - Sync all institutions
  - `get_institutions` - List connections
  - `disconnect` - Remove connection
  - `get_accounts` - List accounts

### ✅ 3. Serverless Configuration
- Updated: `serverless.yml`
- Added `plaidIntegration` function with:
  - HTTP POST endpoint: `/plaid`
  - Clerk JWT authorization
  - CORS enabled
  - Environment variables configured

### ✅ 4. Database Models (Already Exist)
- `plaidItems.js` - Institution connections
- `plaidAccounts.js` - Investment accounts
- `holdings.js` - Portfolio holdings

---

## Required Environment Variables

Add these to your `.env` file:

```env
# Plaid Configuration
PLAID_CLIENT_ID=your_plaid_client_id_here
PLAID_SECRET=your_plaid_sandbox_secret_here
PLAID_ENV=sandbox
# Options: sandbox (free), development (free, real institutions), production (paid)

# Where OAuth banks (e.g. RBC) send phones back; must be in Plaid Dashboard > Allowed redirect URIs.
# Leave empty to omit it (OAuth banks then work on desktop only).
PLAID_REDIRECT_URI=https://capitalpulse.app/connections
```

### Get Plaid Credentials

1. Sign up at https://dashboard.plaid.com
2. Get Sandbox credentials (FREE forever):
   - client_id
   - sandbox secret
3. Later switch to Development mode to test with real accounts (also FREE for up to 100 connections)

---

## Deployment

### Option 1: Deploy Just the Plaid Function
```bash
serverless deploy function -f plaidIntegration
```

### Option 2: Deploy Everything
```bash
serverless deploy
```

---

## API Endpoint

After deployment, your Plaid endpoint will be:
```
POST https://your-api-url.execute-api.us-east-1.amazonaws.com/dev/plaid
```

---

## Testing the Backend

### Test 1: Create Link Token

```bash
curl -X POST https://your-api-url/dev/plaid \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_JWT_TOKEN" \
  -d '{"action": "create_link_token"}'
```

**Expected Response:**
```json
{
  "link_token": "link-sandbox-abc123...",
  "expiration": "2025-10-27T..."
}
```

### Test 2: Get Connected Institutions

```bash
curl -X POST https://your-api-url/dev/plaid \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_JWT_TOKEN" \
  -d '{"action": "get_institutions"}'
```

### Test 3: Sync All Holdings

```bash
curl -X POST https://your-api-url/dev/plaid \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_JWT_TOKEN" \
  -d '{"action": "sync_all"}'
```

### Plaid Sandbox Test Credentials

Use these to test in Sandbox mode:
- Institution: "Plaid Sandbox"
- Username: `user_good`
- Password: `pass_good`
- MFA: `1234`

---

## Investment transactions and net worth history

Every investments holdings sync (link, Sync, Sync all) also calls `/investments/transactions/get` for the last 24 months and stores the result in `investment_transactions` (migration 010). Code: `src/functions/plaid-integration/investment-transactions.js`.

- `quantity` is the share change: buys positive, sells negative (forced, since some institutions send both positive), cash-only rows 0.
- `symbol` is the symbol the holdings sync stored for the same account, so a trade joins its holding on `(plaid_account_id, symbol)`.
- Rows Plaid stops returning inside the window are deleted (canceled/corrected trades).
- `plaid_items.investment_tx_since` is the earliest trade date imported. It only ever moves earlier.
- A failure (for example `PRODUCT_NOT_READY` right after a link) is logged and never fails the holdings sync. The next Sync retries.

`GET /analytics?action=history` rebuilds shares per day as `shares today - sum(quantity after that day)` per (account, security), including positions sold since. Each point has `source`:

| source | meaning |
| --- | --- |
| `actual` | nightly `portfolio_snapshots` row |
| `rebuilt` | every position on that day is covered by imported transactions |
| `estimated` | some position has no transactions that far back (before `investment_tx_since`, or Kite/manual holdings): today's shares at that day's close; or a holding with no price series; or a connection linked after that night's snapshot |

The nightly market-data job links transaction symbols to `securities` and prices sold positions (`jobs/market-data/README.md`).

Rules that keep the line complete and free of artificial steps (`NET_WORTH_POSITIONS_SQL` in `src/database/models/analytics.js`, tests in `test/db/net-worth-unpriced.test.js`):

- Every holding with shares counts. A holding with no usable price series (no security, an inactive one, a currency mismatch, or no stored closes: for example funds imported from a statement) is carried flat at the value the holding itself stores (`current_value`, else `shares x current_price`). Such days are `estimated`. Cash is never part of this series.
- Before the first close of a price series, the first close is carried back, so a series that starts mid-range does not step the line.
- A nightly snapshot only knows the connections linked that night. Positions of a connection (Plaid account, else broker source) with no row in that night's `holding_snapshots` are added on top and the day becomes `estimated`. A new position inside a connection the snapshot already knew is treated as a real purchase and is not added. The exception is a position with a dated record on or before that night (an India CAS statement or a fund transaction): it was held but imported later, so it is added and the day becomes `estimated`. A snapshot total with no per-holding rows is used as is.
- The response ends with today's point: the same investments total as `GET /analytics?action=summary` (`current` in the response, `source: actual`), so the chart ends on the number shown above it.

### Pricing new holdings right away

After a sync, if this user has holdings or trades with no matched security that were added after the last market-data run started, the Lambda starts the `capitalpulse-nightly-jobs` state machine (`price-new-holdings.js`). The execution is named after the 30-minute window (`on-sync-2026-12-20T2330`), so there is at most one extra run per 30 minutes for the whole app. Needs `NIGHTLY_JOBS_STATE_MACHINE_ARN` and `states:StartExecution` (both in `serverless.yml`).

## API Actions Reference

| Action | Payload | Description |
|--------|---------|-------------|
| `create_link_token` | `{"action": "create_link_token"}` | Initialize Plaid Link |
| `exchange_token` | `{"action": "exchange_token", "public_token": "..."}` | Connect institution |
| `sync_holdings` | `{"action": "sync_holdings", "item_id": 123}` | Sync one institution |
| `sync_all` | `{"action": "sync_all"}` | Sync all institutions |
| `get_institutions` | `{"action": "get_institutions"}` | List connections |
| `disconnect` | `{"action": "disconnect", "item_id": 123}` | Remove connection |
| `get_accounts` | `{"action": "get_accounts", "item_id": 123}` | List accounts |

---

## Database Schema

The following tables are used (from migration `002_plaid_integration.sql`):

### `plaid_items`
Stores Plaid Item connections (one per institution)
- `id`, `user_id`, `plaid_item_id`, `institution_name`, `institution_id`
- `access_token`, `status`, `error_code`, `last_sync`

### `plaid_accounts`
Stores investment accounts within each item
- `id`, `plaid_item_id`, `plaid_account_id`, `account_name`, `account_type`
- `mask`, `currency`, `is_active`

### `holdings`
Stores investment holdings (synced from Plaid)
- Includes `plaid_account_id`, `institution_name`, `broker_source = 'plaid'`

---

## User Flow

1. User clicks "Connect with Plaid"
2. Frontend requests link token: `POST /plaid {"action": "create_link_token"}`
3. Frontend opens Plaid Link modal with link token
4. User searches for institution (e.g., "TD Ameritrade")
5. User logs in with credentials
6. Plaid returns `public_token` to frontend
7. Frontend sends to backend: `POST /plaid {"action": "exchange_token", "public_token": "..."}`
8. Backend:
   - Exchanges for `access_token`
   - Discovers accounts (Brokerage, IRA, etc.)
   - Creates `plaid_items` and `plaid_accounts` records
   - Syncs holdings automatically
9. User sees holdings in portfolio

---

## Next Steps

### Immediate:
1. ✅ Add Plaid credentials to `.env`
2. ✅ Deploy the function: `serverless deploy function -f plaidIntegration`
3. ✅ Test with Postman/curl using sandbox credentials

### Optional Enhancements:
1. **Automatic Sync**: Set up EventBridge rule to sync holdings daily
2. **Webhooks**: Listen to Plaid webhooks for real-time updates
3. **Error Recovery**: Handle expired tokens, login required errors
4. **Encryption**: Encrypt access tokens in database (production)
5. **Portfolio Auto-Creation**: Create portfolio per account automatically

---

## Switching to Development Mode

Once backend works in Sandbox, switch to Development to test with real accounts:

1. Get Development credentials from Plaid Dashboard
2. Update `.env`:
   ```env
   PLAID_SECRET=your_development_secret_here
   PLAID_ENV=development
   ```
3. Redeploy: `serverless deploy function -f plaidIntegration`
4. Connect your real Wealthsimple/Questrade/TD Ameritrade accounts!

---

## Cost Breakdown

**Sandbox (Testing):**
- FREE forever
- Unlimited connections
- Test data only

**Development (Testing with Real Data):**
- FREE for up to 100 Items
- Real institutions, real data

**Production (Launch):**
- $0.20-$0.60 per Item per month
- Each institution = 1 Item
- Example: 100 users × 2 brokers avg = 200 Items = ~$60/month

---

## Security Checklist

- ⚠️ **TODO**: Encrypt access tokens in database (add encryption layer)
- ✅ JWT token validation on all endpoints
- ✅ User can only access their own items
- ⚠️ **TODO**: HTTPS only in production (configure in API Gateway)
- ⚠️ **TODO**: Rate limiting on Plaid endpoints
- ✅ Logging without exposing sensitive data
- ⚠️ **Remember**: Never commit `.env` to git

---

## Troubleshooting

### "INVALID_CREDENTIALS" error
- Check `PLAID_CLIENT_ID` and `PLAID_SECRET` in `.env`
- Verify environment matches secret (sandbox secret for sandbox env)

### "ITEM_LOGIN_REQUIRED" error
- Institution requires re-authentication
- Show user message to reconnect

### Holdings not syncing
- Check if accounts are investment type (not checking/savings)
- Verify holdings have ticker symbols
- Check CloudWatch logs for Plaid API errors

### "Unauthorized" error
- Verify JWT token is valid
- Check Clerk authorizer function

---

## Support

- **Plaid Documentation**: https://plaid.com/docs/
- **Plaid Dashboard**: https://dashboard.plaid.com
- **CloudWatch Logs**: Check Lambda logs for errors
- **Database**: Verify migration `002_plaid_integration.sql` ran successfully

---

**Status**: ✅ Backend implementation complete
**Date**: October 26, 2025

