/**
 * Final-reply state machine (GLOSSARY: **final-reply**; ADR-0002).
 *
 * The platform's passive reply window is far shorter than a background command,
 * so every command answers "was the final reply sent" from `qq_commands` data
 * (migration 012) instead of from memory. This module is the only owner of that
 * knowledge: the eligibility predicate, the claim-before-send guard, `sending`
 * recovery, attempts/next-at bookkeeping, the terminal failure state and the
 * delivery counters read by `/api/qq/status`.
 *
 * What stays outside: the transport (`sendActive`) and the per-group
 * active-message quota/cooldown live in `active-message.ts`; the retry cap and
 * the deferral timing live in `workflow.ts`, which drives this module and never
 * writes these columns itself. `scripts/dev-finalizer.mjs` cannot import
 * TypeScript (it must survive a broken app build) and therefore mirrors the
 * predicate in `FINAL_REPLY_ELIGIBLE`; `server/test/88-final-reply.test.ts`
 * asserts the two literals are identical.
 *
 * Outcome vocabulary (one row): `none` → `pending` → `sending` → `sent`, with
 * `pending` + `next_at` for a scheduled retry/quota backoff, `failed` once the
 * attempt cap is reached, and `skipped` when there was nothing to say.
 */

import { all, get, run } from '../../db/index.ts';

/**
 * The one eligibility predicate: only an unsent row may be (re)written or
 * claimed. Kept as an SQL fragment so every statement shares the same wording.
 */
export const FINAL_REPLY_ELIGIBLE = 'final_reply_sent = 0';

/**
 * A claim older than this belongs to a sender that no longer exists (crash,
 * kill -9, host reboot). A fresh claim is `busy`: another flusher is mid-send.
 */
export const FINAL_REPLY_SENDING_RECOVERY_MS = 5 * 60 * 1000;

const FINAL_REPLY_RETRY_MS_DEFAULT = 30_000;

function nowIso(): string {
  return new Date().toISOString();
}

/** Positive integer env override (tests use tiny values); blank/invalid keeps default. */
function retryDelayMs(): number {
  const raw = process.env.QQ_FINAL_REPLY_RETRY_MS;
  if (raw === undefined || raw.trim() === '') return FINAL_REPLY_RETRY_MS_DEFAULT;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : FINAL_REPLY_RETRY_MS_DEFAULT;
}

/** Everything the delivery orchestrator may read; no other shape is exposed. */
export interface FinalReplySnapshot {
  commandId: number;
  groupOpenId: string;
  text: string | null;
  /** 1 once the reply is finalised (sent or skipped). */
  sent: number;
  /** `none` / `pending` / `sending` / `sent` / `skipped` / `failed`. */
  state: string;
  attempts: number;
  /** Earliest retry time (ISO); `null` means "due now". */
  nextAt: string | null;
  updatedAt: string;
}

export interface FinalReplyDeliveryStats {
  pending: number;
  sending: number;
  failed: number;
  sent: number;
  skipped: number;
  oldestPendingAt: string | null;
}

/** Exhausted-vs-retry distinction for a failed send: see the two verbs below. */
export interface FinalReplyDeferral {
  /** Earliest retry time (ISO). */
  nextAt: string;
  /** Produced attempts after this send; omitted when no send was made. */
  attempts?: number;
  /** Sanitized failure text for the audit column. */
  error?: string;
}

export function readFinalReply(commandId: number): FinalReplySnapshot | null {
  const row = get<{
    id: number;
    group_openid: string;
    final_reply_text: string | null;
    final_reply_sent: number;
    final_reply_state: string;
    final_reply_attempts: number;
    final_reply_next_at: string | null;
    updated_at: string;
  }>(
    `SELECT id, group_openid, final_reply_text, final_reply_sent, final_reply_state,
            final_reply_attempts, final_reply_next_at, updated_at
       FROM qq_commands WHERE id = ?`,
    commandId,
  );
  if (!row) return null;
  return {
    commandId: Number(row.id),
    groupOpenId: String(row.group_openid),
    text: row.final_reply_text ?? null,
    sent: Number(row.final_reply_sent ?? 0),
    state: String(row.final_reply_state ?? 'none'),
    attempts: Number(row.final_reply_attempts ?? 0),
    nextAt: row.final_reply_next_at ?? null,
    updatedAt: String(row.updated_at ?? ''),
  };
}

/** Options of `enqueueFinalReply`; see `resetAttempts`. */
export interface FinalReplyEnqueueOptions {
  /**
   * Zero `final_reply_attempts` and clear `final_reply_error`. Off by default:
   * enqueueing text must not hand an exhausted command a fresh retry budget.
   * The dev-notify writer passes `true` (its historic behaviour).
   */
  resetAttempts?: boolean;
}

/**
 * Write (or replace) the pending final reply. Only the text, the state and the
 * retry slot move; the attempt budget is preserved unless `resetAttempts` is
 * explicitly requested.
 * Returns false when the command already has a final reply or does not exist:
 * the caller therefore cannot resurrect a delivered command.
 */
export function enqueueFinalReply(
  commandId: number,
  text: string,
  options: FinalReplyEnqueueOptions = {},
): boolean {
  const reset = options.resetAttempts === true;
  const sets = [
    'final_reply_text = ?',
    "final_reply_state = 'pending'",
    'final_reply_next_at = NULL',
  ];
  const params: (string | number | null)[] = [text];
  if (reset) {
    sets.push('final_reply_attempts = 0', 'final_reply_error = NULL');
  }
  sets.push('updated_at = ?');
  params.push(nowIso(), commandId);
  const result = run(
    `UPDATE qq_commands SET ${sets.join(', ')} WHERE id = ? AND ${FINAL_REPLY_ELIGIBLE}`,
    ...params,
  );
  return result.changes === 1;
}

/**
 * Claim the row for sending (the only guard against a double send).
 *
 * `sent` means the reply is already finalised, `missing` that the command row
 * does not exist, and `busy` that a live sender holds the claim. A claim left in
 * `sending` past `FINAL_REPLY_SENDING_RECOVERY_MS` is taken over, so a crashed
 * process cannot park a command forever.
 */
export function claimFinalReply(
  commandId: number,
): 'claimed' | 'sent' | 'busy' | 'missing' {
  const row = get<{
    final_reply_sent: number;
    final_reply_state: string;
    updated_at: string;
  }>(
    `SELECT final_reply_sent, final_reply_state, updated_at
       FROM qq_commands WHERE id = ?`,
    commandId,
  );
  if (!row) return 'missing';
  if (Number(row.final_reply_sent) !== 0 || row.final_reply_state === 'sent') return 'sent';

  if (row.final_reply_state === 'sending') {
    const updatedAt = Date.parse(String(row.updated_at ?? ''));
    const heldMs = Date.now() - updatedAt;
    if (!Number.isFinite(updatedAt) || heldMs < FINAL_REPLY_SENDING_RECOVERY_MS) return 'busy';
    // Compare-and-swap on the stale timestamp: only one flusher takes it over.
    const takeover = run(
      `UPDATE qq_commands SET final_reply_state = 'sending', updated_at = ?
        WHERE id = ? AND ${FINAL_REPLY_ELIGIBLE} AND final_reply_state = 'sending'
          AND updated_at = ?`,
      nowIso(),
      commandId,
      row.updated_at,
    );
    return takeover.changes === 1 ? 'claimed' : 'busy';
  }

  const claimed = run(
    `UPDATE qq_commands SET final_reply_state = 'sending', updated_at = ?
      WHERE id = ? AND ${FINAL_REPLY_ELIGIBLE} AND final_reply_state != 'sending'`,
    nowIso(),
    commandId,
  );
  return claimed.changes === 1 ? 'claimed' : 'busy';
}

/** Final delivery succeeded: `sent=1`, attempts recorded, retry cleared. */
export function markFinalReplySent(commandId: number, attempts: number): void {
  run(
    `UPDATE qq_commands
        SET final_reply_sent = 1, final_reply_state = 'sent', final_reply_attempts = ?,
            final_reply_error = NULL, final_reply_at = ?, final_reply_next_at = NULL, updated_at = ?
      WHERE id = ?`,
    attempts,
    nowIso(),
    nowIso(),
    commandId,
  );
}

/**
 * A failed attempt that still has budget: keep `pending` and schedule the retry
 * `QQ_FINAL_REPLY_RETRY_MS` from now (0 = due immediately, used by tests).
 */
export function markFinalReplyFailed(commandId: number, attempts: number, error: string): void {
  run(
    `UPDATE qq_commands
        SET final_reply_state = 'pending', final_reply_attempts = ?, final_reply_error = ?,
            final_reply_next_at = ?, updated_at = ?
      WHERE id = ?`,
    attempts,
    error,
    new Date(Date.now() + retryDelayMs()).toISOString(),
    nowIso(),
    commandId,
  );
}

/**
 * The attempt cap is reached: observable terminal `failed` state with no
 * `next_at`, so the flusher never picks the row again.
 */
export function markFinalReplyExhausted(commandId: number, attempts: number, error: string): void {
  run(
    `UPDATE qq_commands
        SET final_reply_state = 'failed', final_reply_attempts = ?, final_reply_error = ?,
            final_reply_next_at = NULL, updated_at = ?
      WHERE id = ?`,
    attempts,
    error,
    nowIso(),
    commandId,
  );
}

/**
 * Keep the row `pending` and push its earliest retry time out. Used for the
 * pre-claim wait (already scheduled / group backoff) and for a quota backoff
 * after a failed active send, which also records the attempt.
 */
export function deferFinalReply(commandId: number, deferral: FinalReplyDeferral): void {
  const sets = ["final_reply_state = 'pending'"];
  const params: (string | number | null)[] = [];
  if (deferral.attempts !== undefined) {
    sets.push('final_reply_attempts = ?');
    params.push(deferral.attempts);
  }
  if (deferral.error !== undefined) {
    sets.push('final_reply_error = ?');
    params.push(deferral.error);
  }
  sets.push('final_reply_next_at = ?', 'updated_at = ?');
  params.push(deferral.nextAt, nowIso(), commandId);
  run(`UPDATE qq_commands SET ${sets.join(', ')} WHERE id = ?`, ...params);
}

/** Nothing to say: mark the command finalised without touching the transport. */
export function skipFinalReply(commandId: number): void {
  run(
    `UPDATE qq_commands
        SET final_reply_sent = 1, final_reply_state = 'skipped', final_reply_at = ?, updated_at = ?
      WHERE id = ? AND ${FINAL_REPLY_ELIGIBLE}`,
    nowIso(),
    nowIso(),
    commandId,
  );
}

/** Command ids whose retry is due, oldest first (the flusher's work list). */
export function dueFinalReplyIds(limit: number): number[] {
  return all<{ id: number }>(
    `SELECT id FROM qq_commands
      WHERE ${FINAL_REPLY_ELIGIBLE} AND final_reply_state = 'pending'
        AND (final_reply_next_at IS NULL OR final_reply_next_at <= ?)
      ORDER BY id ASC LIMIT ?`,
    nowIso(),
    limit,
  ).map((row) => Number(row.id));
}

/**
 * Startup recovery: a crash during send leaves rows in `sending` with no live
 * sender. Return how many were handed back to `pending`.
 */
export function recoverSendingFinalReplies(): number {
  return run(
    `UPDATE qq_commands SET final_reply_state = 'pending', updated_at = ?
      WHERE ${FINAL_REPLY_ELIGIBLE} AND final_reply_state = 'sending'`,
    nowIso(),
  ).changes;
}

/** Delivery counters for `/api/qq/status`; never contains message text. */
export function finalReplyStats(): FinalReplyDeliveryStats {
  const row = get<{
    pending: number;
    sending: number;
    failed: number;
    sent: number;
    skipped: number;
    oldest: string | null;
  }>(
    `SELECT
       SUM(CASE WHEN ${FINAL_REPLY_ELIGIBLE} AND final_reply_state = 'pending' THEN 1 ELSE 0 END) AS pending,
       SUM(CASE WHEN ${FINAL_REPLY_ELIGIBLE} AND final_reply_state = 'sending' THEN 1 ELSE 0 END) AS sending,
       SUM(CASE WHEN ${FINAL_REPLY_ELIGIBLE} AND final_reply_state = 'failed' THEN 1 ELSE 0 END) AS failed,
       SUM(CASE WHEN final_reply_sent = 1 AND final_reply_state != 'skipped' THEN 1 ELSE 0 END) AS sent,
       SUM(CASE WHEN final_reply_state = 'skipped' THEN 1 ELSE 0 END) AS skipped,
       MIN(CASE WHEN ${FINAL_REPLY_ELIGIBLE} THEN created_at END) AS oldest
     FROM qq_commands`,
  );
  return {
    pending: Number(row?.pending ?? 0),
    sending: Number(row?.sending ?? 0),
    failed: Number(row?.failed ?? 0),
    sent: Number(row?.sent ?? 0),
    skipped: Number(row?.skipped ?? 0),
    oldestPendingAt: row?.oldest ?? null,
  };
}
