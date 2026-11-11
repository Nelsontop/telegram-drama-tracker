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
 * failure (ADR-0005). A failure detail (platform code + documented spec) is
 * handed to the caller through `policy.onFailure`, because the outcome itself is
 * deliberately coarse.
 */

import { get, run } from '../../db/index.ts';
import { recordEvent } from '../../events.ts';
import { nowIso } from '../../lib/util.ts';
import { sanitizeReplyText } from './commands.ts';
import {
  QQ_PLATFORM_ERRORS,
  isActiveBackoffCode,
  qqErrorCodeFromMessage,
  type QqFailureKind,
} from './official.ts';
import { getQqTransport, type QqSendResult } from './transport.ts';

export type ActiveSendOutcome = 'sent' | 'deferred' | 'quota' | 'failed';

/** Why a policy suppressed a send (callers pick a retry horizon per reason). */
export type ActiveDeferralReason = 'cooldown' | 'throttle' | 'daily_cap' | 'duplicate';

/** Documented spec of a platform code (`official.ts` is the source of truth). */
type PlatformSpec = (typeof QQ_PLATFORM_ERRORS)[number];

/** Why a send failed, for callers that render or persist the reason. */
export interface ActiveSendFailure {
  /** Platform code parsed from the result; `null` when the failure carried none. */
  code: number | null;
  /** Sanitized error text (plain text, no URLs/paths/secrets). */
  error: string;
  /** Per-code values from `QQ_PLATFORM_ERRORS` (null for undocumented codes). */
  spec: PlatformSpec | null;
  /** Classification reported by the transport when the code is undocumented. */
  kind: QqFailureKind | null;
  actionable: string | null;
}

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
  /** Receives the classified failure for `quota` / `failed` outcomes. */
  onFailure?: (failure: ActiveSendFailure) => void;
  /** Receives the policy reason when the outcome is `deferred`. */
  onDeferred?: (reason: ActiveDeferralReason) => void;
  /** Receives the platform message id of an accepted send (diagnostics only). */
  onSent?: (messageId: string | undefined) => void;
  /**
   * Diagnostic probe (settings page "发送测试消息"): skip the suppression checks
   * (cooldown, throttle, cap, dedupe) but still classify the result, arm the
   * cooldown and audit it. Without this the operator could not re-check the
   * platform after fixing a permission problem.
   */
  probe?: boolean;
}

/**
 * Second return channel for the coarse outcome: `sendActiveOnce` stays a string
 * union, and callers that must persist or render the reason collect it here
 * (failure detail for `quota`/`failed`, deferral reason for `deferred`).
 */
export interface ActiveSendCapture {
  readonly onFailure: (failure: ActiveSendFailure) => void;
  readonly onDeferred: (reason: ActiveDeferralReason) => void;
  failure(): ActiveSendFailure | null;
  deferred(): ActiveDeferralReason | null;
}

export function captureActiveSend(): ActiveSendCapture {
  let capturedFailure: ActiveSendFailure | null = null;
  let capturedDeferral: ActiveDeferralReason | null = null;
  return {
    onFailure: (failure: ActiveSendFailure): void => {
      capturedFailure = failure;
    },
    onDeferred: (reason: ActiveDeferralReason): void => {
      capturedDeferral = reason;
    },
    failure: (): ActiveSendFailure | null => capturedFailure,
    deferred: (): ActiveDeferralReason | null => capturedDeferral,
  };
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
 * How long a caller should wait before retrying a deferred send. A daily-cap
 * deferral must not be re-polled on the next tick (the cap only resets at UTC
 * midnight), so it waits for `min(next UTC midnight, now + 30min)`, floored at
 * five minutes.
 */
export function activeDeferHorizonMs(
  reason: ActiveDeferralReason,
  nowMs = Date.now(),
): number {
  if (reason === 'daily_cap') {
    const untilMidnight = nextUtcMidnightMs(nowMs) - nowMs;
    return Math.max(
      MIN_DEFER_HORIZON_MS,
      Math.min(untilMidnight, MAX_DEFER_HORIZON_MS),
    );
  }
  if (reason === 'throttle') return 60_000;
  return MAX_DEFER_HORIZON_MS;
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

function classifyFailure(result: QqSendResult): ActiveSendFailure {
  const enriched = result as {
    errorCode?: string;
    errorKind?: QqFailureKind;
    actionable?: string;
  };
  const fromField =
    enriched.errorCode === undefined ? null : Number.parseInt(enriched.errorCode, 10);
  const code =
    fromField !== null && Number.isFinite(fromField)
      ? fromField
      : qqErrorCodeFromMessage(result.error);
  return {
    code,
    error: sanitizeReplyText(String(result.error ?? '') || '发送失败', 200),
    spec: code === null ? null : (QQ_PLATFORM_ERRORS[code] ?? null),
    kind: enriched.errorKind ?? null,
    actionable: enriched.actionable ?? null,
  };
}

/**
 * Arm the shared cooldown and audit the degradation once per episode. The value
 * comes from `official.ts`'s per-code `retryActiveAfterMs`, so a future platform
 * change updates every sender at once.
 */
function armCooldown(
  groupOpenId: string,
  nowMs: number,
  failure: ActiveSendFailure,
  overrideMs: number | undefined,
): void {
  const cooldownMs = Math.max(
    0,
    overrideMs ?? failure.spec?.retryActiveAfterMs ?? FALLBACK_QUOTA_COOLDOWN_MS,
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
 * audit failures are reported through the outcome so a milestone, an alert or a
 * final reply can never break the caller's pipeline.
 */
export async function sendActiveOnce(input: {
  groupOpenId: string;
  text: string;
  commandId?: number | null;
  policy?: ActiveSendPolicy;
}): Promise<ActiveSendOutcome> {
  const policy = input.policy ?? {};
  const groupOpenId = String(input.groupOpenId ?? '');
  const text = String(input.text ?? '');
  const commandId = input.commandId ?? null;
  const nowMs = policy.now?.() ?? Date.now();
  if (groupOpenId === '' || text.trim() === '') return 'failed';
  const probe = policy.probe === true;

  // One shared quota: an armed cooldown defers every sender (ADR-0005).
  if (!probe && cooldownRemainingAt(groupOpenId, nowMs) > 0) {
    policy.onDeferred?.('cooldown');
    return 'deferred';
  }

  const throttleMs = Math.max(0, policy.throttleMs ?? 0);
  if (!probe && throttleMs > 0) {
    const last = lastSentAt.get(groupOpenId);
    if (last !== undefined && nowMs - last < throttleMs) {
      policy.onDeferred?.('throttle');
      return 'deferred';
    }
  }

  const dailyLimit = Math.max(0, policy.dailyLimit ?? DEFAULT_DAILY_LIMIT);
  if (!probe && dailyLimit > 0 && activeSentToday(groupOpenId, nowMs) >= dailyLimit) {
    policy.onDeferred?.('daily_cap');
    return 'deferred';
  }

  if (
    !probe &&
    policy.dedupeText === true &&
    textAlreadyDelivered(groupOpenId, text, commandId, nowMs)
  ) {
    policy.onDeferred?.('duplicate');
    return 'deferred';
  }

  const result = await postActive(groupOpenId, text);
  const failure = result.ok === true ? null : classifyFailure(result);
  if (failure !== null) policy.onFailure?.(failure);

  if (failure === null) {
    lastSentAt.set(groupOpenId, nowMs);
    cooldowns.delete(groupOpenId);
    cooldownAudited.delete(groupOpenId);
    policy.onSent?.(result.messageId);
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
    return 'sent';
  }

  if (commandId !== null) {
    appendReplySafely({ commandId, kind: 'active', text, ok: false, error: failure.error });
  }
  if (failure.code !== null && isActiveBackoffCode(failure.code)) {
    armCooldown(groupOpenId, nowMs, failure, policy.quotaCooldownMs);
    return 'quota';
  }
  return 'failed';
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
