/**
 * Self-serve account deletion (POST /account/delete).
 *
 * Order, and what a failure at each step means:
 *
 *   1. Check the Clerk secret is configured. If not, stop: nothing has been
 *      touched (503). Deleting the data but leaving the sign-in would be the
 *      worst half-state, so it is ruled out before any change.
 *   2. End the links at the source, best effort: remove each Plaid item at
 *      Plaid, revoke each Google grant. A failure is counted and logged
 *      (Plaid's item id, never a token) and does not stop the deletion.
 *   3. One transaction: delete every row the user owns and store the optional
 *      feedback anonymously. If it fails nothing local changed (500) and the
 *      request can be repeated.
 *   4. Delete the Clerk user (Backend API). If that fails the data is already
 *      gone; the answer says `identityDeleted: false` and the same request
 *      can be repeated: steps 2 and 3 find nothing and step 4 runs again.
 *
 * Clerk then sends `user.deleted` to the webhook, which finds no user row and
 * does nothing. Repeating the whole request is safe (idempotent); feedback is
 * only stored by the call that actually deletes the rows.
 */
import { withTransaction, type SpendingPool } from '../spending/db.js';
import { deleteUserRows, revokeUserConnections, type RevokeDeps, type RevokeSummary } from './userData.js';

export const DELETE_CONFIRMATION = 'DELETE';

/** Reason codes the client may send. Anything else is rejected. */
export const DELETION_REASONS = [
  'no_longer_needed',
  'missing_features',
  'too_complicated',
  'data_problems',
  'privacy_concerns',
  'switched_service',
  'other',
] as const;
export type DeletionReason = (typeof DELETION_REASONS)[number];

export const MAX_COMMENT_LENGTH = 500;

export type DeleteRequest = { reason: DeletionReason | null; comment: string | null };

/** Validate the request body. Returns the message for a 400 when invalid. */
export function parseDeleteRequest(body: Record<string, unknown> | null): { ok: true; value: DeleteRequest } | { ok: false; message: string } {
  if (!body) return { ok: false, message: 'Invalid JSON body' };
  if (body.confirm !== DELETE_CONFIRMATION) return { ok: false, message: 'confirm must be DELETE' };
  let reason: DeletionReason | null = null;
  if (body.reason != null && body.reason !== '') {
    if (typeof body.reason !== 'string' || !(DELETION_REASONS as readonly string[]).includes(body.reason)) {
      return { ok: false, message: `reason must be one of ${DELETION_REASONS.join(', ')}` };
    }
    reason = body.reason as DeletionReason;
  }
  let comment: string | null = null;
  if (body.comment != null && body.comment !== '') {
    if (typeof body.comment !== 'string') return { ok: false, message: 'comment must be text' };
    if (body.comment.length > MAX_COMMENT_LENGTH) {
      return { ok: false, message: `comment can be at most ${MAX_COMMENT_LENGTH} characters` };
    }
    comment = body.comment.trim() || null;
  }
  return { ok: true, value: { reason, comment } };
}

/**
 * Feedback is stored with no link to the person. Free text can still carry
 * one, so e-mail addresses and long digit runs (phone, account numbers) are
 * blanked before it is saved.
 */
export function anonymizeComment(comment: string): string {
  return comment
    .replace(/[^\s@<>()]+@[^\s@<>()]+\.[A-Za-z0-9]+/g, '[email]')
    .replace(/\d(?:[\s-]?\d){5,}/g, '[number]')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .trim()
    .slice(0, MAX_COMMENT_LENGTH);
}

export type ClerkDeleteResult = 'deleted' | 'not_found' | 'failed';

/** Delete a Clerk user through the Backend API. Never throws. */
export async function deleteClerkUser(
  secretKey: string,
  userId: string,
  fetchFn: (url: string, init?: RequestInit) => Promise<Response> = fetch,
): Promise<ClerkDeleteResult> {
  try {
    const res = await fetchFn(`https://api.clerk.com/v1/users/${encodeURIComponent(userId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${secretKey}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) return 'deleted';
    if (res.status === 404) return 'not_found';
    console.error('account delete: Clerk answered', { status: res.status });
    return 'failed';
  } catch (error) {
    console.error('account delete: Clerk request failed', { name: (error as Error)?.name });
    return 'failed';
  }
}

export type DeleteAccountResult = {
  /** The user's rows are gone (now or on an earlier call). */
  deleted: true;
  /** False when Clerk could not be reached: repeat the request. */
  identityDeleted: boolean;
  sources: RevokeSummary;
};

export type DeleteAccountDeps = RevokeDeps & {
  deleteIdentity: (userId: string) => Promise<ClerkDeleteResult>;
};

export async function deleteAccount(
  pool: SpendingPool,
  userId: string,
  request: DeleteRequest,
  deps: DeleteAccountDeps,
): Promise<DeleteAccountResult> {
  const sources = await revokeUserConnections(pool, userId, deps);

  await withTransaction(pool, async (db) => {
    const { userDeleted } = await deleteUserRows(db, userId);
    // Only the call that removes the user stores feedback, so a retry adds nothing.
    if (userDeleted && (request.reason !== null || request.comment !== null)) {
      await db.query(`INSERT INTO account_deletion_feedback (reason, comment) VALUES ($1, $2)`, [
        request.reason,
        request.comment === null ? null : anonymizeComment(request.comment) || null,
      ]);
    }
  });

  const identity = await deps.deleteIdentity(userId);
  return { deleted: true, identityDeleted: identity !== 'failed', sources };
}
