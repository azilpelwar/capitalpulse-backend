/** Optional-feature flags the chat's help relies on. */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { FEATURES, isFeatureKey, isFeatureOn } from '../../src/agent/features';

describe('optional features', () => {
  it('is on only for the exact value true', () => {
    expect(isFeatureOn('questrade', { QUESTRADE_ENABLED: 'true' })).toBe(true);
    expect(isFeatureOn('questrade', { QUESTRADE_ENABLED: 'false' })).toBe(false);
    expect(isFeatureOn('questrade', {})).toBe(false);
    expect(isFeatureKey('toString')).toBe(false);
  });

  it('gives the chat function every flag, and every optional flag in serverless.yml is a known feature', () => {
    const yml = readFileSync(path.join(__dirname, '../../serverless.yml'), 'utf8');
    const chat = /\n {2}chat:\n([\s\S]*?)\n\n {2}#/.exec(yml)![1]!;
    for (const { env } of Object.values(FEATURES)) {
      expect(chat).toContain(`${env}: \${env:${env}, 'false'}`);
      // Also on the function that owns it, so the two can't drift apart.
      expect(yml.split(`${env}: \${env:${env}, 'false'}`).length - 1).toBeGreaterThanOrEqual(2);
    }
    const flags = new Set([...yml.matchAll(/^ +([A-Z_]+_ENABLED): /gm)].map((m) => m[1]!));
    flags.delete('ROUTER_ENABLED'); // chat model routing, not a user feature
    expect([...flags].sort()).toEqual(Object.values(FEATURES).map((f) => f.env).sort());
  });
});
