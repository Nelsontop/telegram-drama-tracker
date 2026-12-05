import { getAdapter } from '../runtime.ts';
import { all, get } from '../db/index.ts';
import type { TelegramConnectionState, TelegramStatus } from '../adapters/types.ts';
import * as queue from './task-queue.ts';
import type { TaskRow } from './task-queue.ts';

/**
 * 认领前的 Telegram 授权门禁（R3）。
 *
 * 2026-12-05 08:11:46 重启后 `startWorkerLoop()` 立刻每秒 tick，而会话恢复还在
 * 后台跑：08:11:49 / 08:11:52 / 08:12:01 连续认领 #168 / #170 / #171，三条都在
 * 0.3 秒内以 `not_connected` 失败，白烧 attempts / hard_failures；08:12:02
 * `promoteWaitingTasks` 又把它们翻回 `retry_scheduled`，用户看到的就是「重试失败」。
 *
 * 这个 module 是那个窗口的唯一 owner：
 *   - `downloadReadiness`：adapter 状态 = 「现在能不能诚实地开始一次下载」，
 *     带短 TTL 缓存与超时保护（页面卡死不得拖住共享 tick pump），永不抛；
 *   - `hasRunnableDownloadTask`：一条廉价 SQL，空转 tick 不再去读页面；
 *   - `parkTasksBlockedByAuth`：未授权时把可运行行落到 `waiting_auth`，
 *     不消耗任何重试预算。反向逻辑（授权恢复 → `retry_scheduled`）已经由
 *     `reconcile.promoteWaitingTasks` 负责，这里不重复实现。
 */

/** 默认缓存窗口：3s ≈ 重启窗口里一个 tick 的量级，够挡住连发 tick 又不至于延迟恢复。 */
const DEFAULT_CACHE_TTL_MS = 3_000;
const MAX_CACHE_TTL_MS = 60_000;
/** 单次 `status()` 的超时：页面卡死时也不许让 tick 挂住。 */
const DEFAULT_STATUS_TIMEOUT_MS = 8_000;
const MAX_STATUS_TIMEOUT_MS = 60_000;
/** 一轮最多落库多少条：够覆盖重启窗口里的积压，又不至于一次 tick 写爆队列。 */
const PARK_LIMIT = 50;

const NOT_CONNECTED_CODE = 'not_connected';
const NOT_CONNECTED_MESSAGE = 'Telegram 尚未授权，等待授权恢复后自动重试';

export interface DownloadReadiness {
  ready: boolean;
  /** adapter 抛错（页面崩/浏览器没起来）时为 null。 */
  state: TelegramConnectionState | null;
  /** 未就绪的原因（用户可见日志/事件用）；ready 时为 null。 */
  reason: string | null;
}

function envMs(name: string, fallback: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.min(max, Math.trunc(value));
}

let cacheTtlOverrideMs: number | null = null;
let cache: { at: number; value: DownloadReadiness } | null = null;

function cacheTtlMs(): number {
  if (cacheTtlOverrideMs !== null) return cacheTtlOverrideMs;
  return envMs('DOWNLOAD_READY_CACHE_MS', DEFAULT_CACHE_TTL_MS, MAX_CACHE_TTL_MS);
}

function statusTimeoutMs(): number {
  const raw = envMs('DOWNLOAD_READY_TIMEOUT_MS', DEFAULT_STATUS_TIMEOUT_MS, MAX_STATUS_TIMEOUT_MS);
  // 0 只会被读成「立刻超时」，把每次探测都判成未就绪：这种情况回落默认值。
  return raw > 0 ? raw : DEFAULT_STATUS_TIMEOUT_MS;
}

/** Test seam: forget the cached readiness and the TTL override. */
export function resetDownloadReadinessCacheForTests(): void {
  cache = null;
  cacheTtlOverrideMs = null;
}

/** Test seam: force a TTL (`0` = no caching, `null` = back to env/default). */
export function setDownloadReadinessCacheTtlForTests(ms: number | null): void {
  cacheTtlOverrideMs =
    ms === null ? null : Math.min(MAX_CACHE_TTL_MS, Math.max(0, Math.trunc(ms)));
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * One adapter status read with a hard timeout. The race loser may still reject
 * later, so its rejection is swallowed here: a timed-out probe must never turn
 * into an unhandled rejection.
 */
async function readAdapterStatus(): Promise<DownloadReadiness> {
  const timeoutMs = statusTimeoutMs();
  const timeoutMarker = Symbol('download-readiness-timeout');
  const request: Promise<TelegramStatus> = Promise.resolve().then(() => getAdapter().status());
  request.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const raced = await Promise.race<TelegramStatus | typeof timeoutMarker>([
      request,
      new Promise<typeof timeoutMarker>((resolve) => {
        timer = setTimeout(() => resolve(timeoutMarker), timeoutMs);
      }),
    ]);
    if (raced === timeoutMarker) {
      return {
        ready: false,
        state: null,
        reason: `telegram adapter status timeout after ${timeoutMs}ms`,
      };
    }
    return {
      ready: raced.state === 'ready',
      state: raced.state,
      reason: raced.state === 'ready' ? null : (raced.lastError ?? null),
    };
  } catch (error) {
    return { ready: false, state: null, reason: describeError(error) };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * Is Telegram authorized right now? Never throws. Cached for a few seconds so a
 * burst of ticks cannot hammer the page; `now` is the clock seam tests need.
 */
export async function downloadReadiness(now: () => number = Date.now): Promise<DownloadReadiness> {
  const ttl = cacheTtlMs();
  if (ttl > 0 && cache !== null && now() - cache.at < ttl) return cache.value;
  const value = await readAdapterStatus();
  cache = { at: now(), value };
  return value;
}

/**
 * Cheap queue probe: is there a task a claim could pick up right now?
 * Mirrors `queue.claimNextTask`'s predicate (`queued`, or a due `retry_scheduled`)
 * and, defensively, skips rows a live lease still owns — the gate must never
 * book a row somebody else is holding.
 */
const RUNNABLE_WHERE = `(state = 'queued'
          OR (state = 'retry_scheduled' AND (next_retry_at IS NULL OR next_retry_at <= ?)))
     AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ?)`;

export function hasRunnableDownloadTask(now: Date = new Date()): boolean {
  const nowIsoStr = now.toISOString();
  const row = get<{ found: number }>(
    `SELECT 1 AS found FROM download_tasks WHERE ${RUNNABLE_WHERE} LIMIT 1`,
    nowIsoStr,
    nowIsoStr,
  );
  return row !== undefined;
}

/**
 * Park runnable tasks in `waiting_auth` instead of letting a claim burn an
 * attempt on `not_connected`. No retry budget is touched and no leased/in-flight
 * row is ever selected (see `RUNNABLE_WHERE`).
 */
export async function parkTasksBlockedByAuth(now: Date = new Date()): Promise<number> {
  const nowIsoStr = now.toISOString();
  const rows = all<TaskRow>(
    `SELECT * FROM download_tasks WHERE ${RUNNABLE_WHERE} ORDER BY id ASC LIMIT ?`,
    nowIsoStr,
    nowIsoStr,
    PARK_LIMIT,
  );
  let parked = 0;
  for (const task of rows) {
    const row = queue.transitionTask(
      task,
      {
        state: 'waiting_auth',
        errorCode: NOT_CONNECTED_CODE,
        errorMessage: NOT_CONNECTED_MESSAGE,
        nextRetryAt: null,
        leaseOwner: null,
        leaseExpiresAt: null,
      },
      { eventMessage: `任务 #${task.id} 等待 Telegram 授权后自动重试` },
    );
    if (row) parked += 1;
  }
  return parked;
}
