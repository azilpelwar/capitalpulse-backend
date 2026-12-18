/**
 * Real Plaid client for spending sync, built from the same env vars as the
 * legacy /plaid handler (PLAID_CLIENT_ID, PLAID_SECRET, PLAID_ENV).
 */
import { Configuration, PlaidApi, PlaidEnvironments } from 'plaid';
import type { PlaidSyncClient, PlaidSyncPage } from './plaidSync.js';

let cached: PlaidSyncClient | null = null;

export function createPlaidSyncClient(env: NodeJS.ProcessEnv = process.env): PlaidSyncClient {
  const plaidEnv = env.PLAID_ENV && env.PLAID_ENV in PlaidEnvironments ? env.PLAID_ENV : 'sandbox';
  const api = new PlaidApi(
    new Configuration({
      basePath: PlaidEnvironments[plaidEnv],
      baseOptions: {
        headers: {
          'PLAID-CLIENT-ID': env.PLAID_CLIENT_ID ?? '',
          'PLAID-SECRET': env.PLAID_SECRET ?? '',
        },
      },
    }),
  );
  return {
    transactionsSync: async (request) => {
      const res = await api.transactionsSync(request);
      return { data: res.data as unknown as PlaidSyncPage };
    },
  };
}

export function getPlaidSyncClient(): PlaidSyncClient {
  if (!cached) cached = createPlaidSyncClient();
  return cached;
}
