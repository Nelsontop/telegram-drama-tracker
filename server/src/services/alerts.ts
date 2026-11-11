/**
 * Unattended observability (robustness review package 2, ADR 0005).
 *
 * Alert delivery goes through QQ official-bot active messages to groups that
 * interacted with the bot in the last 7 days. Queueing, P0/P1 levels, 1-hour
 * dedupe, retry/backoff and retention are unchanged from the original design.
 *
 * If no group has interacted in the last 7 days the alert is marked `skipped`
 * with reason `no_recent_group` instead of retrying forever. Delivery goes
 * through the shared active-message policy (`active-message.ts`): quota errors
 * (40034105/40034100) and a cooldown armed by another sender keep the row
 * pending for 30 minutes — an alert is deferred, never dropped (ADR-0005).
 *
 * Alert contents never include secrets, file paths or message bodies: events
 * carry aggregate counts/ids only (robustness review §4).
 */

import { hostname } from 'node:os';
import { all, get, getDb, isDbInitialized, run } from '../db/index.ts';
import { recordEvent, subscribeEvents, type AppEvent } from '../events.ts';
import { formatEpisodeRanges } from '../lib/episodes.ts';
import { newId } from '../lib/util.ts';
import { getSettings } from './settings.ts';
import { sanitizeReplyText } from './qq/commands.ts';
import {
  captureActiveSend,
  sendActiveOnce,
  type ActiveDeferralReason,
  type ActiveSendOutcome,
} from './qq/active-message.ts';
import { formatAirDateLabel } from './coverage.ts';

export const ALERT_RETRY_DELAYS_MS = [0, 5_000, 10_000] as const;
export const ALERT_DEDUPE_WINDOW_MS = 60 * 60 * 1000;
export const ALERT_PENDING_RETRY_MS = 5 * 60 * 1000;
export const ALERT_QUOTA_BACKOFF_MS = 30 * 60 * 1000;
export const ALERT_TARGET_GROUP_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const INSTANCE_LOCK_HEARTBEAT_MS = 30_000;
export const INSTANCE_LOCK_TTL_MS = 90_000;
export const DAILY_SUMMARY_HOUR = 19;

export type AlertLevel = 'P0' | 'P1';
export type AlertState = 'pending' | 'sent' | 'skipped';

export interface AlertMessageRow {
  id: number;
  level: AlertLevel;
  event_type: string;
  dedupe_key: string;
  title: string;
  content: string;
  state: AlertState;
  attempts: number;
  last_error: string | null;
  next_attempt_at: string | null;
  created_at: string;
  updated_at: string;
  sent_at: string | null;
}

export interface AlertSendOptions {
  now?: () => Date;
  /** Test hook: shorten the 0s/5s/10s retry budget. */
  delaysMs?: readonly number[];
  sleepImpl?: (ms: number) => Promise<void>;
}

export interface AlertInput {
  level: AlertLevel;
  eventType: string;
  title: string;
  content: string;
  dedupeKey?: string;
}

export interface AlertEnqueueResult {
  queued: boolean;
  id?: number;
  deduped?: boolean;
}

export interface AlertMaintenanceOptions extends AlertSendOptions {
  includeP1?: boolean;
}

export interface AlertRecord {
  id: number;
  level: AlertLevel;
  eventType: string;
  title: string;
  content: string;
  state: AlertState;
  attempts: number;
  lastError: string | null;
  nextAttemptAt: string | null;
  createdAt: string;
  updatedAt: string;
  sentAt: string | null;
}

export interface AlertOverview {
  counts: { pending: number; sent: number; skipped: number; total: number };
  recent: AlertRecord[];
  lastError: string | null;
  lastSentAt: string | null;
}

export interface AlertGroupResult {
  groupOpenId: string;
  ok: boolean;
  errorCode: number | null;
  error: string | null;
  quota: boolean;
  /** Shared active-message cooldown suppressed the send (nothing was attempted). */
  deferred?: boolean;
  /** Why the policy deferred it (daily cap vs cooldown), when known. */
  deferReason?: ActiveDeferralReason;
}

export interface DailySummary {
  dateKey: string;
  addedEpisodes: number;
  retries: number;
  failures: number;
  awaitingManual: number;
  needsReview: number;
  /** task-26: what was archived today, grouped per drama (for the daily card). */
  additions: DailyAddition[];
}

/** One drama's additions today: episodes are 1-based numbers, sorted+unique. */
export interface DailyAddition {
  dramaId: number;
  title: string;
  mediaType: 'tv' | 'variety' | 'movie' | 'unknown';
  /** Empty for movies (they have no episode number) and date-named variety. */
  episodes: number[];
  /** Date-named variety units (`2026-11-05`, `2026-11-05 上`); empty otherwise. */
  dates: string[];
}

export interface InstanceLockInfo {
  ownerId: string;
  pid: number;
  hostname: string;
  startedAt: string;
  heartbeatAt: string;
}

export interface AcquireInstanceLockOptions {
  now?: () => Date;
  ttlMs?: number;
  ownerId?: string;
}

export interface AcquireInstanceLockResult {
  acquired: boolean;
  ownerId?: string;
  tookOver?: boolean;
  /** Why a stale lock was taken over (test/diagnostics aid). */
  reason?: 'holder_pid_dead' | 'heartbeat_expired';
  current?: InstanceLockInfo;
}

/* ------------------------------------------------------------------ */
/* Delivery                                                           */
/* ------------------------------------------------------------------ */

function recentTargetGroups(now: Date): string[] {
  const since = new Date(now.getTime() - ALERT_TARGET_GROUP_WINDOW_MS).toISOString();
  return all<{ group_openid: string }>(
    `SELECT DISTINCT group_openid FROM qq_commands
      WHERE created_at >= ? AND group_openid <> ''
      ORDER BY group_openid ASC`,
    since,
  ).map((row) => row.group_openid);
}

export function sanitizeAlertText(value: string | null | undefined, maxLength: number): string {
  const redacted = String(value ?? '')
    .replace(/\b(sk-[A-Za-z0-9_-]{6,})\b/g, '[密钥已省略]')
    .replace(
      /\b(AppSecret|API[_ -]?Key|access[_-]?token|client[_-]?secret)\b\s*[:=]\s*\S+/gi,
      '$1 [已省略]',
    );
  return sanitizeReplyText(redacted, maxLength);
}

function sanitizeError(value: string | null | undefined): string {
  return sanitizeAlertText(value ?? '发送失败', 200) || '发送失败';
}

function groupFailureSummary(results: AlertGroupResult[]): string | null {
  const failures = results.filter((result) => !result.ok);
  if (failures.length === 0) return null;
  return sanitizeAlertText(
    failures.map((failure) => `${failure.groupOpenId}: ${failure.error ?? '发送失败'}`).join('；'),
    480,
  );
}

async function sendToGroups(
  groups: string[],
  text: string,
  now: Date,
): Promise<AlertGroupResult[]> {
  const results: AlertGroupResult[] = [];
  for (const groupOpenId of groups) {
    const capture = captureActiveSend();
    const outcome: ActiveSendOutcome = await sendActiveOnce({
      groupOpenId,
      text,
      policy: {
        // Alert scheduling may run in a simulated clock (tests); the shared
        // cooldown must be armed and read in that same domain.
        now: () => now.getTime(),
        onFailure: capture.onFailure,
        onDeferred: capture.onDeferred,
      },
    });
    const failure = capture.failure();
    const deferReason = capture.deferred();
    results.push({
      groupOpenId,
      ok: outcome === 'sent',
      errorCode: failure === null ? null : failure.code,
      error: outcome === 'sent' ? null : sanitizeError(failure === null ? null : failure.error),
      quota: outcome === 'quota',
      deferred: outcome === 'deferred',
      ...(deferReason === null ? {} : { deferReason }),
    });
  }
  return results;
}

/**
 * task-26: user-visible text = title + blank line + content, with no level prefix.
 * Card-style contents (event bridge / lock / startup) already repeat the title as
 * their first line (prefixed by an emoji), so the title is not prepended twice.
 */
function composeAlertDeliveryText(row: AlertMessageRow): string {
  const title = String(row.title ?? '').trim();
  const content = String(row.content ?? '').trim();
  if (content === '') return title;
  const firstLine = (content.split('\n')[0] ?? '')
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .trim();
  const text = firstLine === title ? content : `${title}\n\n${content}`;
  return sanitizeAlertText(text, 900) || title;
}

async function deliverAlert(
  id: number,
  options: AlertSendOptions = {},
): Promise<{ ok: boolean; skipped?: boolean; failed?: boolean; reason?: string; quota?: boolean }> {
  const now = options.now?.() ?? new Date();
  const row = get<AlertMessageRow>('SELECT * FROM alert_messages WHERE id = ?', id);
  if (!row || row.state !== 'pending') return { ok: false, skipped: true };

  const groups = recentTargetGroups(now);
  if (groups.length === 0) {
    run(
      `UPDATE alert_messages
          SET state = 'skipped', last_error = 'no_recent_group',
              next_attempt_at = NULL, updated_at = ?
        WHERE id = ?`,
      now.toISOString(),
      id,
    );
    recordEvent({
      severity: 'warning',
      category: 'alert.skipped',
      refType: 'alert',
      refId: id,
      message: `告警已跳过（${row.level}）：最近 7 天没有群与机器人交互`,
      data: { level: row.level, eventType: row.event_type, reason: 'no_recent_group' },
    });
    return { ok: false, skipped: true, reason: 'no_recent_group' };
  }

  // task-26: the level (P0/P1) stays in the DB, routes, dedupe keys and filters,
  // but is never shown to users — push channels are plain text and「【P1】」
  // looked like noise.
  const text = composeAlertDeliveryText(row);
  const delays = options.delaysMs ?? ALERT_RETRY_DELAYS_MS;
  const sleep =
    options.sleepImpl ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  let rounds = 0;
  let results: AlertGroupResult[] = [];
  let quota = false;
  let cooldown = false;
  for (let index = 0; index < delays.length; index++) {
    const delay = delays[index] ?? 0;
    if (delay > 0) await sleep(delay);
    rounds += 1;
    results = await sendToGroups(groups, text, now);
    if (results.some((result) => result.ok)) break;
    if (results.some((result) => result.quota)) {
      // Active-message quota/permission: back off the whole alert for 30min
      // instead of burning the remaining attempts.
      quota = true;
      break;
    }
    if (results.some((result) => result.deferred === true)) {
      // Shared cooldown armed by another sender: retrying now would only burn
      // the retry budget, so keep the alert queued (ADR-0005: never dropped).
      cooldown = true;
      break;
    }
  }

  // A deferred group never attempted a send, so it is not a failure to report.
  const failedGroups = results.filter((result) => !result.ok && result.deferred !== true);
  // ...but a quota rejection is a throttle too: only a real transport error
  // means the channel itself is broken (that is the one we must alert about).
  const channelFailures = failedGroups.filter((result) => result.quota !== true);
  const deferredGroups = results.filter((result) => result.deferred === true);
  const dailyCapOnly =
    deferredGroups.length > 0 &&
    channelFailures.length === 0 &&
    deferredGroups.every((result) => result.deferReason === 'daily_cap');
  for (const failure of failedGroups) {
    recordEvent({
      severity: 'warning',
      category: 'alert.group_failed',
      refType: 'alert',
      refId: id,
      message: `告警在群 ${failure.groupOpenId} 发送失败：${failure.error ?? '发送失败'}`,
      data: {
        level: row.level,
        eventType: row.event_type,
        groupOpenId: failure.groupOpenId,
        errorCode: failure.errorCode,
      },
    });
  }

  const summary = groupFailureSummary(failedGroups);
  if (results.some((result) => result.ok)) {
    run(
      `UPDATE alert_messages
          SET state = 'sent', attempts = attempts + ?, last_error = ?,
              next_attempt_at = NULL, sent_at = ?, updated_at = ?
        WHERE id = ?`,
      rounds,
      summary,
      now.toISOString(),
      now.toISOString(),
      id,
    );
    recordEvent({
      category: 'alert.sent',
      refType: 'alert',
      refId: id,
      message: `告警已发送（${row.level}）：${row.title}`,
      data: {
        level: row.level,
        eventType: row.event_type,
        attempts: rounds,
        groups: results,
      },
    });
    return { ok: true };
  }

  // Deferral spent no quota: keep the row queued without burning an attempt
  // (ADR-0005 — a shared cooldown may delay an alert, never drop it). The
  // channel-failure fallback alert is only skipped when *every* failed group was
  // merely throttled: a real transport error must stay visible.
  const deferredOnly = results.length > 0 && results.every((result) => result.deferred === true);
  const channelBroken = channelFailures.length > 0;
  const failureReason = channelBroken
    ? 'send_failed'
    : quota
      ? 'quota_backoff'
      : dailyCapOnly
        ? 'active_daily_cap'
        : 'active_cooldown';
  const lastError = channelBroken
    ? summary
    : quota
      ? summary
      : dailyCapOnly
        ? '主动消息当日配额已用尽，明日补发'
        : cooldown
          ? '主动消息冷却中，已保留待补发'
          : summary;
  const retryDelayMs = channelBroken ? ALERT_PENDING_RETRY_MS : ALERT_QUOTA_BACKOFF_MS;
  const retryAt = new Date(now.getTime() + retryDelayMs).toISOString();
  run(
    `UPDATE alert_messages
        SET state = 'pending', attempts = attempts + ?, last_error = ?,
            next_attempt_at = ?, updated_at = ?
      WHERE id = ?`,
    deferredOnly ? 0 : rounds,
    lastError,
    retryAt,
    now.toISOString(),
    id,
  );
  recordEvent({
    severity: 'error',
    category: 'alert.failed',
    refType: 'alert',
    refId: id,
    message: channelBroken
      ? `告警发送失败，已落盘等待补发：${summary ?? '发送失败'}`
      : quota
        ? `告警发送触发主动消息配额，已退避 30 分钟：${summary ?? '发送失败'}`
        : dailyCapOnly
          ? '告警发送达到主动消息当日上限，明日补发'
          : cooldown
            ? '告警发送被主动消息冷却延迟，已保留待补发'
            : `告警发送失败，已落盘等待补发：${summary ?? '发送失败'}`,
    data: {
      level: row.level,
      eventType: row.event_type,
      attempts: deferredOnly ? 0 : rounds,
      reason: failureReason,
      groups: results,
    },
  });
  if (channelBroken && row.event_type !== 'alert.send_failed') {
    await enqueueAlert(
      {
        level: 'P0',
        eventType: 'alert.send_failed',
        title: '告警通道发送失败',
        content: `原告警：${row.title}\n错误：${summary ?? '发送失败'}\n已落盘，将在下一次维护窗口补发。`,
      },
      options,
    );
  }
  return { ok: false, failed: true, quota };
}

/**
 * Hourly cap for event alerts. Daily summaries are exempt: they are scheduled
 * once per day and must never be dropped by incident noise.
 */
export const ALERT_MAX_PER_HOUR = 6;

/** Alerts suppressed by the hourly cap since the last successful non-daily insert. */
let suppressedSinceLastAlert = 0;

/** Ids created by `enqueueAlertOnly` in this process; `flushAlerts` owns them. */
const pendingFlushIds = new Set<number>();

/**
 * Shared dedupe + hourly-limit + INSERT path. Never delivers.
 *
 * Dedupe:
 *  - daily summaries are date-scoped and match pending/sent rows for the whole day;
 *  - everything else is suppressed for one hour by `dedupe_key`.
 *
 * Hourly limit: when `ALERT_MAX_PER_HOUR` non-daily alerts already exist inside
 * the last hour the new one is not inserted. The suppression count is folded
 * into the next alert that does get queued.
 */
function insertPendingAlert(input: AlertInput, now: Date): AlertEnqueueResult {
  const dedupeKey = input.dedupeKey ?? `${input.level}:${input.eventType}`;
  const since = new Date(now.getTime() - ALERT_DEDUPE_WINDOW_MS).toISOString();
  // The daily summary key is date-scoped (`P1:daily:YYYY-MM-DD`), so the generic
  // one-hour window is wrong for it: every process restart after 19:00 used to
  // re-send the same day's report. Match the whole day instead. `skipped` rows
  // (no reachable group) may still be retried later the same day.
  const isDailySummary = input.eventType.startsWith('daily.summary');
  const existing = isDailySummary
    ? get<{ id: number }>(
        `SELECT id FROM alert_messages
          WHERE dedupe_key = ? AND state IN ('pending', 'sent')
          ORDER BY id DESC LIMIT 1`,
        dedupeKey,
      )
    : get<{ id: number }>(
        `SELECT id FROM alert_messages
          WHERE dedupe_key = ? AND created_at >= ?
          ORDER BY id DESC LIMIT 1`,
        dedupeKey,
        since,
      );
  if (existing) return { queued: false, deduped: true, id: existing.id };

  if (!isDailySummary) {
    const used = get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM alert_messages
        WHERE created_at >= ? AND event_type NOT LIKE 'daily.summary%'`,
      since,
    );
    if (Number(used?.n ?? 0) >= ALERT_MAX_PER_HOUR) {
      suppressedSinceLastAlert += 1;
      try {
        recordEvent({
          severity: 'warning',
          category: 'alert.suppressed',
          message: `告警已抑制（${input.level}）：最近 1 小时事件告警已达 ${ALERT_MAX_PER_HOUR} 条`,
          data: { eventType: input.eventType, level: input.level },
        });
      } catch {
        /* alerting must never throw */
      }
      return { queued: false, deduped: false };
    }
  }

  const createdAt = now.toISOString();
  const title = sanitizeAlertText(input.title, 120) || '系统告警';
  let content = sanitizeAlertText(input.content, 900);
  const suppressed = !isDailySummary && suppressedSinceLastAlert;
  if (suppressed) {
    content = sanitizeAlertText(
      `${content}\n\n最近 1 小时另有 ${suppressedSinceLastAlert} 条异常被合并。`,
      900,
    );
  }
  const result = run(
    `INSERT INTO alert_messages
       (level, event_type, dedupe_key, title, content, state, attempts,
        last_error, next_attempt_at, created_at, updated_at, sent_at)
     VALUES (?, ?, ?, ?, ?, 'pending', 0, NULL, ?, ?, ?, NULL)`,
    input.level,
    input.eventType,
    dedupeKey,
    title,
    content,
    input.level === 'P0' ? createdAt : null,
    createdAt,
    createdAt,
  );
  if (suppressed) suppressedSinceLastAlert = 0;
  return { queued: true, id: result.lastInsertRowid };
}

/**
 * Enqueue one alert. P0 is delivered immediately; P1 waits for the daily
 * window. Dedupe suppresses the same key within one hour.
 */
export async function enqueueAlert(
  input: AlertInput,
  options: AlertSendOptions = {},
): Promise<AlertEnqueueResult> {
  const now = options.now?.() ?? new Date();
  const result = insertPendingAlert(input, now);
  if (result.queued && result.id !== undefined && input.level === 'P0') {
    await deliverAlert(result.id, options);
  }
  return result;
}

/**
 * Enqueue one alert without delivering it. Used by crash handling, where the
 * caller must first persist the row and then flush it under a hard timeout.
 */
export async function enqueueAlertOnly(
  input: AlertInput,
  options: AlertSendOptions = {},
): Promise<AlertEnqueueResult> {
  const now = options.now?.() ?? new Date();
  const result = insertPendingAlert(input, now);
  if (result.queued && result.id !== undefined) pendingFlushIds.add(result.id);
  return result;
}

function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const finish = (value: T): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(fallback), Math.max(1, timeoutMs));
    timer.unref?.();
    promise.then(finish, () => finish(fallback));
  });
}

/**
 * Best-effort flush of alerts enqueued through `enqueueAlertOnly` in this
 * process. Each delivery is hard-capped at `timeoutMs` so a dead QQ gateway can
 * never block a crashing process. Failures/timeouts stay `pending` for the next
 * `runAlertMaintenance` pass. Never throws.
 */
export async function flushAlerts(
  timeoutMs = 5000,
  options: AlertSendOptions = {},
): Promise<{ sent: number; pending: number }> {
  let sent = 0;
  for (const id of [...pendingFlushIds]) {
    try {
      const result = await raceWithTimeout(deliverAlert(id, options), timeoutMs, { ok: false });
      if (result.ok) {
        pendingFlushIds.delete(id);
        sent += 1;
        continue;
      }
      // Rows maintenance already moved out of `pending` need no retry here.
      try {
        const row = get<{ state: string }>('SELECT state FROM alert_messages WHERE id = ?', id);
        if (!row || row.state !== 'pending') pendingFlushIds.delete(id);
      } catch {
        /* keep it for the next maintenance pass */
      }
    } catch {
      /* never throw from the crash path */
    }
  }
  return { sent, pending: pendingFlushIds.size };
}

/** Retry pending P0 alerts (and P1 only when the daily window is open). */
export async function runAlertMaintenance(
  options: AlertMaintenanceOptions = {},
): Promise<{ attempted: number; sent: number; failed: number; skipped: number }> {
  const now = options.now?.() ?? new Date();
  // P1 rows waiting for the next 19:00 have `next_attempt_at = NULL`; a P1 that
  // already failed has a concrete backoff timestamp and must be retried by the
  // regular maintenance loop even outside the daily window.
  const clauses = ["state = 'pending'"];
  if (options.includeP1) {
    clauses.push('(next_attempt_at IS NULL OR next_attempt_at <= ?)');
  } else {
    clauses.push("(level = 'P0' OR next_attempt_at IS NOT NULL)");
    clauses.push('(next_attempt_at IS NULL OR next_attempt_at <= ?)');
  }
  const rows = all<AlertMessageRow>(
    `SELECT * FROM alert_messages WHERE ${clauses.join(' AND ')} ORDER BY id ASC`,
    now.toISOString(),
  );
  // Backlog coalescing: after a QQ outage, dozens of P0 rows may be pending.
  // Deliver only the newest three and mark the older ones coalesced. Daily (P1)
  // summaries are never dropped this way.
  let deliveryRows = rows;
  const coalescable = rows.filter(
    (row) => row.level === 'P0' && !row.event_type.startsWith('daily.summary'),
  );
  if (coalescable.length > 3) {
    const keep = new Set(coalescable.slice(-3).map((row) => row.id));
    const dropped = coalescable.filter((row) => !keep.has(row.id));
    const nowIso = now.toISOString();
    for (const row of dropped) {
      run(
        `UPDATE alert_messages
            SET state = 'skipped', last_error = 'coalesced',
                next_attempt_at = NULL, updated_at = ?
          WHERE id = ?`,
        nowIso,
        row.id,
      );
    }
    try {
      recordEvent({
        severity: 'warning',
        category: 'alert.coalesced',
        message: `告警积压已合并：跳过 ${dropped.length} 条旧告警，只发送最近 3 条`,
        data: { count: dropped.length },
      });
    } catch {
      /* best effort */
    }
    const droppedIds = new Set(dropped.map((row) => row.id));
    deliveryRows = rows.filter((row) => !droppedIds.has(row.id));
  }
  let sent = 0;
  let failed = 0;
  let skipped = rows.length - deliveryRows.length;
  for (const row of deliveryRows) {
    const result = await deliverAlert(row.id, { ...options, now: () => now });
    if (result.ok) sent += 1;
    else if (result.skipped) skipped += 1;
    else failed += 1;
  }
  return { attempted: rows.length, sent, failed, skipped };
}

/* ------------------------------------------------------------------ */
/* Timezone helpers (no external dependencies)                        */
/* ------------------------------------------------------------------ */

interface TzParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function partsInTz(date: Date, timeZone: string): TzParts {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const values: Record<string, number> = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') values[part.type] = Number(part.value);
  }
  return {
    year: values.year ?? 1970,
    month: values.month ?? 1,
    day: values.day ?? 1,
    hour: values.hour ?? 0,
    minute: values.minute ?? 0,
    second: values.second ?? 0,
  };
}

function tzOffsetMs(date: Date, timeZone: string): number {
  const parts = partsInTz(date, timeZone);
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

function zonedDateTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0);
  const offset = tzOffsetMs(new Date(guess), timeZone);
  return new Date(guess - offset);
}

export function localDateKey(date: Date, timeZone: string): string {
  const parts = partsInTz(date, timeZone);
  return `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

export function startOfLocalDayUtc(date: Date, timeZone: string): Date {
  const parts = partsInTz(date, timeZone);
  return zonedDateTimeToUtc(parts.year, parts.month, parts.day, 0, 0, timeZone);
}

function startOfNextLocalDayUtc(date: Date, timeZone: string): Date {
  const start = startOfLocalDayUtc(date, timeZone);
  const noon = new Date(start.getTime() + 12 * 60 * 60 * 1000);
  const nextNoon = new Date(noon.getTime() + 24 * 60 * 60 * 1000);
  const next = partsInTz(nextNoon, timeZone);
  return zonedDateTimeToUtc(next.year, next.month, next.day, 0, 0, timeZone);
}

/** Next occurrence of the daily window (default 19:00 local time). */
export function nextDailyRunAt(
  date: Date,
  timeZone: string,
  hour = DAILY_SUMMARY_HOUR,
): Date {
  const parts = partsInTz(date, timeZone);
  const today = zonedDateTimeToUtc(parts.year, parts.month, parts.day, hour, 0, timeZone);
  if (today.getTime() > date.getTime()) return today;
  const next = partsInTz(startOfNextLocalDayUtc(date, timeZone), timeZone);
  return zonedDateTimeToUtc(next.year, next.month, next.day, hour, 0, timeZone);
}

function localHour(date: Date, timeZone: string): number {
  return partsInTz(date, timeZone).hour;
}

/* ------------------------------------------------------------------ */
/* Daily P1 summary + retention                                       */
/* ------------------------------------------------------------------ */

/**
 * task-26: per-drama additions archived inside one local day. Movies carry no
 * episode number (showing "第 1 集" for a film would be wrong); TV episodes are
 * de-duplicated and sorted so the card can compress runs into `8-10`.
 */
export function buildDailyAdditions(
  startIso: string,
  endIso: string,
): DailyAddition[] {
  const rows = all<{
    drama_id: number;
    title: string;
    media_type: string | null;
    variety_format: string | null;
    episode_number: number | null;
    air_date: string | null;
    part: number | null;
  }>(
    `SELECT mf.drama_id AS drama_id, d.title AS title, d.media_type AS media_type,
            d.variety_format AS variety_format,
            e.episode_number AS episode_number, e.air_date AS air_date, e.part AS part
       FROM media_files mf
       JOIN dramas d ON d.id = mf.drama_id
       LEFT JOIN episodes e ON e.id = mf.episode_id
      WHERE mf.archived_at >= ? AND mf.archived_at < ?
        AND mf.verify_state != 'missing'
      ORDER BY d.title ASC, d.id ASC, e.episode_number ASC`,
    startIso,
    endIso,
  );
  const byDrama = new Map<
    number,
    {
      title: string;
      mediaType: DailyAddition['mediaType'];
      varietyFormat: string | null;
      episodes: Set<number>;
      dates: Set<string>;
    }
  >();
  for (const row of rows) {
    const dramaId = Number(row.drama_id);
    if (!Number.isFinite(dramaId)) continue;
    let entry = byDrama.get(dramaId);
    if (!entry) {
      // variety is episodic; date-named variety lists air dates instead of 期号.
      const mediaType =
        row.media_type === 'movie' || row.media_type === 'tv' || row.media_type === 'variety'
          ? row.media_type
          : 'unknown';
      entry = {
        title: String(row.title ?? ''),
        mediaType,
        varietyFormat: row.variety_format ?? null,
        episodes: new Set<number>(),
        dates: new Set<string>(),
      };
      byDrama.set(dramaId, entry);
    }
    const episode = row.episode_number === null ? null : Number(row.episode_number);
    // Movies carry no episode number in the card even if a placeholder episode row
    // exists (media_files.episode_id is NOT NULL in the schema).
    if (entry.mediaType === 'movie') continue;
    if (entry.varietyFormat === 'date' && row.air_date) {
      entry.dates.add(formatAirDateLabel(row.air_date, row.part));
      continue;
    }
    if (episode !== null && Number.isFinite(episode) && episode > 0) entry.episodes.add(episode);
  }
  // Deterministic ordering (code-unit compare + drama id tie-break): locale-aware
  // collation depends on ICU data and could reorder the card between environments.
  return [...byDrama.entries()]
    .sort((left, right) => {
      const leftTitle = left[1].title;
      const rightTitle = right[1].title;
      if (leftTitle < rightTitle) return -1;
      if (leftTitle > rightTitle) return 1;
      return left[0] - right[0];
    })
    .map(([dramaId, entry]) => ({
      dramaId,
      title: entry.title,
      mediaType: entry.mediaType,
      episodes: [...entry.episodes].sort((a, b) => a - b),
      dates: [...entry.dates].sort(),
    }));
}

/**
 * `formatEpisodeRanges` moved to `lib/episodes.ts` (shared with the QQ progress
 * notifier); re-exported here so existing callers/tests keep their import path.
 */
export { formatEpisodeRanges } from '../lib/episodes.ts';

/**
 * One card line for a drama: movie → `《X》电影`, tv → `《X》第 3、5-7 集`,
 * date-named variety → `《X》2026-11-05 上、2026-11-05 下`.
 */
export function formatDailyAdditionLine(addition: DailyAddition): string {
  const title = addition.title.trim() === '' ? '未知剧名' : addition.title;
  if (addition.mediaType === 'movie') return `《${title}》电影`;
  if (addition.dates.length > 0) return `《${title}》${addition.dates.join('、')}`;
  const ranges = formatEpisodeRanges(addition.episodes);
  return ranges === '' ? `《${title}》` : `《${title}》第 ${ranges} 集`;
}

const DAILY_ADDITION_LINE_LIMIT = 5;

export function buildDailySummary(now: Date = new Date()): DailySummary {
  const settings = getSettings();
  const timeZone = settings.timezone || 'Asia/Shanghai';
  const start = startOfLocalDayUtc(now, timeZone);
  const end = startOfNextLocalDayUtc(now, timeZone);
  const startIso = start.toISOString();
  const endIso = end.toISOString();
  const additions = buildDailyAdditions(startIso, endIso);
  const added = get<{ n: number }>(
    'SELECT COUNT(*) AS n FROM media_files WHERE archived_at >= ? AND archived_at < ?',
    startIso,
    endIso,
  );
  const retries = get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM task_attempts
      WHERE started_at >= ? AND started_at < ? AND attempt_no > 1`,
    startIso,
    endIso,
  );
  const failures = get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM download_tasks
      WHERE state = 'failed' AND updated_at >= ? AND updated_at < ?`,
    startIso,
    endIso,
  );
  // `awaiting_manual` and `needs_review` are different states: retries are
  // exhausted vs. an archive/media conflict needs a human. Never merge them.
  const awaiting = get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM download_tasks WHERE state = 'awaiting_manual'",
  );
  const review = get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM download_tasks WHERE state = 'needs_review'",
  );
  return {
    dateKey: localDateKey(now, timeZone),
    addedEpisodes: Number(added?.n ?? 0),
    retries: Number(retries?.n ?? 0),
    failures: Number(failures?.n ?? 0),
    awaitingManual: Number(awaiting?.n ?? 0),
    needsReview: Number(review?.n ?? 0),
    additions,
  };
}

/**
 * Plain-text card layout for the daily summary (delivery channels are plain text,
 * so markdown emphasis shows up as literal asterisks). Kept as a pure function so
 * the wording can be asserted exactly and future layout changes stay testable.
 *
 * Shape:
 * ```
 * 📺 今日补集
 * · 《繁花》第 8-10 集
 * · 《空枪》电影
 *
 * ✅ 无异常
 * 📋 待处理 0 项
 * ```
 */
export function buildDailySummaryContent(summary: DailySummary): string {
  const retries = Math.max(0, Math.trunc(summary.retries));
  const failures = Math.max(0, Math.trunc(summary.failures));
  const awaiting = Math.max(0, Math.trunc(summary.awaitingManual));
  const review = Math.max(0, Math.trunc(summary.needsReview));
  const health =
    retries === 0 && failures === 0 ? '✅ 无异常' : `⚠️ 重试 ${retries} · 失败 ${failures}`;
  const pending =
    awaiting === 0 && review === 0 ? '📋 待处理 0 项' : `📋 待人工 ${awaiting} · 待核对 ${review}`;

  // Sort a copy so the card is deterministic even if a caller passes unsorted
  // facts (same rule as `buildDailyAdditions`).
  const additions = [...(summary.additions ?? [])].sort((left, right) => {
    if (left.title < right.title) return -1;
    if (left.title > right.title) return 1;
    return left.dramaId - right.dramaId;
  });
  let headline: string;
  if (additions.length === 0) {
    headline = '📺 今日无补集';
  } else {
    const lines = additions
      .slice(0, DAILY_ADDITION_LINE_LIMIT)
      .map((addition) => `· ${formatDailyAdditionLine(addition)}`);
    const hidden = additions.length - DAILY_ADDITION_LINE_LIMIT;
    if (hidden > 0) lines.push(`· 等 ${additions.length} 部`);
    headline = ['📺 今日补集', ...lines].join('\n');
  }
  return `${headline}\n\n${health}\n${pending}`;
}

export async function sendDailySummary(
  options: AlertSendOptions = {},
): Promise<{ summary: DailySummary; queued: boolean; id?: number }> {
  const now = options.now?.() ?? new Date();
  const summary = buildDailySummary(now);
  const content = buildDailySummaryContent(summary);
  const enqueued = await enqueueAlert(
    {
      level: 'P1',
      eventType: 'daily.summary',
      dedupeKey: `P1:daily:${summary.dateKey}`,
      title: `追剧日报 ${summary.dateKey}`,
      content,
    },
    options,
  );
  if (enqueued.queued && enqueued.id !== undefined) {
    await deliverAlert(enqueued.id, options);
  }
  return { summary, queued: enqueued.queued, id: enqueued.id };
}

export interface RetentionOptions {
  now?: () => Date;
  batchSize?: number;
  yieldToEventLoop?: () => Promise<void>;
}

export interface RetentionResult {
  events: number;
  qqCommands: number;
  qqReplies: number;
  taskAttempts: number;
}

const RETENTION_DEFAULTS = {
  events: 30,
  qq: 90,
  taskAttempts: 180,
} as const;

async function deleteInBatches(
  table: string,
  column: string,
  cutoff: string,
  batchSize: number,
  yieldToEventLoop: () => Promise<void>,
): Promise<number> {
  let total = 0;
  for (;;) {
    const result = run(
      `DELETE FROM ${table}
        WHERE id IN (SELECT id FROM ${table} WHERE ${column} < ? LIMIT ?)`,
      cutoff,
      batchSize,
    );
    total += result.changes;
    if (result.changes < batchSize) break;
    await yieldToEventLoop();
  }
  return total;
}

/** Bounded, batched retention cleanup for the daily maintenance window. */
export async function runRetentionCleanup(
  options: RetentionOptions = {},
): Promise<RetentionResult> {
  const now = options.now?.() ?? new Date();
  const batchSize = Math.max(1, Math.trunc(options.batchSize ?? 500));
  const yieldToEventLoop =
    options.yieldToEventLoop ??
    (() => new Promise<void>((resolve) => setImmediate(resolve)));
  const cutoff = (days: number): string =>
    new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();

  const qqReplies = await deleteInBatches(
    'qq_replies',
    'sent_at',
    cutoff(RETENTION_DEFAULTS.qq),
    batchSize,
    yieldToEventLoop,
  );
  const qqCommands = await deleteInBatches(
    'qq_commands',
    'created_at',
    cutoff(RETENTION_DEFAULTS.qq),
    batchSize,
    yieldToEventLoop,
  );
  const taskAttempts = await deleteInBatches(
    'task_attempts',
    'started_at',
    cutoff(RETENTION_DEFAULTS.taskAttempts),
    batchSize,
    yieldToEventLoop,
  );
  const events = await deleteInBatches(
    'events',
    'created_at',
    cutoff(RETENTION_DEFAULTS.events),
    batchSize,
    yieldToEventLoop,
  );
  return { events, qqCommands, qqReplies, taskAttempts };
}

export async function runDailyMaintenance(
  options: AlertSendOptions = {},
): Promise<{ summary: { summary: DailySummary; queued: boolean; id?: number }; retention: RetentionResult }> {
  const summary = await sendDailySummary(options);
  await runAlertMaintenance({ ...options, includeP1: true });
  const retention = await runRetentionCleanup({ now: options.now });
  return { summary, retention };
}

/* ------------------------------------------------------------------ */
/* Instance lock (database-backed, survives port/container changes)   */
/* ------------------------------------------------------------------ */

interface InstanceLockDbRow {
  owner_id: string;
  pid: number;
  hostname: string;
  started_at: string;
  heartbeat_at: string;
}

function toLockInfo(row: InstanceLockDbRow): InstanceLockInfo {
  return {
    ownerId: row.owner_id,
    pid: Number(row.pid),
    hostname: row.hostname,
    startedAt: row.started_at,
    heartbeatAt: row.heartbeat_at,
  };
}

/**
 * Liveness probe for a lock holder on this host.
 *
 * `process.kill(pid, 0)` throws ESRCH only when the PID does not exist. EPERM
 * means it exists but we may not signal it, and anything else is treated
 * conservatively as alive. Invalid PIDs are "unknown" and never trigger a
 * takeover.
 */
function isHolderProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/**
 * Acquire the single-instance lock. A fresh heartbeat means another process
 * owns the data directory: the caller must fail startup and must not run
 * workers. Takeover is allowed when either:
 *  - the heartbeat is stale (TTL expired), or
 *  - the holder is on this host and its PID no longer exists (crashed or was
 *    force-killed without running shutdown handlers).
 * A different hostname always waits for the TTL: a shared data directory may be
 * mounted in another container where a local PID says nothing.
 */
export function acquireInstanceLock(
  options: AcquireInstanceLockOptions = {},
): AcquireInstanceLockResult {
  const db = getDb();
  const now = options.now?.() ?? new Date();
  const ttlMs = options.ttlMs ?? INSTANCE_LOCK_TTL_MS;
  const currentHost = hostname();
  const ownerId = options.ownerId ?? `${currentHost}:${process.pid}:${newId()}`;
  const timestamp = now.toISOString();

  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db
      .prepare('SELECT * FROM instance_lock WHERE id = 1')
      .get() as InstanceLockDbRow | undefined;
    if (!row) {
      db.prepare(
        `INSERT INTO instance_lock (id, owner_id, pid, hostname, started_at, heartbeat_at)
         VALUES (1, ?, ?, ?, ?, ?)`,
      ).run(ownerId, process.pid, currentHost, timestamp, timestamp);
      db.exec('COMMIT');
      return { acquired: true, ownerId, tookOver: false };
    }
    const heartbeatMs = Date.parse(row.heartbeat_at);
    const fresh = Number.isFinite(heartbeatMs) && now.getTime() - heartbeatMs < ttlMs;
    let reason: 'holder_pid_dead' | 'heartbeat_expired';
    if (fresh) {
      const holderPid = Number(row.pid);
      const holderDead =
        row.hostname === currentHost && !isHolderProcessAlive(holderPid);
      if (!holderDead) {
        db.exec('ROLLBACK');
        return { acquired: false, current: toLockInfo(row) };
      }
      reason = 'holder_pid_dead';
    } else {
      reason = 'heartbeat_expired';
    }
    db.prepare(
      `UPDATE instance_lock
          SET owner_id = ?, pid = ?, hostname = ?, started_at = ?, heartbeat_at = ?
        WHERE id = 1`,
    ).run(ownerId, process.pid, currentHost, timestamp, timestamp);
    db.exec('COMMIT');
    recordEvent({
      severity: 'warning',
      category: 'instance.lock_takeover',
      message:
        reason === 'holder_pid_dead'
          ? `实例锁持有进程已不存在（PID ${Number(row.pid)}），PID ${process.pid} 已接管`
          : `实例锁心跳已过期，PID ${process.pid} 已接管`,
      data: {
        reason,
        previousOwner: row.owner_id,
        previousPid: Number(row.pid),
        previousHost: row.hostname,
        previousHeartbeatAt: row.heartbeat_at,
      },
    });
    return { acquired: true, ownerId, tookOver: true, reason };
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* already rolled back */
    }
    throw error;
  }
}

export function getInstanceLock(): InstanceLockInfo | null {
  const row = get<InstanceLockDbRow>('SELECT * FROM instance_lock WHERE id = 1');
  return row ? toLockInfo(row) : null;
}

/** Refresh the heartbeat only when this process still owns the lock. */
export function heartbeatInstanceLock(ownerId: string, now: Date = new Date()): boolean {
  const result = run(
    'UPDATE instance_lock SET heartbeat_at = ? WHERE id = 1 AND owner_id = ?',
    now.toISOString(),
    ownerId,
  );
  return result.changes > 0;
}

export function releaseInstanceLock(ownerId: string): void {
  run('DELETE FROM instance_lock WHERE id = 1 AND owner_id = ?', ownerId);
}

export async function notifyLockConflict(current?: InstanceLockInfo): Promise<void> {
  try {
    await enqueueAlert({
      level: 'P0',
      eventType: 'instance.lock_conflict',
      title: '追剧服务启动失败：实例锁冲突',
      content: [
        '🔒 另一个实例正在使用同一个数据目录',
        '',
        `持有者进程：${current?.pid ?? '未知'}（主机 ${current?.hostname ?? '未知'}）`,
        `启动时间：${current?.startedAt ?? '未知'}，最后心跳：${current?.heartbeatAt ?? '未知'}`,
        '',
        '本进程已停止且未启动后台任务。确认旧实例退出后重新启动即可。',
      ].join('\n'),
    });
  } catch {
    /* startup still has to fail cleanly */
  }
}

export async function notifyStartupFailure(error: unknown): Promise<void> {
  if (!isDbInitialized()) return;
  const message = (error as Error)?.message ?? String(error);
  try {
    recordEvent({
      severity: 'error',
      category: 'instance.start_failed',
      message: `进程启动失败：${message}`,
    });
  } catch {
    /* best effort */
  }
  try {
    await enqueueAlert({
      level: 'P0',
      eventType: 'instance.start_failed',
      title: '追剧服务启动失败',
      content: ['❌ 服务启动过程中出错，已停止。', '', `原因：${message}`, '', '修复后重新启动即可。'].join('\n'),
    });
  } catch {
    /* best effort */
  }
}

/* ------------------------------------------------------------------ */
/* Event bridge: contract event types become P0 alerts                */
/* ------------------------------------------------------------------ */

const ALERT_EVENT_MAP: Record<string, { level: AlertLevel; title: string }> = {
  'reconcile.gap_found': { level: 'P0', title: '对账发现缺口' },
  'task.awaiting_manual': { level: 'P0', title: '任务转人工' },
  'qq.gateway_disconnected': { level: 'P0', title: 'QQ 网关断开' },
  'instance.lock_conflict': { level: 'P0', title: '实例锁冲突' },
  // incident-alerts: process-level failures and permanently failed business work.
  'incident.uncaught_exception': { level: 'P0', title: '进程未捕获异常' },
  'incident.unhandled_rejection': { level: 'P0', title: '未处理的 Promise 异常' },
  'incident.http_5xx': { level: 'P0', title: '接口请求异常' },
  'incident.worker_tick_failed': { level: 'P0', title: '后台任务异常' },
  'incident.alert_maintenance_failed': { level: 'P0', title: '告警维护异常' },
  'task.failed_permanently': { level: 'P0', title: '任务永久失败' },
  'recovery.failed_permanently': { level: 'P0', title: '中断恢复失败' },
};

/** Plain-text card emoji per alert category (task-26). */
const ALERT_EVENT_EMOJI: Record<string, string> = {
  'reconcile.gap_found': '⚠️',
  'task.awaiting_manual': '⚠️',
  'qq.gateway_disconnected': '🔌',
  'instance.lock_conflict': '🔒',
  'incident.uncaught_exception': '💥',
  'incident.unhandled_rejection': '💥',
  'incident.http_5xx': '🌐',
  'incident.worker_tick_failed': '⚙️',
  'incident.alert_maintenance_failed': '🔔',
  'task.failed_permanently': '❌',
  'recovery.failed_permanently': '♻️',
};

function alertEventEmoji(category: string): string {
  return ALERT_EVENT_EMOJI[category] ?? '🔔';
}

/**
 * task-26: plain-text card for a bridged event.
 * `{emoji} {title}` + blank line + the human-readable event message. Event JSON is
 * never dumped into the push text (channels are plain text; a JSON code block was
 * both ugly and a data-leak risk).
 */
export function formatAlertEvent(event: AppEvent, title = ''): string {
  const emoji = alertEventEmoji(event.category);
  const heading = title.trim() === '' ? emoji : `${emoji} ${title}`;
  const body = sanitizeAlertText(event.message ?? '', 700);
  return body === '' ? heading : `${heading}\n\n${body}`;
}

let eventBridgeUnsubscribe: (() => void) | null = null;

/** Translate contract events into P0 alerts. Idempotent. */
export function installAlertEventBridge(): void {
  if (eventBridgeUnsubscribe) return;
  eventBridgeUnsubscribe = subscribeEvents((event) => {
    const mapping = ALERT_EVENT_MAP[event.category];
    if (!mapping) return;
    const data = event.data as { alerted?: unknown; signature?: unknown } | null | undefined;
    // `reportIncident` records the event and queues its own P0: never alert twice.
    if (data?.alerted === true) return;
    const signature = typeof data?.signature === 'string' ? data.signature : null;
    void enqueueAlert({
      level: mapping.level,
      eventType: event.category,
      // Same category + same normalized error folds into one alert within the
      // 1-hour window instead of one alert per event row.
      dedupeKey: signature ? `${mapping.level}:${event.category}:${signature}` : undefined,
      title: mapping.title,
      content: formatAlertEvent(event, mapping.title),
    }).catch(() => undefined);
  });
}

export function uninstallAlertEventBridge(): void {
  eventBridgeUnsubscribe?.();
  eventBridgeUnsubscribe = null;
}

/* ------------------------------------------------------------------ */
/* Status + test send (web UI)                                        */
/* ------------------------------------------------------------------ */

function toAlertRecord(row: AlertMessageRow): AlertRecord {
  return {
    id: Number(row.id),
    level: row.level,
    eventType: row.event_type,
    title: sanitizeAlertText(row.title, 120),
    content: sanitizeAlertText(row.content, 900),
    state: row.state,
    attempts: Number(row.attempts),
    lastError: row.last_error ? sanitizeAlertText(row.last_error, 480) : null,
    nextAttemptAt: row.next_attempt_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    sentAt: row.sent_at,
  };
}

/** Read-only overview for the system-alerts card. */
export function alertStatus(): AlertOverview {
  const counts = { pending: 0, sent: 0, skipped: 0, total: 0 };
  const countRows = all<{ state: string; n: number }>(
    'SELECT state, COUNT(*) AS n FROM alert_messages GROUP BY state',
  );
  for (const row of countRows) {
    const value = Number(row.n);
    counts.total += value;
    if (row.state === 'pending') counts.pending = value;
    else if (row.state === 'sent') counts.sent = value;
    else if (row.state === 'skipped') counts.skipped = value;
  }
  const recent = all<AlertMessageRow>(
    'SELECT * FROM alert_messages ORDER BY id DESC LIMIT 20',
  ).map(toAlertRecord);
  const lastError = get<{ last_error: string | null }>(
    `SELECT last_error FROM alert_messages
      WHERE last_error IS NOT NULL
      ORDER BY updated_at DESC, id DESC LIMIT 1`,
  );
  const lastSent = get<{ sent_at: string | null }>(
    `SELECT sent_at FROM alert_messages
      WHERE state = 'sent' ORDER BY sent_at DESC, id DESC LIMIT 1`,
  );
  return {
    counts,
    recent,
    lastError: lastError?.last_error ? sanitizeAlertText(lastError.last_error, 480) : null,
    lastSentAt: lastSent?.sent_at ?? null,
  };
}

/* ------------------------------------------------------------------ */
/* Scheduler (heartbeat, pending retry, daily window)                 */
/* ------------------------------------------------------------------ */

export interface AlertSchedulerOptions {
  ownerId?: string;
  now?: () => Date;
  heartbeatMs?: number;
  maintenanceMs?: number;
}

let schedulerStop: (() => void) | null = null;

/**
 * Start heartbeat + maintenance timers. Only the process that owns the
 * instance lock passes `ownerId`. Timers are unref'd so tests/CLI exits are
 * not held open.
 */
export function startAlertScheduler(options: AlertSchedulerOptions = {}): () => void {
  if (schedulerStop) return schedulerStop;
  const now = options.now ?? (() => new Date());
  const timers: ReturnType<typeof setInterval>[] = [];
  let lastDailyKey: string | null = null;
  let ticking = false;

  if (options.ownerId) {
    const ownerId = options.ownerId;
    const heartbeatTimer = setInterval(() => {
      if (!heartbeatInstanceLock(ownerId, now())) {
        recordEvent({
          severity: 'error',
          category: 'instance.lock_lost',
          message: '实例锁心跳更新失败：锁已被其他进程接管',
        });
      }
    }, options.heartbeatMs ?? INSTANCE_LOCK_HEARTBEAT_MS);
    heartbeatTimer.unref?.();
    timers.push(heartbeatTimer);
  }

  const tick = async (): Promise<void> => {
    if (ticking) return;
    ticking = true;
    try {
      const current = now();
      await runAlertMaintenance({ now: () => current });
      const settings = getSettings();
      const timeZone = settings.timezone || 'Asia/Shanghai';
      const key = localDateKey(current, timeZone);
      if (key !== lastDailyKey && localHour(current, timeZone) >= DAILY_SUMMARY_HOUR) {
        lastDailyKey = key;
        await runDailyMaintenance({ now: () => current });
      }
    } catch (error) {
      recordEvent({
        severity: 'error',
        category: 'alert.maintenance_failed',
        message: `告警维护任务失败：${(error as Error).message}`,
      });
    } finally {
      ticking = false;
    }
  };

  const maintenanceTimer = setInterval(() => {
    void tick();
  }, options.maintenanceMs ?? 60_000);
  maintenanceTimer.unref?.();
  timers.push(maintenanceTimer);
  void tick();

  schedulerStop = () => {
    for (const timer of timers) clearInterval(timer);
    schedulerStop = null;
  };
  return schedulerStop;
}

export function stopAlertScheduler(): void {
  schedulerStop?.();
}
