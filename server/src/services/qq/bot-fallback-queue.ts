/**
 * 兜底排队（feat-12-05-bot-fallback-queue，design §2/§3）。
 *
 * 频道 0 命中后，`bot-fallback` 先用机器人索引做一次确定性匹配；如果适配器
 * 正忙（另一个 bot 动作在跑 / 页面暂不可用），这次查询就**入队**，不再让用户
 * 稍后重发。下载 worker 的空闲 tick 逐条执行（`processBotFallbackQueue`），
 * 结果用主动消息发回原群。
 *
 * 状态机（`bot_fallback_requests.state`）：
 *
 *   pending ──claim──▶ running ──成功/明确结论──▶ done
 *      ▲                  │
 *      └──busy/not_connected/failed 退避──┘
 *                         └──尝试超限/TTL──▶ failed / expired
 *
 * 三个约束由表结构保证，而不是调用方记得：
 *  1. 部分唯一索引 `(group_open_id, normalized_title) WHERE state IN ('pending','running')`：
 *     同群同片名在队列里最多一条；重复触发返回 `duplicate:true`，不会重复问 bot。
 *  2. 每群 `state='pending'` 最多 3 条（`BOT_FALLBACK_QUEUE_MAX_PENDING_PER_GROUP`）；
 *     第 4 条抛 `bot_fallback_queue_full`，调用方退回原来的 `busy` 语义。
 *  3. TTL 30 分钟：入队时顺手把过期行标 `expired`，过期行不参与去重、不参与上限、
 *     不会被 process 取走。
 *
 * `processBotFallbackQueue` 不抛异常：任何失败都落到行状态或 events，下载 worker
 * 的空闲 tick 不会因为排队任务而报错。
 */

import { get, run, transaction } from '../../db/index.ts';
import { recordEvent } from '../../events.ts';
import { AppError } from '../../lib/errors.ts';
import {
  ambiguousHint,
  botFallbackDownload,
  normalizeBotTitle,
  sanitizeErrorMessage,
  type BotFallbackDeps,
  type BotFallbackOutcome,
} from './bot-fallback.ts';
import { sendActiveOnce } from './active-message.ts';

/* ------------------------------------------------------------------ 常量 */

/** 排队请求的存活时间：超过后标 `expired`，不再执行（design §2）。 */
export const BOT_FALLBACK_QUEUE_TTL_MS = 30 * 60_000;
/** 每群同时 pending 的上限（design §2）。 */
export const BOT_FALLBACK_QUEUE_MAX_PENDING_PER_GROUP = 3;
/** 单条请求最多尝试次数；busy 到这里就转 failed + 超时文案（design §3）。 */
export const BOT_FALLBACK_QUEUE_MAX_ATTEMPTS = 5;
/** 适配器忙的退避：30s 后 worker 的下一个空闲 tick 再试（design §2）。 */
export const BOT_FALLBACK_QUEUE_BUSY_BACKOFF_MS = 30_000;
/** 会话未就绪 / 查询失败 / 冷却中的退避：60s（design §3）。 */
export const BOT_FALLBACK_QUEUE_RETRY_BACKOFF_MS = 60_000;

/* ------------------------------------------------------------------ 类型 */

export interface EnqueueInput {
  groupOpenId: string;
  /** 触发这次排队的 QQ 命令；独立调用（测试/脚本）可以为空。 */
  commandId?: number | null;
  /** 用户给的片名（原样，未归一化）。 */
  title: string;
}

export type EnqueueResult = {
  id: number;
  /** 同群同归一化片名已有未结束请求：没有新建行。 */
  duplicate: boolean;
  /** 入队后该群 pending 条数。 */
  pending: number;
};

export interface ProcessBotFallbackQueueOptions {
  /** 一次最多处理几条；默认 1（worker 空闲 tick 的节奏）。 */
  limit?: number;
  /** 时间源（epoch ms）；TTL / 退避 / 到期判断都用它。 */
  now?: () => number;
  /**
   * 机器人兜底的注入缝，默认走真实 `botFallbackDownload`。测试用它模拟
   * busy / not_connected，避免真的去问机器人。
   */
  deps?: BotFallbackDeps;
}

export interface ProcessBotFallbackQueueResult {
  /** 本次实际 claim 并处理的行数（TTL 清理不计入）。 */
  processed: number;
  /**
   * 本次没有动队列的原因。`busy_downloads` = 存在可运行/在飞下载，
   * 机器人查询会撞上适配器的 bot 会话占用（download 会抛 `bot_chat_busy` →
   * retry → hard_failures+1），所以整轮跳过、任何行都不改。
   */
  skipped?: 'busy_downloads';
}

type QueueState = 'pending' | 'running' | 'done' | 'failed' | 'expired';

interface BotFallbackRequestRow {
  id: number;
  group_open_id: string;
  command_id: number | null;
  title: string;
  normalized_title: string;
  state: QueueState;
  attempts: number;
  next_attempt_at: string | null;
  expires_at: string;
  last_error: string | null;
  result_json: string | null;
  created_at: string;
  updated_at: string;
}

/* ------------------------------------------------------------------ 工具 */

function isoAt(nowMs: number): string {
  return new Date(nowMs).toISOString();
}

function recordQueueEvent(
  severity: 'info' | 'warning',
  message: string,
  data: Record<string, unknown>,
): void {
  try {
    recordEvent({ severity, category: 'bot', message, data });
  } catch {
    /* 观测不能影响排队：数据库不可用时事件丢弃即可 */
  }
}

/** 每群 pending 条数（`running` 不计入上限，与 design §2 的「pending ≤3」一致）。 */
function pendingCount(groupOpenId: string): number {
  const row = get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM bot_fallback_requests WHERE group_open_id = ? AND state = 'pending'",
    groupOpenId,
  );
  return Number(row?.n ?? 0);
}

/**
 * 「现在有可运行/在飞的下载任务吗」（CAVEAT-1 的廉价探测，design §4 的互斥）。
 *
 * 机器人兜底会占用适配器的 bot 会话；下载侧 `download()` 的
 * `assertBotChatIdle()` 遇到 bot 会话被占会抛 `bot_chat_busy` → 任务落 `retry` →
 * `hard_failures+1`（线上 max_attempts=3，失败会表现为 attempts_exhausted）。
 * 队列 pump 只在「没有任何下载会碰适配器」时启动：一条 `SELECT 1 ... LIMIT 1`
 * 覆盖排队/在飞/校验/归档，比轮询 adapter.status 便宜得多。
 *
 * 本探测独立于 `services/download-gate.ts`（那是另一个切片的认领门禁），
 * 保持本切片自包含。
 */
export function hasRunnableDownloadTask(): boolean {
  const row = get<{ one: number }>(
    `SELECT 1 AS one FROM download_tasks
      WHERE state IN ('queued','waiting_auth','retry_scheduled','downloading','verifying','archiving')
      LIMIT 1`,
  );
  return row !== undefined;
}

/**
 * TTL 清理：pending/running 且已过期的行标 `expired`。
 * 进程崩溃留下的 `running` 也靠这里收尾，不会永远占着唯一索引。
 * 返回被清理的行数。
 */
function expireOverdue(nowIsoText: string): number {
  const result = run(
    `UPDATE bot_fallback_requests
        SET state = 'expired', updated_at = ?
      WHERE state IN ('pending','running') AND expires_at <= ?`,
    nowIsoText,
    nowIsoText,
  );
  return result.changes;
}

/* ------------------------------------------------------------------ 入队 */

/**
 * 登记一条兜底请求。同步执行（SQLite 本地、单进程），返回行 id 与当前 pending 数。
 *
 * - 同群同归一化片名的 pending/running 行已存在 ⇒ `duplicate:true`（不新增）；
 * - 每群 pending 已到 3 条 ⇒ 抛 `bot_fallback_queue_full`，调用方保持 busy 语义；
 * - 过期行先被标 `expired`，既不挡去重也不占上限。
 */
export function enqueueBotFallbackRequest(input: EnqueueInput): EnqueueResult {
  const groupOpenId = String(input.groupOpenId ?? '').trim();
  const title = String(input.title ?? '').trim();
  if (groupOpenId === '') {
    throw new AppError(400, 'bot_fallback_group_required', '排队请求缺少群标识');
  }
  if (title === '') {
    throw new AppError(400, 'bot_fallback_title_required', '排队请求缺少片名');
  }
  const normalized = normalizeBotTitle(title);
  if (normalized === '') {
    throw new AppError(400, 'bot_fallback_title_required', '排队请求的片名没有有效字符');
  }

  const nowMs = Date.now();
  const nowIsoText = isoAt(nowMs);

  return transaction(() => {
    expireOverdue(nowIsoText);

    const duplicate = get<{ id: number }>(
      `SELECT id FROM bot_fallback_requests
        WHERE group_open_id = ? AND normalized_title = ? AND state IN ('pending','running')
        ORDER BY id ASC LIMIT 1`,
      groupOpenId,
      normalized,
    );
    if (duplicate !== undefined) {
      const pending = pendingCount(groupOpenId);
      recordQueueEvent('info', `机器人兜底请求已在队列中：「${title}」`, {
        groupOpenId,
        commandId: input.commandId ?? null,
        title,
        requestId: Number(duplicate.id),
        pending,
        duplicate: true,
      });
      return { id: Number(duplicate.id), duplicate: true, pending };
    }

    const pending = pendingCount(groupOpenId);
    if (pending >= BOT_FALLBACK_QUEUE_MAX_PENDING_PER_GROUP) {
      throw new AppError(
        429,
        'bot_fallback_queue_full',
        `该群已有 ${pending} 条排队请求，等空档处理后再试`,
        { groupOpenId, pending },
      );
    }

    const inserted = run(
      `INSERT INTO bot_fallback_requests
         (group_open_id, command_id, title, normalized_title, state, attempts,
          next_attempt_at, expires_at, last_error, result_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'pending', 0, NULL, ?, NULL, NULL, ?, ?)`,
      groupOpenId,
      input.commandId ?? null,
      title,
      normalized,
      isoAt(nowMs + BOT_FALLBACK_QUEUE_TTL_MS),
      nowIsoText,
      nowIsoText,
    );
    const requestId = Number(inserted.lastInsertRowid);
    recordQueueEvent('info', `机器人兜底请求已入队：「${title}」`, {
      groupOpenId,
      commandId: input.commandId ?? null,
      title,
      requestId,
      pending: pending + 1,
      expiresAt: isoAt(nowMs + BOT_FALLBACK_QUEUE_TTL_MS),
    });
    return { id: requestId, duplicate: false, pending: pending + 1 };
  });
}

/* ------------------------------------------------------------------ 出队 */

/**
 * 条件更新抢一行：先读一条到期的 pending，再 `UPDATE ... WHERE state='pending'`。
 * 拿不到（别的调用先抢走 / 状态已变）就返回 null，本次跳过。
 */
function claimNext(nowMs: number): BotFallbackRequestRow | null {
  const nowIsoText = isoAt(nowMs);
  const row = get<BotFallbackRequestRow>(
    `SELECT * FROM bot_fallback_requests
      WHERE state = 'pending'
        AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
        AND expires_at > ?
      ORDER BY created_at ASC, id ASC
      LIMIT 1`,
    nowIsoText,
    nowIsoText,
  );
  if (row === undefined) return null;
  const claimed = run(
    `UPDATE bot_fallback_requests
        SET state = 'running', attempts = attempts + 1, updated_at = ?
      WHERE id = ? AND state = 'pending'`,
    nowIsoText,
    row.id,
  );
  if (claimed.changes !== 1) return null;
  return { ...row, state: 'running', attempts: Number(row.attempts) + 1 };
}

function successText(outcome: Extract<BotFallbackOutcome, { kind: 'started' }>): string {
  return outcome.duplicate
    ? `排队任务完成：《${outcome.title}》机器人索引里有，第 ${outcome.episode} 集已在下载队列里。`
    : `排队任务完成：《${outcome.title}》机器人索引里有，已开始下载第 ${outcome.episode} 集。`;
}

/**
 * Queued near-miss text. The clause is `bot-fallback.ambiguousHint` (the same one
 * `watch-plan.buildBotFallbackNote` prints); this function owns only its queue
 * prefix, so the "同一条规则" of ADR-0008 exists once.
 */
export function ambiguousText(title: string, titles: readonly string[]): string {
  return `排队任务完成：《${title}》机器人里${ambiguousHint(titles)}`;
}

function timeoutText(title: string): string {
  return `排队超时：《${title}》没能查到，请重发「想看 ${title}」。`;
}

/**
 * 主动消息的投递结果只做观测：`dedupeText` 命中 / 群冷却 / 平台配额都会让
 * `sendActiveOnce` 返回 deferred，业务行已经落库，不能因此把队列任务重跑一遍
 * （重跑会再问一次 bot，也会撞上 bot 侧频率限制）。发送结果记在 `result_json`。
 */
async function deliverActive(
  row: BotFallbackRequestRow,
  text: string,
): Promise<string> {
  try {
    const result = await sendActiveOnce({
      groupOpenId: row.group_open_id,
      commandId: row.command_id,
      text,
      policy: { dedupeText: true },
    });
    if (result.outcome === 'sent') return 'sent';
    if (result.outcome === 'deferred') return `deferred:${result.reason}`;
    return result.outcome;
  } catch (error) {
    return `threw:${sanitizeErrorMessage(error)}`;
  }
}

async function finishDone(
  row: BotFallbackRequestRow,
  nowMs: number,
  text: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const sendState = await deliverActive(row, text);
  run(
    `UPDATE bot_fallback_requests
        SET state = 'done', last_error = ?, result_json = ?, updated_at = ?
      WHERE id = ?`,
    sendState === 'sent' ? null : `send:${sendState}`,
    JSON.stringify({ ...payload, send: sendState }),
    isoAt(nowMs),
    row.id,
  );
  recordQueueEvent(sendState === 'sent' ? 'info' : 'warning', `排队任务完成：《${row.title}》`, {
    groupOpenId: row.group_open_id,
    requestId: row.id,
    title: row.title,
    attempts: row.attempts,
    send: sendState,
    ...payload,
  });
}

/** 可重试原因：回 pending 并推进 next_attempt_at（由调用方决定退避时长）。 */
function scheduleRetry(
  row: BotFallbackRequestRow,
  nowMs: number,
  reason: string,
  delayMs: number,
): void {
  run(
    `UPDATE bot_fallback_requests
        SET state = 'pending', next_attempt_at = ?, last_error = ?, updated_at = ?
      WHERE id = ?`,
    isoAt(nowMs + delayMs),
    reason,
    isoAt(nowMs),
    row.id,
  );
  recordQueueEvent('info', `机器人兜底请求稍后重试：《${row.title}》`, {
    groupOpenId: row.group_open_id,
    requestId: row.id,
    title: row.title,
    attempts: row.attempts,
    reason,
    retryAt: isoAt(nowMs + delayMs),
  });
}

/** 尝试次数用尽 / TTL 内的最终失败：failed + 超时文案（群可见）。 */
async function failAndNotify(
  row: BotFallbackRequestRow,
  nowMs: number,
  reason: string,
): Promise<void> {
  const text = timeoutText(row.title);
  const sendState = await deliverActive(row, text);
  run(
    `UPDATE bot_fallback_requests
        SET state = 'failed', last_error = ?, result_json = ?, updated_at = ?
      WHERE id = ?`,
    reason,
    JSON.stringify({ kind: 'failed', reason, attempts: row.attempts, send: sendState }),
    isoAt(nowMs),
    row.id,
  );
  recordQueueEvent('warning', `机器人兜底排队失败：《${row.title}》`, {
    groupOpenId: row.group_open_id,
    requestId: row.id,
    title: row.title,
    attempts: row.attempts,
    reason,
    send: sendState,
  });
}

/** 内部异常（DB/代码）也要把行从 running 收尾，避免它卡住唯一索引。 */
function failSilently(row: BotFallbackRequestRow, nowMs: number, reason: string): void {
  try {
    run(
      `UPDATE bot_fallback_requests
          SET state = 'failed', last_error = ?, result_json = ?, updated_at = ?
        WHERE id = ?`,
      reason,
      JSON.stringify({ kind: 'failed', reason, attempts: row.attempts }),
      isoAt(nowMs),
      row.id,
    );
  } catch {
    /* 收尾也失败时只能留给 TTL 清理 */
  }
}

/** 一次执行：调用兜底、按结论落库/通知。任何异常都在内部消化。 */
async function handleRow(
  row: BotFallbackRequestRow,
  clock: () => number,
  deps: BotFallbackDeps,
): Promise<void> {
  const nowMs = clock();
  let outcome: BotFallbackOutcome;
  try {
    outcome = await botFallbackDownload(
      { title: row.title, groupOpenId: row.group_open_id, queueOnBusy: false },
      // 队列重试必须和排队使用同一个时间源，否则冷却/退避判断会各走各的时钟；
      // 也不传 commandId / 禁止再次入队：这一行已经在队列里，busy 只做退避。
      { ...deps, now: deps.now ?? (() => nowMs) },
    );
  } catch (error) {
    const message = sanitizeErrorMessage(error);
    failSilently(row, nowMs, `threw:${message}`);
    recordQueueEvent('warning', `机器人兜底排队执行异常：《${row.title}》`, {
      groupOpenId: row.group_open_id,
      requestId: row.id,
      title: row.title,
      attempts: row.attempts,
      error: message,
    });
    return;
  }

  try {
    switch (outcome.kind) {
      case 'started': {
        await finishDone(row, nowMs, successText(outcome), {
          kind: 'started',
          title: outcome.title,
          episode: outcome.episode,
          dramaId: outcome.dramaId,
          taskId: outcome.taskId,
          duplicate: outcome.duplicate,
        });
        return;
      }
      case 'no_result': {
        await finishDone(row, nowMs, `排队任务完成：《${row.title}》频道和机器人都没找到。`, {
          kind: 'no_result',
          title: row.title,
        });
        return;
      }
      case 'ambiguous': {
        await finishDone(row, nowMs, ambiguousText(row.title, outcome.titles), {
          kind: 'ambiguous',
          title: row.title,
          titles: outcome.titles,
        });
        return;
      }
      case 'subscription_required': {
        await finishDone(
          row,
          nowMs,
          `排队任务完成：《${row.title}》需要先在 Telegram 订阅机器人要求的两个频道。`,
          { kind: 'subscription_required', title: row.title },
        );
        return;
      }
      case 'busy': {
        // design §3：busy 退避 30s；到第 5 次仍是 busy ⇒ failed + 超时文案。
        if (row.attempts >= BOT_FALLBACK_QUEUE_MAX_ATTEMPTS) {
          await failAndNotify(row, nowMs, 'busy');
        } else {
          scheduleRetry(row, nowMs, 'busy', BOT_FALLBACK_QUEUE_BUSY_BACKOFF_MS);
        }
        return;
      }
      case 'not_connected':
      case 'cooldown':
      case 'queued':
      case 'failed': {
        // design §3：not_connected / failed 保持 pending、退避 60s，由 TTL 收尾；
        // 只有 busy 受「最多 5 次」约束（§2/§3），否则 Telegram 短暂离线就会把
        // 排队请求提前判死（重启窗口里几分钟未授权是常见情况）。
        // `cooldown` 是 bot-fallback 的同群同片 60s 冷却（排队本身在窗口内），
        // `queued` 只可能在调用方传了 commandId 时出现，这里按可重试兜底。
        const reason =
          outcome.kind === 'failed'
            ? `failed:${outcome.message}`
            : outcome.kind;
        scheduleRetry(row, nowMs, reason, BOT_FALLBACK_QUEUE_RETRY_BACKOFF_MS);
        return;
      }
    }
  } catch (error) {
    const message = sanitizeErrorMessage(error);
    failSilently(row, nowMs, `internal:${message}`);
    recordQueueEvent('warning', `机器人兜底排队落库失败：《${row.title}》`, {
      groupOpenId: row.group_open_id,
      requestId: row.id,
      title: row.title,
      attempts: row.attempts,
      error: message,
    });
  }
}

/**
 * 执行最多 `limit` 条到期请求。没有到期行时立即返回；不抛异常。
 *
 * 顺序：
 *  0. 互斥探测：存在可运行/在飞下载 ⇒ 直接返回 `skipped:'busy_downloads'`，
 *     连 TTL 清理都不做（任何行都不动）；
 *  1. TTL 清理（pending/running & 过期 → expired）；
 *  2. 循环 claim（条件更新 pending → running），调用 `botFallbackDownload`；
 *  3. 按结论落库：done / pending+退避 / failed。
 */
export async function processBotFallbackQueue(
  options: ProcessBotFallbackQueueOptions = {},
): Promise<ProcessBotFallbackQueueResult> {
  const clock = options.now ?? Date.now;
  const deps = options.deps ?? {};
  const limit = Math.max(1, Math.trunc(options.limit ?? 1));
  let processed = 0;

  // CAVEAT-1：与下载认领互斥。探测失败（DB 未初始化/关闭中）时退化为「没探测到」，
  // 让后面的 SQL 按自己的方式失败并记事件，绝不让探测本身抛出去。
  let busyDownloads = false;
  try {
    busyDownloads = hasRunnableDownloadTask();
  } catch {
    busyDownloads = false;
  }
  if (busyDownloads) {
    recordQueueEvent('info', '机器人排队跳过：有下载任务会占用适配器', {
      reason: 'busy_downloads',
    });
    return { processed: 0, skipped: 'busy_downloads' };
  }

  try {
    const expired = expireOverdue(isoAt(clock()));
    if (expired > 0) {
      recordQueueEvent('info', `机器人排队请求已过期：${expired} 条`, { expired });
    }
  } catch (error) {
    recordQueueEvent('warning', '机器人排队过期清理失败', {
      error: sanitizeErrorMessage(error),
    });
  }

  for (let index = 0; index < limit; index += 1) {
    let row: BotFallbackRequestRow | null = null;
    try {
      row = claimNext(clock());
    } catch (error) {
      recordQueueEvent('warning', '机器人排队取任务失败', {
        error: sanitizeErrorMessage(error),
      });
      break;
    }
    if (row === null) break;
    processed += 1;
    try {
      await handleRow(row, clock, deps);
    } catch (error) {
      // handleRow 已经把业务异常收进行状态；这里只兜底它的「框架异常」
      // （例如注入的时间源抛错），保证 process 的「不抛出」契约。
      const message = sanitizeErrorMessage(error);
      failSilently(row, Date.now(), `internal:${message}`);
      recordQueueEvent('warning', `机器人兜底排队执行器异常：《${row.title}》`, {
        groupOpenId: row.group_open_id,
        requestId: row.id,
        title: row.title,
        error: message,
      });
    }
  }

  return { processed };
}

/** 队列水位（运维/测试观测用）。 */
export function botFallbackQueueStats(): { pending: number; running: number } {
  const row = get<{ pending: number | null; running: number | null }>(
    `SELECT
       SUM(CASE WHEN state = 'pending' THEN 1 ELSE 0 END) AS pending,
       SUM(CASE WHEN state = 'running' THEN 1 ELSE 0 END) AS running
     FROM bot_fallback_requests`,
  );
  return {
    pending: Number(row?.pending ?? 0),
    running: Number(row?.running ?? 0),
  };
}

/** 测试钩子：清空队列表（生产只在进程重启后由 TTL 清理）。 */
export function resetBotFallbackQueueStateForTests(): void {
  try {
    run('DELETE FROM bot_fallback_requests');
  } catch {
    /* 数据库未初始化时没有可清的状态 */
  }
}
