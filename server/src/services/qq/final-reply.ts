/**
 * Final-reply state machine (GLOSSARY: **final-reply**; ADR-0002).
 *
 * The platform's passive reply window is far shorter than a background command,
 * so every command answers "was the final reply sent" from `qq_commands` data
 * (migration 012) instead of from memory. This module is the only owner of that
 * knowledge: the eligibility predicate, the claim-before-send guard, `sending`
 * recovery, the settlement of a transport outcome, the attempt cap, every retry
 * timestamp (including the quota backoff) and the delivery counters read by
 * `/api/qq/status`.
 *
 * What stays outside: the transport (`sendActive`) and the per-group
 * active-message quota/cooldown live in `active-message.ts`. `workflow.ts`
 * drives this module and only reports what the transport did — `sent`, a real
 * `failed` attempt, a `quota_deferred` refusal (plus the cooldown it must wait)
 * or a `deferred` policy wait. It never computes attempts, the attempt cap or a
 * `next_at`; `settleFinalReply` decides `sent` / `pending(nextAt)` / `failed`.
 *
 * The eligibility predicate itself lives in `final-reply-predicate.mjs` so that
 * `scripts/dev-finalizer.mjs` imports the same binding instead of mirroring the
 * literal.
 *
 * Outcome vocabulary (one row): `none` → `pending` → `sending` → `sent`, with
 * `pending` + `next_at` for a scheduled retry/quota backoff, `failed` once the
 * attempt cap is reached, and `skipped` when there was nothing to say.
 */

import { all, get, run } from '../../db/index.ts';

// Plain ESM, shared verbatim with `scripts/dev-finalizer.mjs`. The project
// tsconfig has no `allowJs`, so the value has no declaration file; the only
// thing this module needs from it is the string below.
// @ts-expect-error TS7016: dependency-free .mjs constant, deliberately not compiled.
import { FINAL_REPLY_ELIGIBLE as FINAL_REPLY_ELIGIBLE_PREDICATE } from './final-reply-predicate.mjs';

/**
 * The one eligibility predicate: only an unsent row may be (re)written or
 * claimed. Kept as an SQL fragment so every statement shares the same wording.
 */
export const FINAL_REPLY_ELIGIBLE: string = FINAL_REPLY_ELIGIBLE_PREDICATE;

/**
 * A claim older than this belongs to a sender that no longer exists (crash,
 * kill -9, host reboot). A fresh claim is `busy`: another flusher is mid-send.
 */
export const FINAL_REPLY_SENDING_RECOVERY_MS = 5 * 60 * 1000;

const FINAL_REPLY_RETRY_MS_DEFAULT = 30_000;
const FINAL_REPLY_MAX_ATTEMPTS_DEFAULT = 5;

function nowIso(): string {
  return new Date().toISOString();
}

/** Positive integer env override (tests use tiny values); blank/invalid keeps default. */
function envMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : fallback;
}

/** Spacing between two real delivery attempts (`QQ_FINAL_REPLY_RETRY_MS`). */
function retryDelayMs(): number {
  return envMs('QQ_FINAL_REPLY_RETRY_MS', FINAL_REPLY_RETRY_MS_DEFAULT);
}

/** How many real delivery attempts a command may burn (`QQ_FINAL_REPLY_MAX_ATTEMPTS`). */
function maxAttempts(): number {
  return Math.max(1, envMs('QQ_FINAL_REPLY_MAX_ATTEMPTS', FINAL_REPLY_MAX_ATTEMPTS_DEFAULT));
}

/** `ms` from now; 0 keeps the row due immediately (tests), never in the past. */
function dueAt(ms: number): string {
  return new Date(Date.now() + Math.max(0, Math.trunc(ms))).toISOString();
}

/** A compare-and-swap condition appended to the eligibility predicate. */
interface ExtraWhere {
  sql: string;
  params: (string | number | null)[];
}

/**
 * The only way this module writes a `qq_commands` row.
 *
 * Every transition carries `FINAL_REPLY_ELIGIBLE`, so a delivered row
 * (`final_reply_sent = 1`) can never be rewritten back to `pending`/`sending`,
 * no matter which function is called. `extraWhere` adds an atomic
 * compare-and-swap for the claim hand-over. Returns the number of rows changed;
 * 0 means the guard lost and nothing was written.
 */
function writeEligible(
  commandId: number,
  sets: string[],
  params: (string | number | null)[],
  extraWhere?: ExtraWhere,
): number {
  const where = extraWhere
    ? `${FINAL_REPLY_ELIGIBLE} AND ${extraWhere.sql}`
    : FINAL_REPLY_ELIGIBLE;
  return run(
    `UPDATE qq_commands SET ${sets.join(', ')}, updated_at = ?
      WHERE id = ? AND ${where}`,
    ...params,
    nowIso(),
    commandId,
    ...(extraWhere?.params ?? []),
  ).changes;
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

/**
 * What actually happened, reported by the delivery orchestrator. Facts only:
 * no attempt counts, no timestamps, no cap — those are this module's job.
 *
 *  - `sent`: the transport delivered the message;
 *  - `failed`: a real attempt was made and failed;
 *  - `quota_deferred`: a real attempt was refused by the group quota; the
 *    cooldown it has to wait is `backoffMs` (counts as an attempt);
 *  - `deferred`: nothing was attempted because the shared policy asked to wait
 *    `backoffMs` (cooldown / throttle / daily cap) — no attempt is spent.
 */
export type FinalReplyOutcome =
  | { status: 'sent' }
  | { status: 'failed'; error: string }
  | { status: 'quota_deferred'; backoffMs: number; error: string }
  | { status: 'deferred'; backoffMs: number };

/**
 * How a settlement left the row. `unchanged` means the guard won because the
 * row was already finalised (`final_reply_sent = 1`), `missing` that the
 * command row does not exist; neither writes anything.
 */
export interface FinalReplySettlement {
  status: 'sent' | 'pending' | 'failed' | 'unchanged' | 'missing';
  attempts: number;
  nextAt: string | null;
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
  const sets = [
    'final_reply_text = ?',
    "final_reply_state = 'pending'",
    'final_reply_next_at = NULL',
  ];
  const params: (string | number | null)[] = [text];
  if (options.resetAttempts === true) {
    sets.push('final_reply_attempts = 0', 'final_reply_error = NULL');
  }
  return writeEligible(commandId, sets, params) === 1;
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
    const takeover = writeEligible(
      commandId,
      ["final_reply_state = 'sending'"],
      [],
      { sql: "final_reply_state = 'sending' AND updated_at = ?", params: [row.updated_at] },
    );
    return takeover === 1 ? 'claimed' : 'busy';
  }

  const claimed = writeEligible(
    commandId,
    ["final_reply_state = 'sending'"],
    [],
    { sql: "final_reply_state != 'sending'", params: [] },
  );
  return claimed === 1 ? 'claimed' : 'busy';
}

/**
 * Settle one transport outcome — the single entry point of the state machine.
 *
 * The caller reports only what happened (`sent` / `failed` / `quota_deferred` /
 * `deferred`); this function decides the row:
 *
 *  - `sent` → `final_reply_sent = 1`, `state = 'sent'`, retry cleared;
 *  - a real attempt (`failed`, `quota_deferred`) increments `attempts`; a
 *    `failed` attempt that reaches the cap becomes the terminal `failed` state
 *    with `next_at = NULL`, every other real attempt stays `pending` with
 *    `next_at = now + QQ_FINAL_REPLY_RETRY_MS` (or the reported quota backoff);
 *  - `deferred` moves `next_at` out by the reported horizon without spending an
 *    attempt.
 *
 * Every branch writes through `writeEligible`, so a row that is already
 * finalised is left byte-identical (`status: 'unchanged'`).
 */
export function settleFinalReply(
  commandId: number,
  outcome: FinalReplyOutcome,
): FinalReplySettlement {
  const row = readFinalReply(commandId);
  if (row === null) return { status: 'missing', attempts: 0, nextAt: null };
  if (row.sent !== 0) {
    return { status: 'unchanged', attempts: row.attempts, nextAt: row.nextAt };
  }

  const unsettled = (): FinalReplySettlement => {
    // The guard lost (a concurrent settlement finalised the row first).
    const current = readFinalReply(commandId);
    return current === null
      ? { status: 'missing', attempts: 0, nextAt: null }
      : { status: 'unchanged', attempts: current.attempts, nextAt: current.nextAt };
  };

  if (outcome.status === 'sent') {
    const attempts = row.attempts + 1;
    const changed = writeEligible(
      commandId,
      [
        'final_reply_sent = 1',
        "final_reply_state = 'sent'",
        'final_reply_attempts = ?',
        'final_reply_error = NULL',
        'final_reply_at = ?',
        'final_reply_next_at = NULL',
      ],
      [attempts, nowIso()],
    );
    return changed === 1
      ? { status: 'sent', attempts, nextAt: null }
      : unsettled();
  }

  if (outcome.status === 'deferred') {
    const nextAt = dueAt(outcome.backoffMs);
    const changed = writeEligible(
      commandId,
      ["final_reply_state = 'pending'", 'final_reply_next_at = ?'],
      [nextAt],
    );
    return changed === 1
      ? { status: 'pending', attempts: row.attempts, nextAt }
      : unsettled();
  }

  const attempts = row.attempts + 1;
  if (outcome.status === 'quota_deferred') {
    // A refused attempt still spent one: record it, but the quota backoff (not
    // the retry interval, not the cap) decides when to try again.
    const nextAt = dueAt(outcome.backoffMs);
    const changed = writeEligible(
      commandId,
      [
        "final_reply_state = 'pending'",
        'final_reply_attempts = ?',
        'final_reply_error = ?',
        'final_reply_next_at = ?',
      ],
      [attempts, outcome.error, nextAt],
    );
    return changed === 1
      ? { status: 'pending', attempts, nextAt }
      : unsettled();
  }

  if (attempts >= maxAttempts()) {
    const changed = writeEligible(
      commandId,
      [
        "final_reply_state = 'failed'",
        'final_reply_attempts = ?',
        'final_reply_error = ?',
        'final_reply_next_at = NULL',
      ],
      [attempts, outcome.error],
    );
    return changed === 1
      ? { status: 'failed', attempts, nextAt: null }
      : unsettled();
  }

  const nextAt = dueAt(retryDelayMs());
  const changed = writeEligible(
    commandId,
    [
      "final_reply_state = 'pending'",
      'final_reply_attempts = ?',
      'final_reply_error = ?',
      'final_reply_next_at = ?',
    ],
    [attempts, outcome.error, nextAt],
  );
  return changed === 1
    ? { status: 'pending', attempts, nextAt }
    : unsettled();
}

/** Nothing to say: mark the command finalised without touching the transport. */
export function skipFinalReply(commandId: number): void {
  writeEligible(
    commandId,
    ['final_reply_sent = 1', "final_reply_state = 'skipped'", 'final_reply_at = ?'],
    [nowIso()],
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
