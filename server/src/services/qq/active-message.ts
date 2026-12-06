/**
 * Active-message policy layer (GLOSSARY: **active-message**; ADR-0002, ADR-0005).
 *
 * The platform gives one active-message quota per group, so the cooldown after
 * `40034105` / `40034100`, the per-group daily cap, the optional text dedupe and
 * the `qq_replies` sequencing live here instead of in every sender. Callers keep
 * their own intent — progress picks milestones, `final-reply.ts` owns the
 * exactly-once state machine (ADR-0002), alerts keep queue/priority/dedupe — and
 * hand the decision "may this text go out now" to this module.
 *
 * Transport seam: `official.ts` (real network) and the disabled stub in
 * `transport.ts` are the two adapters, reached through `getQqTransport()`.
 *
 * Outcomes:
 *  - `sent`: the platform accepted the message;
 *  - `deferred`: a policy suppressed it (cooldown, throttle, daily cap, dedupe)
 *    and no quota was spent — retrying immediately is pointless;
 *  - `quota`: the platform rejected it with a documented active-message code and
 *    the group is now cooling down;
 *  - `failed`: anything else.
 *
 * Alerts must treat `deferred` / `quota` as "keep it queued", never as a final
 * failure (ADR-0005). Everything a caller needs to persist, log or render is in
 * the single `ActiveSendResult` value: the platform failure detail (code +
 * documented spec), the deferral reason and the accepted message id. There is no
 * callback bag to read afterwards.
 */

import { get, run } from '../../db/index.ts';
import { recordEvent } from '../../events.ts';
import { nowIso } from '../../lib/util.ts';
import { sanitizeReplyText } from './commands.ts';
import {
  getQqTransport,
  type QqFailure,
  type QqFailureKind,
  type QqSendResult,
} from './transport.ts';

/** Why a policy suppressed a send (callers pick a retry horizon per reason). */
export type ActiveDeferralReason = 'cooldown' | 'throttle' | 'daily_cap' | 'duplicate';

/** Why a send failed, for callers that render or persist the reason. */
export interface ActiveSendFailure {
  /** Platform code carried by the transport's classified failure. */
  code: number | null;
  /** Sanitized error text (plain text, no URLs/paths/secrets). */
  error: string;
  /** Classification reported by the transport; `null` when it carried none. */
  kind: QqFailureKind | null;
  /** User-facing next step from the platform table (null when undocumented). */
  actionable: string | null;
  /**
   * Present ⇔ the platform asked us to back off active pushes. This is the
   * quota signal (the table only sets it on the documented quota/permission
   * codes), so no code comparison happens here.
   */
  retryActiveAfterMs: number | null;
}

/**
 * One value for one send attempt. `deferred` never touched the transport and
 * spends no quota; `quota` is a documented active-message rejection that armed
 * the shared cooldown; `failed` is any other error.
 */
export type ActiveSendResult =
  | { outcome: 'sent'; messageId?: string }
  | { outcome: 'deferred'; reason: ActiveDeferralReason }
  | { outcome: 'quota' | 'failed'; failure: ActiveSendFailure };

export interface ActiveSendPolicy {
  /** Minimum gap between two sends to the same group (default 0 = no throttle). */
  throttleMs?: number;
  /** Active messages allowed per group per UTC day (default 1000; 0 = unlimited). */
  dailyLimit?: number;
  /** Suppress a text that was already delivered successfully today. */
  dedupeText?: boolean;
  /**
   * Override the per-code cooldown (`retryActiveAfterMs`) after a quota
   * rejection. Tests use it; production leaves it undefined so `official.ts`
   * values win.
   */
  quotaCooldownMs?: number;
  /**
   * Clock override. Alerts schedule sends in a simulated time domain; the
   * cooldown must be armed and read in that same domain.
   */
  now?: () => number;
  /**
   * Diagnostic probe (settings page "发送测试消息"): skip the suppression checks
   * (cooldown, throttle, cap, dedupe) but still classify the result, arm the
   * cooldown and audit it. Without this the operator could not re-check the
   * platform after fixing a permission problem.
   */
  probe?: boolean;
}

/** Per-group daily quota fallback (the platform limit is not published). */
const DEFAULT_DAILY_LIMIT = 1000;
/** Used when neither the policy nor `QQ_PLATFORM_ERRORS` says how long to wait. */
const FALLBACK_QUOTA_COOLDOWN_MS = 30 * 60 * 1000;
/** Upper bound for a suppression horizon (re-check at most every 30 minutes). */
const MAX_DEFER_HORIZON_MS = 30 * 60 * 1000;
/** Lower bound so a deferral never turns into a per-tick re-poll. */
const MIN_DEFER_HORIZON_MS = 5 * 60 * 1000;

function nextUtcMidnightMs(nowMs: number): number {
  const date = new Date(nowMs);
  date.setUTCHours(24, 0, 0, 0);
  return date.getTime();
}

/**
 * How long a caller should wait before retrying a deferred send — one answer per
 * reason, exhaustive (the switch has no default, so a new reason stops `tsc`):
 *
 *  - `daily_cap`: never re-polled on the next tick (the cap only resets at UTC
 *    midnight), so `min(next UTC midnight, now + 30min)` floored at five minutes;
 *  - `throttle`: the throttle window itself (60s);
 *  - `cooldown`: the group's *real* remaining cooldown — the cooldown map lives in
 *    this module, so the caller does not need a second read (S9a/S4: the caller
 *    used to special-case `cooldown` with `activeCooldownRemaining`);
 *  - `duplicate`: the dedupe window (30min).
 */
export function activeDeferHorizonMs(
  reason: ActiveDeferralReason,
  groupOpenId?: string,
  nowMs = Date.now(),
): number {
  switch (reason) {
    case 'daily_cap': {
      const untilMidnight = nextUtcMidnightMs(nowMs) - nowMs;
      return Math.max(
        MIN_DEFER_HORIZON_MS,
        Math.min(untilMidnight, MAX_DEFER_HORIZON_MS),
      );
    }
    case 'throttle':
      return 60_000;
    case 'cooldown': {
      // Without a group there is no cooldown to read; the lower bound keeps a
      // caller from turning this into a per-tick re-poll (no production path
      // reaches it — `sendActiveOnce` always knows its group).
      if (groupOpenId === undefined) return MIN_DEFER_HORIZON_MS;
      return Math.max(1, cooldownRemainingAt(groupOpenId, nowMs));
    }
    case 'duplicate':
      return MAX_DEFER_HORIZON_MS;
  }
}

interface CooldownEntry {
  /** Clock reading that armed this cooldown (detects a rolled-back clock). */
  startedAt: number;
  until: number;
}

/** group_openid → active-message cooldown after a quota/permission rejection. */
const cooldowns = new Map<string, CooldownEntry>();
/** Groups already audited in the current cooldown episode (one event, not a stream). */
const cooldownAudited = new Set<string>();
/** group_openid → epoch ms of the last successful active message (throttle). */
const lastSentAt = new Map<string, number>();
/** `${group}|${utcDay}` → active messages sent without a command row (alerts). */
const anonymousSends = new Map<string, number>();
/** `${group}|${utcDay}` → texts delivered for a group outside a command thread. */
const deliveredTexts = new Map<string, Set<string>>();

function utcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * Remaining cooldown for a group. A clock reading before the arming time is a
 * different timeline (test simulation or a backwards clock jump), so the entry
 * is dropped instead of blocking every sender for an unknowable duration.
 */
function cooldownRemainingAt(groupOpenId: string, nowMs: number): number {
  const entry = cooldowns.get(groupOpenId);
  if (!entry) return 0;
  if (nowMs < entry.startedAt) {
    cooldowns.delete(groupOpenId);
    cooldownAudited.delete(groupOpenId);
    return 0;
  }
  if (entry.until <= nowMs) {
    cooldowns.delete(groupOpenId);
    cooldownAudited.delete(groupOpenId);
    return 0;
  }
  return entry.until - nowMs;
}

/** Cooldown left for a group in wall-clock terms (`0` when sends may proceed). */
export function activeCooldownRemaining(groupOpenId: string): number {
  return cooldownRemainingAt(groupOpenId, Date.now());
}

/**
 * Single writer of `qq_replies` (and therefore of `MAX(msg_seq)+1`).
 *
 * The audit trail is shared with passive replies, so `workflow.ts` appends its
 * passive rows here too: exactly one place allocates the sequence, and no two
 * senders can hand out the same `msg_seq` for one command.
 */
export function appendQqReply(input: {
  commandId: number;
  kind: 'passive' | 'active';
  text: string;
  ok: boolean;
  error: string | null;
}): number {
  const row = get<{ seq: number }>(
    'SELECT COALESCE(MAX(msg_seq), 0) + 1 AS seq FROM qq_replies WHERE command_id = ?',
    input.commandId,
  );
  const seq = Number(row?.seq ?? 1);
  run(
    `INSERT INTO qq_replies (command_id, msg_seq, kind, text, ok, error, sent_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    input.commandId,
    seq,
    input.kind,
    input.text,
    input.ok ? 1 : 0,
    input.error,
    nowIso(),
  );
  return seq;
}

function activeSentToday(groupOpenId: string, nowMs: number): number {
  const day = utcDay(nowMs);
  const row = get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM qq_replies r
     JOIN qq_commands c ON c.id = r.command_id
     WHERE r.kind = 'active' AND c.group_openid = ? AND r.sent_at >= ?`,
    groupOpenId,
    `${day}T00:00:00.000Z`,
  );
  return Number(row?.n ?? 0) + (anonymousSends.get(`${groupOpenId}|${day}`) ?? 0);
}

function textAlreadyDelivered(
  groupOpenId: string,
  text: string,
  commandId: number | null,
  nowMs: number,
): boolean {
  if (commandId !== null) {
    // Cross-process/restart dedupe: same audit row means it was already sent.
    const row = get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM qq_replies WHERE command_id = ? AND kind = 'active' AND text = ? AND ok = 1",
      commandId,
      text,
    );
    return Number(row?.n ?? 0) > 0;
  }
  return deliveredTexts.get(`${groupOpenId}|${utcDay(nowMs)}`)?.has(text) ?? false;
}

/**
 * Read the transport's classified failure once. No code is re-parsed here: a
 * result without `failure` was never classified, and stays unclassified (the
 * `null` fields keep the wire shape unchanged for such results).
 */
function failureOf(result: QqSendResult): ActiveSendFailure {
  const platform: QqFailure | undefined = result.failure;
  const message = platform === undefined ? String(result.error ?? '') : platform.message;
  return {
    code: platform?.code ?? null,
    error: sanitizeReplyText(String(message ?? '') || '发送失败', 200),
    kind: platform?.kind ?? null,
    actionable: platform?.actionable ?? null,
    retryActiveAfterMs: platform?.retryActiveAfterMs ?? null,
  };
}

/**
 * Arm the shared cooldown and audit the degradation once per episode. The value
 * comes from the platform table (`official.ts`'s per-code `retryActiveAfterMs`),
 * so a future platform change updates every sender at once.
 */
function armCooldown(
  groupOpenId: string,
  nowMs: number,
  failure: ActiveSendFailure,
  overrideMs: number | undefined,
): void {
  const cooldownMs = Math.max(
    0,
    overrideMs ?? failure.retryActiveAfterMs ?? FALLBACK_QUOTA_COOLDOWN_MS,
  );
  const previous = cooldowns.get(groupOpenId);
  const wasCooling =
    previous !== undefined && nowMs >= previous.startedAt && previous.until > nowMs;
  cooldowns.set(groupOpenId, { startedAt: nowMs, until: nowMs + cooldownMs });
  if (wasCooling || cooldownAudited.has(groupOpenId)) return;
  cooldownAudited.add(groupOpenId);
  try {
    recordEvent({
      severity: 'warning',
      category: 'qq',
      message: `QQ 主动消息受限${failure.code === null ? '' : `（code ${failure.code}）`}，该群暂停主动推送 ${Math.max(
        1,
        Math.round(cooldownMs / 60_000),
      )} 分钟；被动回复不受影响`,
      data: {
        code: failure.code,
        groupOpenId,
        backoffMs: cooldownMs,
      },
    });
  } catch {
    /* observability must never break delivery */
  }
}

/**
 * Daily bookkeeping for sends without a command row (alerts, test message):
 * they are invisible to the `qq_replies` count, so count them here. Older days
 * for the same group are dropped so the maps cannot grow per group per day.
 */
function rememberAnonymousSend(groupOpenId: string, day: string, text: string): void {
  const today = `${groupOpenId}|${day}`;
  for (const key of anonymousSends.keys()) {
    if (key.startsWith(`${groupOpenId}|`) && key !== today) anonymousSends.delete(key);
  }
  for (const key of deliveredTexts.keys()) {
    if (key.startsWith(`${groupOpenId}|`) && key !== today) deliveredTexts.delete(key);
  }
  anonymousSends.set(today, (anonymousSends.get(today) ?? 0) + 1);
  const texts = deliveredTexts.get(today) ?? new Set<string>();
  texts.add(text);
  deliveredTexts.set(today, texts);
}

async function postActive(groupOpenId: string, text: string): Promise<QqSendResult> {
  try {
    return await getQqTransport().sendActive(groupOpenId, text);
  } catch (error) {
    return {
      ok: false,
      passive: false,
      error: (error as Error)?.message ?? 'send failed',
    };
  }
}

/**
 * Send one active message through the shared policy. Never throws: transport and
 * audit failures are reported through the result value so a milestone, an alert
 * or a final reply can never break the caller's pipeline.
 */
export async function sendActiveOnce(input: {
  groupOpenId: string;
  text: string;
  commandId?: number | null;
  policy?: ActiveSendPolicy;
}): Promise<ActiveSendResult> {
  const policy = input.policy ?? {};
  const groupOpenId = String(input.groupOpenId ?? '');
  const text = String(input.text ?? '');
  const commandId = input.commandId ?? null;
  const nowMs = policy.now?.() ?? Date.now();
  if (groupOpenId === '' || text.trim() === '') {
    return {
      outcome: 'failed',
      failure: {
        code: null,
        error: '发送目标或内容为空',
        kind: null,
        actionable: null,
        retryActiveAfterMs: null,
      },
    };
  }
  const probe = policy.probe === true;

  // One shared quota: an armed cooldown defers every sender (ADR-0005).
  if (!probe && cooldownRemainingAt(groupOpenId, nowMs) > 0) {
    return { outcome: 'deferred', reason: 'cooldown' };
  }

  const throttleMs = Math.max(0, policy.throttleMs ?? 0);
  if (!probe && throttleMs > 0) {
    const last = lastSentAt.get(groupOpenId);
    if (last !== undefined && nowMs - last < throttleMs) {
      return { outcome: 'deferred', reason: 'throttle' };
    }
  }

  const dailyLimit = Math.max(0, policy.dailyLimit ?? DEFAULT_DAILY_LIMIT);
  if (!probe && dailyLimit > 0 && activeSentToday(groupOpenId, nowMs) >= dailyLimit) {
    return { outcome: 'deferred', reason: 'daily_cap' };
  }

  if (
    !probe &&
    policy.dedupeText === true &&
    textAlreadyDelivered(groupOpenId, text, commandId, nowMs)
  ) {
    return { outcome: 'deferred', reason: 'duplicate' };
  }

  const result = await postActive(groupOpenId, text);
  const failure = result.ok === true ? null : failureOf(result);

  if (failure === null) {
    lastSentAt.set(groupOpenId, nowMs);
    cooldowns.delete(groupOpenId);
    cooldownAudited.delete(groupOpenId);
    if (commandId === null) {
      rememberAnonymousSend(groupOpenId, utcDay(nowMs), text);
    } else {
      appendReplySafely({
        commandId,
        kind: 'active',
        text,
        ok: true,
        error: null,
      });
    }
    return result.messageId === undefined
      ? { outcome: 'sent' }
      : { outcome: 'sent', messageId: result.messageId };
  }

  if (commandId !== null) {
    appendReplySafely({ commandId, kind: 'active', text, ok: false, error: failure.error });
  }
  // Quota hit = the platform told us how long to stay quiet (documented codes
  // 40034105 / 40034100 are the only table entries carrying that horizon).
  if (failure.retryActiveAfterMs !== null) {
    armCooldown(groupOpenId, nowMs, failure, policy.quotaCooldownMs);
    return { outcome: 'quota', failure };
  }
  return { outcome: 'failed', failure };
}

/** Audit rows are diagnostics: a write failure must not change the outcome. */
function appendReplySafely(input: {
  commandId: number;
  kind: 'passive' | 'active';
  text: string;
  ok: boolean;
  error: string | null;
}): void {
  try {
    appendQqReply(input);
  } catch {
    /* audit failures must not break delivery */
  }
}

export function resetActiveMessageStateForTests(): void {
  cooldowns.clear();
  cooldownAudited.clear();
  lastSentAt.clear();
  anonymousSends.clear();
  deliveredTexts.clear();
}
