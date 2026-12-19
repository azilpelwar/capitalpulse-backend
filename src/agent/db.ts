/**
 * pg.Pool for agent HTTP handlers (GET /chart). Shape matches ToolDb + connect.
 */
import { Pool, type PoolClient, type QueryResult } from 'pg';
import { dbPassword, onLambda } from './secrets.js';
import type { ToolDb } from './tools/registry.js';

export type AgentPool = ToolDb & {
  connect: () => Promise<PoolClient>;
};

let pool: Pool | null = null;
let readPool: Pool | null = null;

/** Required outside CI. Names only — never echo values. */
const REQUIRED_DB_ENV = [
  'DB_HOST',
  'DB_PORT',
  'DB_NAME',
  'DB_USER',
  'DB_PASSWORD',
] as const;

function assertDbEnv(): void {
  if (process.env.CI === 'true') {
    return;
  }
  const missing = REQUIRED_DB_ENV.filter((key) => {
    // On Lambda the password comes from SSM (src/shared/secrets.js), not env.
    if (key === 'DB_PASSWORD' && onLambda()) return false;
    const value = process.env[key];
    return value == null || value.trim() === '';
  });
  if (missing.length > 0) {
    throw new Error(
      `Missing database configuration: ${missing.join(', ')}. Set these before starting the agent.`,
    );
  }
}

function createPool(credentials?: {
  user: string;
  password: string | (() => Promise<string>);
}): Pool {
  assertDbEnv();
  return new Pool({
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432', 10),
    database: process.env.DB_NAME || 'portfolio_ai',
    user: credentials?.user ?? (process.env.DB_USER || 'postgres'),
    password: credentials?.password ?? dbPassword('DB_PASSWORD'),
    max: parseInt(process.env.DB_POOL_MAX || '5', 10),
    idleTimeoutMillis: parseInt(process.env.DB_IDLE_TIMEOUT || '30000', 10),
    connectionTimeoutMillis: parseInt(
      process.env.DB_CONNECTION_TIMEOUT || '10000',
      10,
    ),
    ssl:
      process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : false,
  });
}

/** Shared pool used by GET /chart (and future agent HTTP routes). */
export function getAgentPool(): AgentPool {
  if (!pool) {
    pool = createPool();
  }
  const p = pool;
  return {
    query: (queryText: string, values?: unknown[]) =>
      p.query(queryText, values) as Promise<{ rows: unknown[] }>,
    connect: () => p.connect(),
  };
}

/** True when a separate read-only DB user is configured for agent tools. */
export function hasAgentReadOnlyUser(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.AGENT_DB_RO_USER && env.AGENT_DB_RO_USER.trim() !== '');
}

/**
 * Pool for the chat agent's read tools and GET /chart. Connects as the
 * read-only role (migration 008) when AGENT_DB_RO_USER is set, so a bug or an
 * injected query in a tool cannot change data. Its password is the secret
 * AGENT_DB_RO_PASSWORD. Without AGENT_DB_RO_USER this is the normal pool, so
 * deploying before the role exists changes nothing.
 */
export function getAgentReadPool(): AgentPool {
  if (!hasAgentReadOnlyUser()) {
    return getAgentPool();
  }
  if (!readPool) {
    readPool = createPool({
      user: (process.env.AGENT_DB_RO_USER as string).trim(),
      password: dbPassword('AGENT_DB_RO_PASSWORD', ''),
    });
  }
  const p = readPool;
  return {
    query: (queryText: string, values?: unknown[]) =>
      p.query(queryText, values) as Promise<{ rows: unknown[] }>,
    connect: () => p.connect(),
  };
}

/** Test helper — close the pools between suites if needed. */
export async function closeAgentPool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
  if (readPool) {
    await readPool.end();
    readPool = null;
  }
}

export type { PoolClient, QueryResult };
