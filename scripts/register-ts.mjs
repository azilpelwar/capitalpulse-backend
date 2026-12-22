// Usage: node --experimental-strip-types --import ./scripts/register-ts.mjs <script.mts>
import { createRequire, register } from 'node:module';
import { fileURLToPath } from 'node:url';

register('./ts-resolve.mjs', import.meta.url);

// src/agent compiles to CommonJS, but runs here as ES modules, where these two
// don't exist. src/agent/secrets.ts needs them to load src/shared/*.js.
const agentDir = new URL('../src/agent/', import.meta.url);
globalThis.__dirname = fileURLToPath(agentDir);
globalThis.require = createRequire(agentDir);
