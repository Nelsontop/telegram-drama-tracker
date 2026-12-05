/**
 * 网页适配器级故障的全局熔断（2026-12-05 16:35 事故）。
 *
 * 现场：31 秒内 8 条任务（#171–#178）各被判 3 次硬失败，24 条
 * `attachment_unavailable` 失败记录刷屏；17:30 重启后同一批 mid 又能读——这是
 * **页面级瞬时不可读**，不是消息被删。单车道（同一时刻只跑一条重媒体作业）会把
 * 队列里每个任务的硬失败预算逐个烧掉，所以需要一个跨任务的闸门：网页连续读不到
 * 东西就停一会儿，等页面自己恢复。
 *
 * 语义（纯内存、时钟可注入，见 server/test/115-adapter-failure-breaker.test.ts）：
 *  - 只统计网页类错误码（`attachment_unavailable` / `web_changed`）；网络错误、
 *    暂存缺失等与页面状态无关的失败一律不影响熔断；调用方（`services/download.ts`）
 *    按「每条任务**本轮第一次**硬失败」上报——同一条任务在窗口内反复重试只说明那
 *    一条消息读不到，不是多条证据（判定「页面坏了」看的是多条不同任务）；
 *  - 滑动窗口 ADAPTER_FAILURE_WINDOW_MS 内累计到 ADAPTER_FAILURE_THRESHOLD 次 →
 *    暂停认领 ADAPTER_QUEUE_PAUSE_MS，并**清零计数**（否则暂停结束后第一次失败
 *    就会再次熔断）；
 *  - 熔断打开那一刻写**一条** `category:'adapter'` 事件；后续重复失败只保持暂停，
 *    不重复刷事件、也不无限叠加暂停时长；
 *  - 任何一次成功下载即视为页面恢复：清零计数并解锁。
 */

import { recordEvent } from '../events.ts';

/** 统计窗口：5 分钟内累计的网页类失败才互相累加。 */
export const ADAPTER_FAILURE_WINDOW_MS = 5 * 60_000;
/** 窗口内第 3 次网页类失败即熔断。 */
export const ADAPTER_FAILURE_THRESHOLD = 3;
/** 熔断后暂停认领下载任务的时长。 */
export const ADAPTER_QUEUE_PAUSE_MS = 10 * 60_000;

/** 与页面状态绑定的错误码；只有它们参与熔断。 */
const ADAPTER_CLASS_CODES: ReadonlySet<string> = new Set(['attachment_unavailable', 'web_changed']);

/** 窗口内的失败时间戳（epoch ms）。 */
let failureTimes: number[] = [];
/** 暂停截止时间（epoch ms）；null = 未熔断。 */
let pausedUntil: number | null = null;
/** 当前这次暂停是否已经写过事件（打开只写一条）。 */
let pauseNoticeWritten = false;

export function isAdapterClassFailure(code: string | null | undefined): boolean {
  return code != null && ADAPTER_CLASS_CODES.has(code);
}

/** 丢掉滑出窗口的时间戳。 */
function pruneWindow(nowMs: number): void {
  const cutoff = nowMs - ADAPTER_FAILURE_WINDOW_MS;
  failureTimes = failureTimes.filter((at) => at > cutoff);
}

/**
 * 暂停截止时间；暂停中返回时间戳，否则 null。
 * 顺手做过期判断：过期的暂停在这里被清掉（计数在熔断打开时已清零，自然重新累计）。
 */
export function adapterQueuePausedUntil(nowMs: number = Date.now()): number | null {
  if (pausedUntil === null) return null;
  if (nowMs >= pausedUntil) {
    pausedUntil = null;
    pauseNoticeWritten = false;
    return null;
  }
  return pausedUntil;
}

export function noteAdapterFailure(
  code: string | null | undefined,
  nowMs: number = Date.now(),
): void {
  if (!isAdapterClassFailure(code)) return;
  // 暂停中：保持现有暂停（不叠加、不重复写事件），也刻意不计入下一轮窗口——
  // 否则暂停到期时窗口里已经攒满 3 次，一次失败就再次熔断。
  if (adapterQueuePausedUntil(nowMs) !== null) return;

  pruneWindow(nowMs);
  failureTimes.push(nowMs);
  if (failureTimes.length < ADAPTER_FAILURE_THRESHOLD) return;

  failureTimes = [];
  pausedUntil = nowMs + ADAPTER_QUEUE_PAUSE_MS;
  if (pauseNoticeWritten) return;
  pauseNoticeWritten = true;
  try {
    recordEvent({
      category: 'adapter',
      severity: 'warning',
      message: `网页适配器连续失败 ${ADAPTER_FAILURE_THRESHOLD} 次，暂停认领下载任务 ${
        ADAPTER_QUEUE_PAUSE_MS / 60_000
      } 分钟（最近：${code}）`,
      data: { code, windowMs: ADAPTER_FAILURE_WINDOW_MS, pauseMs: ADAPTER_QUEUE_PAUSE_MS },
    });
  } catch {
    // 事件表不可用（DB 关闭/单测未初始化）绝不能让熔断逻辑抛错打断下载链路。
  }
}

/** 一次成功下载 = 页面恢复：清零计数并解除暂停。 */
export function noteAdapterSuccess(): void {
  failureTimes = [];
  pausedUntil = null;
  pauseNoticeWritten = false;
}

/** 测试 seam：模块状态在单进程内跨用例存活，必须显式重置。 */
export function resetAdapterFailureBreakerForTests(): void {
  failureTimes = [];
  pausedUntil = null;
  pauseNoticeWritten = false;
}
