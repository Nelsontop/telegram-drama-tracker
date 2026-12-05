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
 *  2. 确定性匹配：只读第 1 页（不翻页，控制延迟），标题归一化（含剥掉「蓝光/1080p/
 *     国语」这类尾部格式后缀）后满足三条判据之一才算命中——归一化后完全相等且 ≥ 2 字；
 *     或者一方包含另一方、长度比 ≥ 0.5 且较短一方 ≥ 4 字。命中多组不同标题 ⇒
 *     `ambiguous`（不猜）；一条确定性判据都没过、但存在「包含且短边 ≥ 3 字」的近失配
 *     ⇒ 也回 `ambiguous`（用户看到「有相近结果」，而不是「没找到」）；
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
 * **包含关系**判据的最短边长（≥4 字）。只靠比值挡不住「白色」「复仇」这类两字短词：
 * 3 字查询在 5 字标题里比值已达 0.6，仍然不是同一部剧。
 *
 * 只约束「包含」，不约束「相等」：相等没有歧义，见 `BOT_FALLBACK_MIN_EQUAL_LENGTH`。
 */
export const BOT_FALLBACK_MIN_MATCH_LENGTH = 4;
/**
 * **完全相等**判据的最短边长（≥2 字）。真实故障 `不汗党`(3) 对 `不汗党 蓝光`：
 * 剥掉后缀后两串相等，只是短边 3 < 4 被包含判据挡住。相等本身没有歧义（同一串
 * 字符），所以下限降到 2；1 字仍拒绝（`片` 对 `片` 命中任何东西都没有意义）。
 */
export const BOT_FALLBACK_MIN_EQUAL_LENGTH = 2;
/**
 * **近失配**（`ambiguous` 而非 `none`）的最短边长（≥3 字）：包含关系成立但没过
 * 确定性命据（短边 3，或比值 < 0.5）时，把候选标题交给用户判断，而不是静默说
 * 「没找到」。2 字短词不算近失配（`白色` 几乎能被任何同题材标题包含）。
 */
export const BOT_FALLBACK_MIN_NEAR_MISS_LENGTH = 3;
/** 歧义回复最多列出的标题数（design §1.3「带前 3 个标题」）。 */
const MAX_AMBIGUOUS_TITLES = 3;
/** 冷却表的上限：超过时顺手清理过期项，避免进程内无限增长。 */
const COOLDOWN_PRUNE_THRESHOLD = 256;

/* --------------------------------------------------------------- 标题归一化 */

/** 空白/标点/符号（NFKC 之后全角已折半角；CJK 是字母，不会被吞）。 */
const TITLE_NOISE = /[\s\p{P}\p{S}]+/gu;
/** 同一字符类的「切分」形态：阶段 1 按它把标题切成 token。 */
const TOKEN_SEPARATOR = new RegExp(TITLE_NOISE.source, 'u');
/**
 * 字母/数字之间的点属于编码名的一部分（`h.264` / `x.265`），不是 token 分隔符。
 * 阶段 1 切 token 之前先把它合上，否则 `H.264` 会被切成 `h` + `264` 两个 token，
 * `264` 被弹掉、`h` 留下，反而比不处理更脏。
 */
const INNER_DOT = /(?<=[a-z0-9])\.(?=[a-z0-9])/gu;
/**
 * 拉丁词/数字之间的连字符同理（`web-dl`→`webdl`、`bd-rip`→`bdrip`）：不合并的话
 * `WEB-DL`/`BD-Rip` 会被切成 `web`+`dl` 这类残片，阶段 1 认不出词表词（阶段 2 已
 * 不再剥拉丁容器词，见 `LATIN_TOKEN_WORDS`）。跨 CJK 的连字符仍是分隔符。
 */
const INNER_HYPHEN = /(?<=[a-z0-9])-(?=[a-z0-9])/gu;
/** 尾部「第N集 / 第N期 / 第N季 / EPn / En / 19xx / 20xx」（design §1.3）。 */
const TRAILING_UNIT = /(?:第\s*\d{1,4}\s*[集话話期季]|ep\s*\d{1,4}|e\d{1,4}|(?:19|20)\d{2})$/u;

/**
 * 尾部「格式/语言/完结状态」噪声词表（feat-12-06）。**两个来源、两种生效范围**：
 *
 *  - `TEXT_SUFFIX_WORDS`（中文词 + 数字结尾的格式词）：**阶段 1 与阶段 2 都生效**，
 *    所以连写的 `不汗党1080P`、`不汗党蓝光` 也能剥。这些词不会误削拉丁片名：中文词
 *    不可能出现在拉丁名尾部；`1080p` / `10bit` 这类数字结尾词，只有当标题真的以它们
 *    结尾时才算格式后缀。
 *  - `LATIN_TOKEN_WORDS`（纯拉丁容器/编码词）：**只在阶段 1 按整 token 生效**，
 *    不进阶段 2 的连写正则。理由：真实片名 `Ravi` 的尾部恰好是 `avi`，连写正则会把
 *    它削成 `r`。代价：`不汗党avi` 这种连写不再剥，落近失配/歧义（安全失败）。
 *
 * 顺序约束：**只对有后缀包含关系的词有意义**——`简繁中字` 必须排在 `中字` 前、
 * `中英双字` 必须排在 `双字` 前，否则 `$` 锚定会命中短词、把长词削成残渣
 * （`…中英双字` → `…中英`）。`LATIN` 组是整 token 匹配，顺序自由。
 *
 * 写法：切 token 前已把「字母/数字之间的 `.`/`-`」合上（`h.264`→`h264`、
 * `web-dl`→`webdl`、`bd-rip`→`bdrip`），归一化也已 `toLowerCase()`。
 *
 * 未收录且**有意**不收录：`ts`/`tc`/`cam`/`bd`/`web`/`v2`/`v3`/`双语`/`三语`
 * （会削 `Cats`→`ca`、`Robots`→`robo` 这类真实片名）。`韩国` 这类地区词同样不收录。
 */
const TEXT_SUFFIX_WORDS = [
  // 画质/来源（长词在前；数字结尾的词两个阶段都生效）
  '蓝光原盘', '蓝光', '2160p', '1080p', '720p', '480p', '4k', '高清', '超清',
  'hdr10', '10bit', '8bit', '60fps', 'mp4', 'mkv', 'rmvb',
  // 语言（简繁都收：机器人条目混排版）
  '国语', '粤语', '英语', '日语', '韩语', '法语', '德语', '泰语', '國語', '粵語', '英語', '韓語',
  '国英双语',
  // 字幕（组合词必须在 `中字`/`双字` 之前）
  '简繁中字', '中英双字', '中字', '双字', '简中', '繁中', '内嵌', '外挂',
  '中字版', '国语版', '粤语版', '英语版',
  // 版本/剪辑
  '导演剪辑版', '未删减', '无删减', '加长版', '修复版', '完整版',
  // 完结状态
  '完结', '全集', '连载中', '全\\d{1,4}集', '更新?至\\d{1,4}集',
] as const;

/**
 * 纯拉丁容器/编码词：只进阶段 1（整 token），**不进**阶段 2 连写正则。
 * 典型误伤：`Ravi` 末尾是 `avi`（连写正则会把它削成 `r`）。
 */
const LATIN_TOKEN_WORDS = [
  'bluray', 'bdrip', 'brrip', 'webdl', 'webrip', 'remux', 'dvdrip', 'avi',
  'x264', 'x265', 'h\\.?264', 'h\\.?265', 'hevc', 'avc', 'aac', 'dts',
  'hd', 'hdtv', 'hdtc', 'hdrip', 'uhd', 'sdr', 'hdr',
] as const;

/** 阶段 2：连写尾部后缀（只含中文词与数字结尾格式词；拉丁容器词故意排除）。 */
const TITLE_SUFFIX_NOISE = new RegExp(`(?:${TEXT_SUFFIX_WORDS.join('|')})$`, 'u');
/** 阶段 1：单个完整 token 是否就是噪声词（两组都算：`BLURAY` 与 `中字版`）。 */
const TITLE_NOISE_TOKEN = new RegExp(
  `^(?:${[...TEXT_SUFFIX_WORDS, ...LATIN_TOKEN_WORDS].join('|')})$`,
  'u',
);

/** token 级：数字 + 单位（`10bit` / `60fps` / `1080p` / `4k` / `2h`）。 */
const NOISE_NUMBER_UNIT = /^\d{1,4}(?:bit|fps|mb|gb|min|p|k|h|s|f|m)$/u;
/** token 级：集数 / 期数 / 季 / EPn / En（`第12集`、`ep3`、`e01`）。 */
const NOISE_UNIT_TOKEN = /^(?:第\d{1,4}[集话話期季]|ep\d{1,4}|e\d{1,4})$/u;
/**
 * token 级：年份，口径与阶段 2 的 `TRAILING_UNIT` 完全一致（只认 19xx / 20xx）。
 * 放行它的意义：`不汗党 BluRay 2026` 里的 `2026` 若不弹，会把 token 阶段卡住，
 * `bluray` 就再也剥不掉（阶段 2 不剥拉丁容器词）；放行后链条能走到底。
 * 注意只放行年份——`0080` / `731` / `13` / `2160` 仍不是噪声。
 */
const NOISE_YEAR = /^(?:19|20)\d{2}$/u;

/**
 * 这个 token 是不是「纯噪声」：词表词 / 数字+单位 / 集数标记 / 年份。
 *
 * **除年份外，裸数字一律不算噪声**：`机动战士高达 0080`、`战机 0080`、`731`、
 * `2160` 里的数字是片名/画质的一部分，剥掉会并到正片（错误并榜、可能下错片）。
 * 宁可留着落近失配/歧义（安全失败）。
 */
function isNoiseToken(token: string): boolean {
  if (token === '') return true;
  if (NOISE_YEAR.test(token)) return true;
  if (NOISE_NUMBER_UNIT.test(token)) return true;
  if (NOISE_UNIT_TOKEN.test(token)) return true;
  return TITLE_NOISE_TOKEN.test(token);
}

/**
 * 阶段 1：按 token 从尾部逐个弹出纯噪声 token，遇到第一个非噪声 token 就停。
 *
 * 为什么不加词表也能救：后缀剥离是「从尾部一次只吃一个」，只要最末那个 token 不在
 * 词表里，它前面的已知后缀一个都剥不掉（`不汗党 4K HDR 22bit` 卡在 `22bit`）。
 * 按 token 弹就不会被未知 token 阻塞：`22bit` 命中「数字+单位」规则即弹掉。
 *
 * 全被弹光 ⇒ 返回空串（调用方按 `no_result` 处理）；否则至少保留 1 个非噪声 token。
 */
function stripTrailingNoiseTokens(base: string): string {
  const tokens = base
    .replace(INNER_DOT, '')
    .replace(INNER_HYPHEN, '')
    .split(TOKEN_SEPARATOR)
    .filter((token) => token !== '');
  while (tokens.length > 0 && isNoiseToken(tokens.at(-1) ?? '')) tokens.pop();
  return tokens.join('');
}

/**
 * 匹配用的规范标题，两阶段串联：
 *  0. NFKC → 小写 → 去 `#`（保留空白/标点，阶段 1 要靠它们切 token）；
 *  1. **按 token 从尾部剥**纯噪声（`不汗党 BLURAY`、`不汗党 4K HDR 10bit`）——
 *     不被未知尾部 token 阻塞；
 *  2. **连写后缀正则剥到稳定**（`不汗党蓝光`、`不汗党2026`、`不汗党国语中字`）——
 *     处理没有分隔符、后缀直接粘在名字上的情况。
 *
 * 阶段 1 已经把 token 拼回一串（无分隔符），所以不需要再做一轮 token 剥离。
 * 只用于比较，绝不写回 `dramas.title`。
 */
export function normalizeBotTitle(raw: string): string {
  const base = String(raw ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/#/gu, '');
  // 阶段 1：token 级剥尾（未知 token 不会阻塞前面的已知后缀）。
  let value = stripTrailingNoiseTokens(base);
  // 阶段 2：连写后缀，剥到稳定为止（`第1集 2024`「蓝光 1080P 国语」都要多轮）。
  value = value.replace(TITLE_NOISE, '');
  for (;;) {
    const stripped = value.replace(TRAILING_UNIT, '').replace(TITLE_SUFFIX_NOISE, '');
    if (stripped === value) break;
    value = stripped;
  }
  return value;
}

/**
 * 确定性命中判据（design §1.3 + Lead 决策 + feat-12-06 修补）。三条判据，
 * 命中任意一条即算同一部剧：
 *  1. **完全相等且 ≥2 字**：相等没有歧义，不受 4 字下限约束（1 字仍拒绝）；
 *  2. **包含**且长度比 `min/max ≥ 0.5` 且较短一方 `≥4` 字；
 *  3. 都不满足的「近失配」不算命中，交给 `isNearMiss` 判成 `ambiguous`。
 */
function isDeterministicMatch(left: string, right: string): boolean {
  if (left === '' || right === '') return false;
  // 判据 1：相等即同一部剧（`不汗党` 对 `不汗党 蓝光` 剥后缀后相等，3 字也必须过）。
  if (left === right) return left.length >= BOT_FALLBACK_MIN_EQUAL_LENGTH;
  // 判据 2：包含 —— 短边 ≥4 + 比值 ≥0.5，与修补前逐字一致。
  if (!left.includes(right) && !right.includes(left)) return false;
  const shorter = Math.min(left.length, right.length);
  const longer = Math.max(left.length, right.length);
  if (shorter < BOT_FALLBACK_MIN_MATCH_LENGTH) return false;
  return longer > 0 && shorter / longer >= BOT_FALLBACK_LENGTH_RATIO;
}

/**
 * 近失配：有包含关系、但没过 `isDeterministicMatch` 的判据 2，且短边 ≥3 字。
 *
 * 这类结果以前被当成 `none`（群里回「机器人里也没找到」），用户不知道其实搜到了
 * 相近的东西。现在归 `ambiguous`：列出原始标题让用户回更完整的片名，仍然不猜。
 * 相等/包含已由 `isDeterministicMatch` 处理，这里只看剩下的。
 */
function isNearMiss(left: string, right: string): boolean {
  if (left === '' || right === '') return false;
  if (left === right) return false;
  if (!left.includes(right) && !right.includes(left)) return false;
  return Math.min(left.length, right.length) >= BOT_FALLBACK_MIN_NEAR_MISS_LENGTH;
}

/**
 * The ambiguity sentence both bot-fallback surfaces print — the one owner of the
 * rule ADR-0008 calls "同一条规则":
 *
 *  - the channel ladder appends it to its zero-hit reply
 *    (`watch-plan.buildBotFallbackNote`: `机器人里${ambiguousHint(titles)}`);
 *  - the queued re-check re-uses it behind its own prefix
 *    (`bot-fallback-queue.ambiguousText`: `排队任务完成：《title》机器人里…`).
 *
 * After R3 an `ambiguous` outcome may carry exactly one title (a near miss), so
 * "多个" is said only when there really are several. Callers own their prefix;
 * the clause and the closing request exist once.
 */
export function ambiguousHint(titles: readonly string[]): string {
  const head = titles.length > 1 ? '有多个相近结果' : '有相近结果';
  if (titles.length === 0) return `${head}，请回复更完整的片名。`;
  return `${head}（${titles.join(' / ')}），请回复更完整的片名。`;
}

export type BotFallbackMatch =
  | { kind: 'matched'; entry: BotResultEntry; normalizedTitle: string }
  | { kind: 'ambiguous'; titles: string[] }
  | { kind: 'none' };

/**
 * 第 1 页结果 → 确定性匹配（design §1.3）。
 *
 * - 判据见 `isDeterministicMatch`（相等 ≥2 字 / 包含且短边 ≥4 字且比值 ≥0.5）；
 * - 按归一化标题分组：>1 组 ⇒ `ambiguous`（带前 3 个原始标题，绝不自动挑）；
 * - 0 组且存在近失配（包含 + 短边 ≥3 字）⇒ `ambiguous`（同样是前 3 个原始标题）；
 * - 0 组且连包含关系都没有 ⇒ `none`；
 * - 唯一一组 ⇒ 取 `episode` 最小且 ≥1 的条目；整组没有集数时取第一条。
 */
export function pickBotFallbackMatch(
  requestTitle: string,
  results: readonly BotResultEntry[],
): BotFallbackMatch {
  const requested = normalizeBotTitle(requestTitle);
  if (requested === '') return { kind: 'none' };

  const groups = new Map<string, BotResultEntry[]>();
  // 近失配候选：归一化标题 → 原始标题（按结果顺序，同标题只记第一条）。
  const nearMisses = new Map<string, string>();
  for (const entry of results) {
    const key = normalizeBotTitle(entry.title);
    if (key === '') continue;
    if (!isDeterministicMatch(requested, key)) {
      if (isNearMiss(requested, key) && !nearMisses.has(key)) {
        nearMisses.set(key, entry.title);
      }
      continue;
    }
    const bucket = groups.get(key);
    if (bucket === undefined) groups.set(key, [entry]);
    else bucket.push(entry);
  }

  if (groups.size === 0) {
    if (nearMisses.size === 0) return { kind: 'none' };
    return { kind: 'ambiguous', titles: [...nearMisses.values()].slice(0, MAX_AMBIGUOUS_TITLES) };
  }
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
  // 适配器原始错误（跳过 bot-query 包装时才会见到）：只有 `bot_chat_busy` 是
  // 「暂时不行」。以前这里把**整个** `unsupported` 当 busy——发送内容为空、
  // token 格式非法都被误报成「当前有下载/扫描在跑，稍后再试」（S5/E3）。
  if (isAdapterError(error)) {
    if (error.code === 'not_connected') return { kind: 'not_connected' };
    if (error.code === 'bot_chat_busy') return { kind: 'busy' };
    return { kind: 'failed', message: sanitizeErrorMessage(error) };
  }
  const code = errorCodeOf(error);
  switch (code) {
    case 'not_connected':
      return { kind: 'not_connected' };
    // 页面被扫描/下载占用（`toBotQueryError` 的 503 adapter_busy；原始码是
    // 适配器的 `bot_chat_busy`）。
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
      recordFallbackEvent('warning', `机器人里有相近结果：「${requested}」`, {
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
