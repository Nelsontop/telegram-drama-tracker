/**
 * QQ「想看」的机器人兜底（feat-12-05-qq-bot-fallback，design §1）。
 *
 * ADR-0004 仍然成立：频道 0 命中时 `watch-plan` 本来什么都不写。这里只增加一个
 * **例外入口**——先用机器人索引做一次确定性匹配，匹配上了才建剧/候选/任务；
 * 没有匹配、歧义、适配器忙、会话未就绪、机器人要订阅，一律不写业务行。
 *
 * 三段职责，顺序固定（design §1 流程）：
 *  1. 冷却：进程内 `<groupOpenId>:<归一化片名>` → 时间戳，60s 内不再打扰机器人
 *     （一次查询就是一条真实 Telegram 消息，还会被 bot 侧的频率限制盯上）；
 *  2. 确定性匹配：只读第 1 页（不翻页，控制延迟），标题归一化后一方包含另一方、
 *     长度比 ≥ 0.5 且较短一方 ≥ 4 字才算命中；命中多组不同标题 ⇒ `ambiguous`
 *     （不猜）；
 *  3. 落库：`importBotResource`（建剧/集/机器人订阅/候选）→ 取该剧 `kind='bot'`
 *     的订阅 + `findDrama` → `queueUnit(mode:'manual')`。任务幂等交给
 *     `queueUnit` 的 idempotency key，重复触发只得到 `duplicate`。
 *
 * 失败路径全部在落库之前（搜索/解析/门槛），因此「失败一律不落库」是本模块的
 * 结构性保证，而不是调用方记得回滚。
 */

import { get } from '../../db/index.ts';
import { recordEvent } from '../../events.ts';
import { AppError } from '../../lib/errors.ts';
import { isAdapterError } from '../../adapters/types.ts';
import {
  importBotResource,
  searchBot,
  type BotImportResult,
  type BotResultEntry,
  type BotSearchPage,
} from '../bot-query.ts';
import { findDrama, type DramaRow } from '../download.ts';
import {
  queueUnit,
  type QueueSubscription,
  type QueueUnitRequest,
  type UnitOutcome,
} from '../queueing.ts';
import { getSettings } from '../settings.ts';
import { enqueueBotFallbackRequest } from './bot-fallback-queue.ts';

/* ------------------------------------------------------------------ 契约类型 */

/**
 * 兜底结论。`started` 之外都是「没写成」，调用方据此保留 ADR-0004 的原回复并
 * 追加一行说明（文案在 `watch-plan.ts`，本模块不含面向用户的话术）。
 */
export type BotFallbackOutcome =
  | {
      kind: 'started';
      /** 机器人资源里的剧名（建剧/复用后的规范标题）。 */
      title: string;
      episode: number;
      dramaId: number;
      /** 该剧 `kind='bot'` 的订阅（下载任务的归属）。 */
      subscriptionId: number;
      /** 新建或复用的下载任务。 */
      taskId: number;
      /** `true` = 该集已有任务，本次没有新建（幂等命中）。 */
      duplicate: boolean;
    }
  | { kind: 'no_result' }
  | { kind: 'ambiguous'; titles: string[] }
  | { kind: 'subscription_required' }
  | { kind: 'not_connected' }
  /** 同群同片 60s 内重复触发（还没问机器人）。 */
  | { kind: 'cooldown' }
  /** 适配器页面被扫描/下载占用。 */
  | { kind: 'busy' }
  /**
   * busy 且允许排队（feat-12-05-bot-fallback-queue design §4）：请求已写入
   * `bot_fallback_requests`，下载 worker 的空闲 tick 会执行并把结果主动发回群。
   * `pending` 是该群当前 pending 条数（含这条）。
   */
  | { kind: 'queued'; pending: number }
  | { kind: 'failed'; message: string };

export interface BotFallbackInput {
  /** 用户给的片名（原样，未归一化）。 */
  title: string;
  /** QQ 群 openid：冷却键的维度，缺省时退化为全局键。 */
  groupOpenId?: string;
  /**
   * 触发这次兜底的 QQ 命令 id（feat-12-05-bot-fallback-queue）。只有
   * `executeWatchPlan` 的默认接线会带上它；独立调用可以省略，排队行里记 null。
   */
  commandId?: number | null;
  /**
   * busy 时是否允许入队。默认允许；队列自身执行时传 `false`，否则忙结果会被
   * 重新入队（同群同片命中去重后会得到 `queued`，永远重试不到成功）。
   */
  queueOnBusy?: boolean;
}

/* -------------------------------------------------------------------- 常量 */

/** 同群同片名的触发冷却（design §1.1）。 */
export const BOT_FALLBACK_COOLDOWN_MS = 60_000;
/**
 * 标题长度比阈值（design §1.3 + Lead 决策）：短边不足长边的 50% 不算确定性命中。
 * 真实场景 `白色黑手党时代`(7) 被 `Doctor X：白色黑手党时代`(14) 包含，7/14 = 0.5
 * 必须过。
 */
export const BOT_FALLBACK_LENGTH_RATIO = 0.5;
/**
 * 确定性匹配的最短边长（≥4 字）。只靠比值挡不住「白色」「复仇」这类两字短词：
 * 3 字查询在 5 字标题里比值已达 0.6，仍然不是同一部剧。
 */
export const BOT_FALLBACK_MIN_MATCH_LENGTH = 4;
/** 歧义回复最多列出的标题数（design §1.3「带前 3 个标题」）。 */
const MAX_AMBIGUOUS_TITLES = 3;
/** 冷却表的上限：超过时顺手清理过期项，避免进程内无限增长。 */
const COOLDOWN_PRUNE_THRESHOLD = 256;

/* --------------------------------------------------------------- 标题归一化 */

/** 空白/标点/符号（NFKC 之后全角已折半角；CJK 是字母，不会被吞）。 */
const TITLE_NOISE = /[\s\p{P}\p{S}]+/gu;
/** 尾部「第N集 / 第N期 / 第N季 / EPn / En / 19xx / 20xx」（design §1.3）。 */
const TRAILING_UNIT = /(?:第\s*\d{1,4}\s*[集话話期季]|ep\s*\d{1,4}|e\d{1,4}|(?:19|20)\d{2})$/u;

/**
 * 匹配用的规范标题：NFKC → 小写 → 去空白/标点/`#` → 反复剥掉尾部集数/年份。
 * 只用于比较，绝不写回 `dramas.title`。
 */
export function normalizeBotTitle(raw: string): string {
  let value = String(raw ?? '')
    .normalize('NFKC')
    .toLowerCase();
  value = value.replace(/#/gu, '');
  value = value.replace(TITLE_NOISE, '');
  // 「第1集 2024」这类尾巴要连续剥两轮才干净。
  for (;;) {
    const stripped = value.replace(TRAILING_UNIT, '');
    if (stripped === value) break;
    value = stripped;
  }
  return value;
}

/**
 * 确定性命中判据（design §1.3 + Lead 决策）：一方包含另一方，且
 *  - 长度比 `min/max ≥ 0.5`（防短查询命中长标题）；
 *  - 较短一方 `≥ 4` 字（挡「白色」「复仇」这类两字短词）。
 * 两条同时满足才算同一部剧，绝不靠"看起来像"。
 */
function isDeterministicMatch(left: string, right: string): boolean {
  if (left === '' || right === '') return false;
  if (!left.includes(right) && !right.includes(left)) return false;
  const shorter = Math.min(left.length, right.length);
  const longer = Math.max(left.length, right.length);
  if (shorter < BOT_FALLBACK_MIN_MATCH_LENGTH) return false;
  return longer > 0 && shorter / longer >= BOT_FALLBACK_LENGTH_RATIO;
}

export type BotFallbackMatch =
  | { kind: 'matched'; entry: BotResultEntry; normalizedTitle: string }
  | { kind: 'ambiguous'; titles: string[] }
  | { kind: 'none' };

/**
 * 第 1 页结果 → 确定性匹配（design §1.3）。
 *
 * - 判据见 `isDeterministicMatch`（包含 + 长度比 ≥0.5 + 短边 ≥4 字）；
 * - 按归一化标题分组：>1 组 ⇒ `ambiguous`（带前 3 个原始标题，绝不自动挑）；
 * - 0 组 ⇒ `none`；
 * - 唯一一组 ⇒ 取 `episode` 最小且 ≥1 的条目；整组没有集数时取第一条。
 */
export function pickBotFallbackMatch(
  requestTitle: string,
  results: readonly BotResultEntry[],
): BotFallbackMatch {
  const requested = normalizeBotTitle(requestTitle);
  if (requested === '') return { kind: 'none' };

  const groups = new Map<string, BotResultEntry[]>();
  for (const entry of results) {
    const key = normalizeBotTitle(entry.title);
    if (key === '') continue;
    if (!isDeterministicMatch(requested, key)) continue;
    const bucket = groups.get(key);
    if (bucket === undefined) groups.set(key, [entry]);
    else bucket.push(entry);
  }

  if (groups.size === 0) return { kind: 'none' };
  if (groups.size > 1) {
    const titles: string[] = [];
    for (const bucket of groups.values()) {
      const title = bucket[0]?.title;
      if (typeof title === 'string' && title !== '') titles.push(title);
      if (titles.length >= MAX_AMBIGUOUS_TITLES) break;
    }
    return { kind: 'ambiguous', titles };
  }

  const only = [...groups.entries()][0];
  if (only === undefined) return { kind: 'none' };
  const [normalizedTitle, entries] = only;
  const numbered = entries
    .filter((entry) => entry.episode !== null && entry.episode >= 1)
    .sort((left, right) => (left.episode ?? 0) - (right.episode ?? 0));
  const chosen = numbered[0] ?? entries[0];
  if (chosen === undefined) return { kind: 'none' };
  return { kind: 'matched', entry: chosen, normalizedTitle };
}

/* ---------------------------------------------------------------- 冷却（进程内） */

const cooldowns = new Map<string, number>();

/** 测试钩子：清空冷却表（生产只在进程重启时清空）。 */
export function resetBotFallbackCooldownForTests(): void {
  cooldowns.clear();
}

function cooldownKey(groupOpenId: string | undefined, normalizedTitle: string): string {
  return `${groupOpenId ?? ''}:${normalizedTitle}`;
}

/** 冷却中？顺带清理过期项（同一 key 只是读，不重置时间戳）。 */
function coolingDown(key: string, now: number): boolean {
  const startedAt = cooldowns.get(key);
  if (startedAt === undefined) return false;
  if (now - startedAt >= BOT_FALLBACK_COOLDOWN_MS) {
    cooldowns.delete(key);
    return false;
  }
  return true;
}

function startCooldown(key: string, now: number): void {
  if (cooldowns.size >= COOLDOWN_PRUNE_THRESHOLD) {
    for (const [candidate, startedAt] of cooldowns) {
      if (now - startedAt >= BOT_FALLBACK_COOLDOWN_MS) cooldowns.delete(candidate);
    }
  }
  cooldowns.set(key, now);
}

/* ---------------------------------------------------------------- 注入缝 */

export interface BotFallbackDeps {
  /** 机器人的第 1 页结果（默认 `searchBot`）。 */
  search?: (title: string) => Promise<BotSearchPage>;
  /** 导入资源（默认 `importBotResource`）。 */
  importResource?: (input: { token: string; episode: number }) => Promise<BotImportResult>;
  /** 该剧的 `kind='bot'` 订阅行（默认查库）。 */
  findSubscription?: (dramaId: number) => QueueSubscription | null;
  /** 剧行读取（默认 `download.findDrama`）。 */
  findDrama?: (dramaId: number) => DramaRow | null;
  /** 建任务（默认 `queueUnit`）。 */
  queue?: (
    subscription: QueueSubscription,
    drama: DramaRow,
    unit: { season: number; episode: number; segment: number; candidateId: number },
    request: QueueUnitRequest,
  ) => UnitOutcome;
  /** 冷却/事件时间源（默认 `Date.now`）。 */
  now?: () => number;
}

/** 机器人资源只归属一条 `kind='bot'` 订阅（`bot-query.ensureBotSubscription`）。 */
function botSubscriptionForDrama(dramaId: number): QueueSubscription | null {
  return (
    get<QueueSubscription>(
      `SELECT id, drama_id, kind, start_episode, allow_small_files
         FROM subscriptions
        WHERE drama_id = ? AND kind = 'bot'
        ORDER BY id ASC LIMIT 1`,
      dramaId,
    ) ?? null
  );
}

/* ------------------------------------------------------------------ 错误映射 */

function errorCodeOf(error: unknown): string | null {
  if (error instanceof AppError) return error.code;
  if (isAdapterError(error)) return error.code;
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && code !== '' ? code : null;
}

/**
 * 内部错误 → 群可见结论（design §1.6）。群里的文案固定，**不**透传 message：
 * message 只进 events，且先脱敏（token 形状的长串一律抹掉）。
 */
export function mapBotFallbackError(error: unknown): BotFallbackOutcome {
  // 适配器原始错误（跳过 bot-query 包装时才会见到）：占用 = busy。
  if (isAdapterError(error)) {
    if (error.code === 'not_connected') return { kind: 'not_connected' };
    if (error.code === 'unsupported') return { kind: 'busy' };
    return { kind: 'failed', message: sanitizeErrorMessage(error) };
  }
  const code = errorCodeOf(error);
  switch (code) {
    case 'not_connected':
      return { kind: 'not_connected' };
    // 页面被扫描/下载占用（`toBotQueryError` 的 503 adapter_busy）。
    case 'adapter_busy':
      return { kind: 'busy' };
    case 'bot_subscription_required':
      return { kind: 'subscription_required' };
    // 机器人 0 条可解析结果（422 bot_no_result）：产品语义是「机器人里也没有」，
    // 不是查询失败。ADR-0008 记录了这个映射。
    case 'bot_no_result':
      return { kind: 'no_result' };
    default:
      return { kind: 'failed', message: sanitizeErrorMessage(error) };
  }
}

/** Token 形状的长串一律抹掉；只用于 events/内部 message，永不出现在群里。 */
export function sanitizeErrorMessage(error: unknown): string {
  const raw =
    error instanceof Error
      ? `${error.name}: ${error.message}`
      : typeof error === 'string'
        ? error
        : 'unknown error';
  return raw
    .replace(/[A-Za-z0-9_-]{16,}/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

function recordFallbackEvent(
  severity: 'info' | 'warning',
  message: string,
  data: Record<string, unknown>,
): void {
  try {
    recordEvent({ severity, category: 'bot', message, data });
  } catch {
    /* 观测不能影响回复：数据库不可用时事件丢弃即可 */
  }
}

/* ---------------------------------------------------------------- 忙时排队 */

/**
 * busy → 排队（feat-12-05-bot-fallback-queue design §4）。
 *
 * 三个前置条件：
 *  1. 有群 openid：没有群就没有「回群」的落点；
 *  2. `qqBotFallbackQueueEnabled`（默认开）：产品开关；
 *  3. `qqBotEnabled`：排队结果靠主动消息回群，QQ bot 关着时这条路径不可能送达。
 *     真实 QQ「想看」命令只在 bot 启用时才会被工作流处理，因此这条在生产里是
 *     恒真；它同时让 112 的服务层直调（QQ 未启用）保持在原来的 `busy` 语义。
 *
 * 入队自身失败（例如每群 3 条 pending 已满）不改变群里的回复：退回 `busy`，
 * 用户看到「当前有下载/扫描在跑，稍后再试」。绝不因为排队出错而吞掉兜底结论。
 */
function enqueueBusyOutcome(
  requested: string,
  input: BotFallbackInput,
  outcome: BotFallbackOutcome,
): BotFallbackOutcome | null {
  if (outcome.kind !== 'busy') return null;
  if (input.queueOnBusy === false) return null;
  const groupOpenId = typeof input.groupOpenId === 'string' ? input.groupOpenId.trim() : '';
  if (groupOpenId === '') return null;
  try {
    const settings = getSettings();
    if (settings.qqBotFallbackQueueEnabled !== true) return null;
    if (settings.qqBotEnabled !== true) return null;
    const queued = enqueueBotFallbackRequest({
      groupOpenId,
      commandId: input.commandId ?? null,
      title: requested,
    });
    recordFallbackEvent('info', `机器人兜底已排队：「${requested}」`, {
      groupOpenId,
      commandId: input.commandId ?? null,
      title: requested,
      requestId: queued.id,
      pending: queued.pending,
      duplicate: queued.duplicate,
    });
    return { kind: 'queued', pending: queued.pending };
  } catch (error) {
    recordFallbackEvent('warning', `机器人兜底排队失败：「${requested}」`, {
      groupOpenId,
      title: requested,
      reason: errorCodeOf(error),
      error: sanitizeErrorMessage(error),
    });
    return null;
  }
}

/* ------------------------------------------------------------------ 主流程 */

/**
 * 频道 0 命中后的机器人兜底：搜一次、确定性命中才建剧/候选/任务。
 * 任何失败都返回「没写成」的结论，业务行保持原样（ADR-0004 + ADR-0008）。
 */
export async function botFallbackDownload(
  input: BotFallbackInput,
  deps: BotFallbackDeps = {},
): Promise<BotFallbackOutcome> {
  const requested = String(input.title ?? '').trim();
  const normalized = normalizeBotTitle(requested);
  if (normalized === '') return { kind: 'no_result' };

  const now = (deps.now ?? Date.now)();
  const key = cooldownKey(input.groupOpenId, normalized);
  if (coolingDown(key, now)) {
    recordFallbackEvent('info', `机器人兜底冷却中：「${requested}」`, {
      groupOpenId: input.groupOpenId ?? null,
      title: requested,
      reason: 'cooldown',
    });
    return { kind: 'cooldown' };
  }
  // 先记冷却再查询：失败/超时同样算「刚问过」，避免连续打字把 bot 打爆。
  startCooldown(key, now);

  const search = deps.search ?? ((title: string) => searchBot(title));
  const importResource =
    deps.importResource ?? ((args: { token: string; episode: number }) => importBotResource(args));
  const findSubscription = deps.findSubscription ?? botSubscriptionForDrama;
  const findDramaRow = deps.findDrama ?? findDrama;
  const queue = deps.queue ?? queueUnit;

  try {
    // design §1.2：只用第 1 页（翻页在机器人里是原地编辑，成本高、收益低）。
    const page = await search(requested);
    const match = pickBotFallbackMatch(requested, page.results);
    if (match.kind === 'none') {
      recordFallbackEvent('info', `机器人里没有确定性命中：「${requested}」`, {
        groupOpenId: input.groupOpenId ?? null,
        query: requested,
        results: page.results.length,
        reason: 'no_result',
      });
      return { kind: 'no_result' };
    }
    if (match.kind === 'ambiguous') {
      recordFallbackEvent('warning', `机器人里有多个相近结果：「${requested}」`, {
        groupOpenId: input.groupOpenId ?? null,
        query: requested,
        titles: match.titles,
        reason: 'ambiguous',
      });
      return { kind: 'ambiguous', titles: match.titles };
    }

    const entry = match.entry;
    const episode = entry.episode !== null && entry.episode >= 1 ? entry.episode : 1;
    // design §1.4：导入建剧/集/机器人订阅/候选。重复导入返回同一组 id。
    const imported = await importResource({ token: entry.token, episode });
    const drama = findDramaRow(imported.dramaId);
    if (drama === null) {
      return { kind: 'failed', message: 'drama missing after bot import' };
    }
    const subscription = findSubscription(imported.dramaId);
    if (subscription === null) {
      return { kind: 'failed', message: 'bot subscription missing after bot import' };
    }

    // design §1.5：任务闸门只有 `queueUnit`，本模块不重复实现幂等/体积/存活判断。
    const unit = queue(
      subscription,
      drama,
      { season: 1, episode, segment: 1, candidateId: imported.candidateId },
      { mode: 'manual', candidateId: imported.candidateId },
    );
    if ((unit.status === 'created' || unit.status === 'duplicate') && unit.taskId !== null) {
      recordFallbackEvent('info', `机器人兜底已建任务：《${drama.title}》第 ${episode} 集`, {
        groupOpenId: input.groupOpenId ?? null,
        query: requested,
        dramaId: imported.dramaId,
        subscriptionId: subscription.id,
        candidateId: imported.candidateId,
        taskId: unit.taskId,
        duplicate: unit.status === 'duplicate',
        importedDuplicate: imported.duplicate,
      });
      return {
        kind: 'started',
        title: drama.title,
        episode,
        dramaId: imported.dramaId,
        subscriptionId: subscription.id,
        taskId: unit.taskId,
        duplicate: unit.status === 'duplicate',
      };
    }
    // 已入库 / 体积下限 / 竞态：闸门说不能建任务。剧与候选已经存在（导入的
    // 结构性副作用），但任务不建，群里只看到「查询失败，稍后再试」。
    recordFallbackEvent('warning', `机器人兜底未建任务：《${drama.title}》第 ${episode} 集被闸门拒绝`, {
      groupOpenId: input.groupOpenId ?? null,
      query: requested,
      dramaId: imported.dramaId,
      candidateId: imported.candidateId,
      status: unit.status,
      reason: unit.reason ?? null,
    });
    return {
      kind: 'failed',
      message: `queue ${unit.status}${unit.reason ? `:${unit.reason}` : ''}`,
    };
  } catch (error) {
    const outcome = mapBotFallbackError(error);
    recordFallbackEvent('warning', `机器人兜底失败：「${requested}」`, {
      groupOpenId: input.groupOpenId ?? null,
      query: requested,
      reason: outcome.kind,
      error: outcome.kind === 'failed' ? outcome.message : errorCodeOf(error),
    });
    // busy 且允许排队：请求落库，群里回「已排队」；否则保持原来的 busy 语义。
    return enqueueBusyOutcome(requested, input, outcome) ?? outcome;
  }
}
