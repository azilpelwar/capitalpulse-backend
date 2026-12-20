/**
 * Typed access to src/shared/token-crypto.js (AES-256-GCM for stored Plaid
 * access tokens). One implementation, shared with the legacy JS handlers.
 */
import { loadShared } from './secrets.js';

type TokenCryptoModule = {
  encryptToken: (plain: string) => Promise<string>;
  decryptToken: (stored: string) => Promise<string>;
  isEncrypted: (value: unknown) => boolean;
};

let loaded: TokenCryptoModule | null = null;

function load(): TokenCryptoModule {
  if (!loaded) loaded = loadShared<TokenCryptoModule>('token-crypto.js');
  return loaded;
}

export const encryptToken: TokenCryptoModule['encryptToken'] = (plain) => load().encryptToken(plain);
export const decryptToken: TokenCryptoModule['decryptToken'] = (stored) => load().decryptToken(stored);
export const isEncrypted: TokenCryptoModule['isEncrypted'] = (value) => load().isEncrypted(value);
