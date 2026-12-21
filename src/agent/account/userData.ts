/**
 * Typed access to src/shared/user-data.js (one implementation, shared with
 * the Clerk webhook in src/functions/user-sync).
 */
import { loadShared } from '../secrets.js';

type Db = { query: (text: string, values?: unknown[]) => Promise<{ rows: unknown[]; rowCount?: number | null }> };

export type RevokeSummary = {
  plaid: { removed: number; failed: number };
  google: { revoked: number; failed: number };
};

export type RevokeDeps = {
  /** null = Plaid is not configured; undefined = build the real client. */
  plaid?: { itemRemove: (request: { access_token: string }) => Promise<unknown> } | null;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  decrypt?: (stored: string) => Promise<string>;
  timeoutMs?: number;
};

type UserDataModule = {
  listUserTables: (db: Db) => Promise<string[]>;
  deleteUserRows: (db: Db, userId: string) => Promise<{ userDeleted: boolean; deleted: Record<string, number> }>;
  countUserRows: (db: Db, userId: string) => Promise<Record<string, number>>;
  revokeUserConnections: (db: Db, userId: string, deps?: RevokeDeps) => Promise<RevokeSummary>;
};

let loaded: UserDataModule | null = null;

function load(): UserDataModule {
  if (!loaded) loaded = loadShared<UserDataModule>('user-data.js');
  return loaded;
}

export const listUserTables: UserDataModule['listUserTables'] = (db) => load().listUserTables(db);
export const deleteUserRows: UserDataModule['deleteUserRows'] = (db, userId) => load().deleteUserRows(db, userId);
export const countUserRows: UserDataModule['countUserRows'] = (db, userId) => load().countUserRows(db, userId);
export const revokeUserConnections: UserDataModule['revokeUserConnections'] = (db, userId, deps) =>
  load().revokeUserConnections(db, userId, deps);
