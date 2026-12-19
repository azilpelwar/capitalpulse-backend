/**
 * Typed access to src/shared/secrets.js (the single implementation, shared
 * with the legacy JS handlers). The file sits at a different relative path
 * from source (src/agent) and from the compiled output (dist), so it is
 * located at runtime.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';

type SecretsModule = {
  getSecret: (name: string) => Promise<string>;
  getSecrets: (
    names: string[],
    options?: { optional?: string[] },
  ) => Promise<Record<string, string | undefined>>;
  dbPassword: (
    name?: string,
    localDefault?: string,
  ) => string | (() => Promise<string>);
  onLambda: (env?: NodeJS.ProcessEnv) => boolean;
};

let loaded: SecretsModule | null = null;

function load(): SecretsModule {
  if (!loaded) {
    const candidates = [
      path.join(__dirname, '..', 'shared', 'secrets.js'), // from src/agent
      path.join(__dirname, '..', 'src', 'shared', 'secrets.js'), // from dist
    ];
    const file = candidates.find((candidate) => existsSync(candidate));
    if (!file) {
      throw new Error('src/shared/secrets.js not found');
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    loaded = require(file) as SecretsModule;
  }
  return loaded;
}

export const getSecret: SecretsModule['getSecret'] = (name) => load().getSecret(name);
export const getSecrets: SecretsModule['getSecrets'] = (names, options) =>
  load().getSecrets(names, options);
export const dbPassword: SecretsModule['dbPassword'] = (name, localDefault) =>
  load().dbPassword(name, localDefault);
export const onLambda: SecretsModule['onLambda'] = (env) => load().onLambda(env);
