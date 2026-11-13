/**
 * 扫描最新页的头部判定（纯函数、无副作用、可单测）。
 *
 * 长期运行的 Web K 页面进程可能对某个 peer 的头部不前进：`getHistory({offsetId:0})`
 * 每次「成功」返回同一页旧消息，扫描链路上没有任何错误。这里把「页面本地头部」与
 * 服务端 `messages.getPeerDialogs.top_message` 对比，把静默陈旧变成可判定的动作。
 */

/** 落后时最多每频道每 5 分钟重载一次页面。 */
export const HEAD_RELOAD_COOLDOWN_MS = 5 * 60_000;

/** 同一频道、同一动作的头部守卫事件最多每 10 分钟记录一次（只在写事件时生效）。 */
export const HEAD_GUARD_EVENT_INTERVAL_MS = 10 * 60_000;

export type HeadAction = 'ok' | 'reload' | 'fail';

/** 头部守卫事件的动作维度：节流按「频道 + action」分别计数。 */
export type HeadGuardEventAction = 'reload' | 'fail' | 'reload_still_behind';

export type HeadReason =
  | 'in_sync'
  | 'server_head_unknown'
  | 'local_unknown'
  | 'behind'
  | 'behind_cooldown';

export interface HeadDecisionInput {
  /** 页面最新页首条 mid；无消息或无法读取时为 null。 */
  localHead: number | null;
  /** 服务端对话头部 mid；探针不可用时为 null。 */
  serverHead: number | null;
  /** 上一次重载该频道页面的时间戳（ms），从未重载为 null。 */
  lastReloadAt: number | null;
  now: number;
  cooldownMs: number;
}

export interface HeadDecision {
  action: HeadAction;
  reason: HeadReason;
}

/**
 * 判定规则（顺序即优先级）：
 *  - 服务端头部未知 → ok（没有证据就保持旧行为）；
 *  - 本地头部未知且服务端已知 → reload（页面连一页都读不到，必须重载再看）；
 *  - 本地 >= 服务端 → ok；
 *  - 落后且不在冷却内 → reload；
 *  - 落后但在冷却内 → fail（不再盲目重载）。
 */
export function decideHeadAction(input: HeadDecisionInput): HeadDecision {
  const { localHead, serverHead, lastReloadAt, now, cooldownMs } = input;
  if (serverHead === null || !Number.isFinite(serverHead)) {
    return { action: 'ok', reason: 'server_head_unknown' };
  }
  if (localHead === null || !Number.isFinite(localHead)) {
    return { action: 'reload', reason: 'local_unknown' };
  }
  if (localHead >= serverHead) return { action: 'ok', reason: 'in_sync' };
  if (lastReloadAt === null || !Number.isFinite(lastReloadAt) || now - lastReloadAt >= cooldownMs) {
    return { action: 'reload', reason: 'behind' };
  }
  return { action: 'fail', reason: 'behind_cooldown' };
}

/**
 * 事件节流判定（纯函数）：只在写「记录」这一层去重，不参与任何失败/重载决策。
 *
 *  - 从未记录过，或距上次记录已达到窗口（含恰好等于）→ 允许记录；
 *    此时把窗口内被压掉的次数原样带出，由调用方追加到消息里并清零；
 *  - 窗口内 → 不记录，调用方只做 suppressed 累加。
 */
export function throttleHeadGuardEvent(input: {
  lastEmittedAt: number | null;
  suppressed: number;
  now: number;
  intervalMs: number;
}): { emit: boolean; suppressedToReport: number } {
  const { lastEmittedAt, suppressed, now, intervalMs } = input;
  const expired =
    lastEmittedAt === null || !Number.isFinite(lastEmittedAt) || now - lastEmittedAt >= intervalMs;
  if (!expired) return { emit: false, suppressedToReport: 0 };
  const carried = Number.isFinite(suppressed) && suppressed > 0 ? Math.floor(suppressed) : 0;
  return { emit: true, suppressedToReport: carried };
}
