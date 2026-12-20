/**
 * Encryption at rest for third-party access tokens (Plaid).
 *
 * AES-256-GCM (authenticated: a modified ciphertext fails to decrypt) with a
 * random 12-byte IV per value. The key is the 32-byte hex secret
 * TOKEN_ENCRYPTION_KEY, read through src/shared/secrets.js (SSM on Lambda).
 *
 * Stored format:  enc:v1:<iv>:<authTag>:<ciphertext>   (each part base64)
 *
 * decryptToken() returns a value without the `enc:v1:` prefix unchanged, so
 * rows written before this change keep working until
 * scripts/encrypt-plaid-tokens.js has encrypted them.
 *
 * Never log a token or the key.
 */
const crypto = require('crypto');
const { getSecret } = require('./secrets');

const PREFIX = 'enc:v1:';
const KEY_NAME = 'TOKEN_ENCRYPTION_KEY';

let cachedKey = null;
let cachedKeySource = null;

async function getKey() {
    const hex = await getSecret(KEY_NAME);
    if (cachedKey && cachedKeySource === hex) return cachedKey;
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
        throw new Error(`${KEY_NAME} must be 64 hex characters (32 bytes). Generate one with: openssl rand -hex 32`);
    }
    cachedKey = Buffer.from(hex, 'hex');
    cachedKeySource = hex;
    return cachedKey;
}

function isEncrypted(value) {
    return typeof value === 'string' && value.startsWith(PREFIX);
}

/** Encrypt a token for storage. Already-encrypted input is returned as is. */
async function encryptToken(plain) {
    if (typeof plain !== 'string' || plain === '') {
        throw new Error('encryptToken: a non-empty string is required');
    }
    if (isEncrypted(plain)) return plain;
    const key = await getKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;
}

/** Decrypt a stored token. Legacy plaintext (no prefix) is returned unchanged. */
async function decryptToken(stored) {
    if (!isEncrypted(stored)) return stored;
    const parts = stored.slice(PREFIX.length).split(':');
    if (parts.length !== 3) {
        throw new Error('decryptToken: malformed value');
    }
    const [iv, tag, ciphertext] = parts.map((p) => Buffer.from(p, 'base64'));
    if (iv.length !== 12 || tag.length !== 16) {
        throw new Error('decryptToken: malformed value');
    }
    const key = await getKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    try {
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    } catch {
        // Wrong key or tampered value. Do not include the input in the message.
        throw new Error('decryptToken: authentication failed');
    }
}

module.exports = { encryptToken, decryptToken, isEncrypted, PREFIX };
