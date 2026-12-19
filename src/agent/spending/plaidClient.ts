/**
 * Real Plaid client for spending sync, built from the same env vars as the
 * legacy /plaid handler (PLAID_CLIENT_ID, PLAID_SECRET, PLAID_ENV).
 */
import { Configuration, PlaidApi, PlaidEnvironments } from 'plaid';
import { getSecrets } from '../secrets.js';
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

/**
 * PLAID_SECRET is read from SSM at runtime (src/shared/secrets.js), so the
 * shared client is built asynchronously.
 */
export async function getPlaidSyncClient(): Promise<PlaidSyncClient> {
  if (!cached) {
    const secrets = await getSecrets([], { optional: ['PLAID_SECRET'] });
    cached = createPlaidSyncClient({
      ...process.env,
      PLAID_SECRET: secrets.PLAID_SECRET ?? '',
    });
  }
  return cached;
}
