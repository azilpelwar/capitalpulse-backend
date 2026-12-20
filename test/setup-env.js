// Jest setup: suites send many chat messages as one user within a minute.
// The burst-limit test sets CHAT_MESSAGES_PER_MINUTE back to 6 itself.
process.env.CHAT_MESSAGES_PER_MINUTE = process.env.CHAT_MESSAGES_PER_MINUTE || '1000';

// Test-only key for src/shared/token-crypto.js (stored Plaid tokens). Not a real key.
process.env.TOKEN_ENCRYPTION_KEY =
  process.env.TOKEN_ENCRYPTION_KEY || '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
