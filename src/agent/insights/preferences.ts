/**
 * Insight preferences (GET/POST /insights/preferences): which insight ids a
 * user dismissed and which rule kinds they muted. One row per key in
 * `insight_preferences` (migration 021).
 */
import type { SpendingDb } from '../spending/db.js';

export type InsightPreferences = { dismissed: string[]; muted: string[] };

export const PREFERENCE_ACTIONS = ['dismiss', 'mute', 'unmute', 'restore'] as const;
export type PreferenceAction = (typeof PREFERENCE_ACTIONS)[number];

export const MAX_INSIGHT_ID_LENGTH = 160;
export const MAX_RULE_KIND_LENGTH = 64;
/** Oldest dismissals beyond this are dropped. */
export const MAX_DISMISSED = 1000;
export const MAX_MUTED = 100;

/** Insight ids: letters, digits and `_ - . :` (ids look like `kind:rec_ab12:2026-12-01`). */
const INSIGHT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;
/** Rule kinds: lower-case words joined by `_` (`price_increase`). */
const RULE_KIND_RE = /^[a-z][a-z0-9_]*$/;

export function isPreferenceAction(value: unknown): value is PreferenceAction {
  return typeof value === 'string' && (PREFERENCE_ACTIONS as readonly string[]).includes(value);
}

/** Null when valid, otherwise what is wrong with `key` for this action. */
export function preferenceKeyError(action: PreferenceAction, key: unknown): string | null {
  if (typeof key !== 'string' || key.length === 0) return 'key is required';
  if (action === 'dismiss' || action === 'restore') {
    if (key.length > MAX_INSIGHT_ID_LENGTH) return `key can be at most ${MAX_INSIGHT_ID_LENGTH} characters`;
    return INSIGHT_ID_RE.test(key) ? null : 'key may only contain letters, digits and _ - . :';
  }
  if (key.length > MAX_RULE_KIND_LENGTH) return `key can be at most ${MAX_RULE_KIND_LENGTH} characters`;
  return RULE_KIND_RE.test(key) ? null : 'key must be a rule kind such as price_increase';
}

export async function loadInsightPreferences(db: SpendingDb, userId: string): Promise<InsightPreferences> {
  const result = await db.query(
    `SELECT kind, key FROM insight_preferences WHERE user_id = $1 ORDER BY created_at, key`,
    [userId],
  );
  const out: InsightPreferences = { dismissed: [], muted: [] };
  for (const row of result.rows as Array<{ kind: string; key: string }>) {
    (row.kind === 'muted' ? out.muted : out.dismissed).push(String(row.key));
  }
  return out;
}

/** Apply one action (idempotent) and return the user's preferences. */
export async function applyPreferenceAction(
  db: SpendingDb,
  userId: string,
  action: PreferenceAction,
  key: string,
): Promise<InsightPreferences> {
  const kind = action === 'dismiss' || action === 'restore' ? 'dismissed' : 'muted';
  if (action === 'dismiss' || action === 'mute') {
    await db.query(
      `INSERT INTO insight_preferences (user_id, kind, key) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, kind, key) DO NOTHING`,
      [userId, kind, key],
    );
    // Keep the list bounded: the oldest entries go first.
    await db.query(
      `DELETE FROM insight_preferences
        WHERE user_id = $1 AND kind = $2
          AND key IN (
            SELECT key FROM insight_preferences
             WHERE user_id = $1 AND kind = $2
             ORDER BY created_at DESC, key DESC
            OFFSET $3
          )`,
      [userId, kind, kind === 'dismissed' ? MAX_DISMISSED : MAX_MUTED],
    );
  } else {
    await db.query(
      `DELETE FROM insight_preferences WHERE user_id = $1 AND kind = $2 AND key = $3`,
      [userId, kind, key],
    );
  }
  return loadInsightPreferences(db, userId);
}
