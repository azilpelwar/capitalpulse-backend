/**
 * Optional features the owner switches on with an environment variable. The
 * chat uses this to say when a documented feature is not available yet, so
 * help never sends someone to a screen that is off.
 *
 * A kb/ article names one of these keys in its `feature:` front matter. Each
 * `env` must also be on the `chat` function in serverless.yml, from the same
 * source as the function that owns the feature (test/agent/features.test.ts).
 */
export const FEATURES = {
  gmail_alerts: { name: 'Connecting Gmail bank alerts', env: 'GMAIL_OAUTH_ENABLED' },
  iphone_capture: { name: 'iPhone capture', env: 'SPENDING_CAPTURE_ENABLED' },
  questrade: { name: 'Questrade API connection', env: 'QUESTRADE_ENABLED' },
  india_cas: { name: 'India CAS statement import', env: 'CAS_IMPORT_ENABLED' },
  display_links: { name: 'Display links', env: 'SPENDING_WIDGET_ENABLED' },
} as const;

export type FeatureKey = keyof typeof FEATURES;

export function isFeatureKey(value: unknown): value is FeatureKey {
  return typeof value === 'string' && Object.hasOwn(FEATURES, value);
}

export function isFeatureOn(key: FeatureKey, env: NodeJS.ProcessEnv = process.env): boolean {
  return env[FEATURES[key].env] === 'true';
}
