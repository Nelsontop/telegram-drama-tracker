/**
 * feat-12-05-qq-bot-fallback — 频道 0 命中后的机器人兜底（design §1/§2 + ADR-0008）。
 *
 * 三层断言，越往下越接近真实：
 *  1. 纯函数：`normalizeBotTitle` / `pickBotFallbackMatch` 的归一化与阈值
 *     （NFKC、去标点、尾部集数年份、尾部格式后缀「蓝光/1080P/国语中字」、
 *     相等 ≥2 字 / 包含且短边 ≥4 字且比值 ≥0.5、近失配 ⇒ ambiguous、
 *     多组 ⇒ ambiguous）；
 *  2. plan 层：`executeWatchPlan` 注入假 `botFallback`，六种结论的 outcome、
 *     群可见文案与 `answer`（terminal reason / dramaId / subscriptionId / taskIds）
 *     全量断言；关闭开关时原回复逐字不变；假实现抛错也只降级成 failed；
 *  3. 服务层：mock 适配器（`<dataDir>/mock/telegram/bot.json`）+ 真 `queueUnit`，
 *     跑通建剧/候选/任务、重复触发不重复建任务、标题不匹配不落库、
 *     适配器忙 / 会话未就绪 / 机器人要求订阅三种失败零写入、60s 冷却不重复问 bot。
 *
 * 不访问真实 Telegram / 真实机器人：所有 bot 交互都由 mock 适配器的脚本化
 * fixture 提供。
 *
 * Run: node --test --test-concurrency=1 server/test/112-qq-bot-fallback.test.ts
 */

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { AdapterError } from '../src/adapters/types.ts';
import { getDb } from '../src/db/index.ts';
import { AppError } from '../src/lib/errors.ts';
import { nowIso } from '../src/lib/util.ts';
import {
  resetBotQueryStateForTests,
  searchBot,
  type BotResultEntry,
  type BotSearchPage,
} from '../src/services/bot-query.ts';
import {
  BOT_FALLBACK_COOLDOWN_MS,
  BOT_FALLBACK_LENGTH_RATIO,
  BOT_FALLBACK_MIN_EQUAL_LENGTH,
  BOT_FALLBACK_MIN_MATCH_LENGTH,
  BOT_FALLBACK_MIN_NEAR_MISS_LENGTH,
  botFallbackDownload,
  normalizeBotTitle,
  pickBotFallbackMatch,
  resetBotFallbackCooldownForTests,
  type BotFallbackOutcome,
} from '../src/services/qq/bot-fallback.ts';
import type { BindResult } from '../src/services/qq/bind.ts';
import type { CommandOutcome } from '../src/services/qq/command-lifecycle.ts';
import {
  executeWatchPlan,
  planWatch,
  type WatchExecutionContext,
  type WatchSettings,
} from '../src/services/qq/watch-plan.ts';
import {
  drainQqQueueForTests,
  enqueueIncomingMessage,
  resetQqWorkflowStateForTests,
} from '../src/services/qq/workflow.ts';
import {
  resetQqTransportForTests,
  setQqTransportForTests,
  type QqIncomingMessage,
  type QqMessageHandler,
  type QqSendResult,
  type QqTransport,
  type QqTransportStatus,
} from '../src/services/qq/transport.ts';
import { getSettings, updateSettings } from '../src/services/settings.ts';
import { createTestApp, makeMp4, type TestApp } from '../src/testing/harness.ts';

/* ------------------------------------------------------------------ */
/* fixtures: titles / matching                                        */
/* ------------------------------------------------------------------ */

const SETTINGS: WatchSettings = {
  qqDefaultSourceId: null,
  qqDefaultQuality: '2160p',
  schedulerIntervalSeconds: 3600,
  timezone: 'Asia/Shanghai',
};

function botEntry(overrides: Partial<BotResultEntry> = {}): BotResultEntry {
  return {
    index: 1,
    title: '白色黑手党时代',
    episode: 1,
    year: 2026,
    region: '韩国',
    token: 'entrytoken0001',
    ...overrides,
  };
}

function bindResult(overrides: Partial<BindResult> = {}): BindResult {
  return {
    status: 'no_match',
    sourceId: null,
    sourceTitle: null,
    matchedEpisodes: 0,
    matched: [],
    sizeBlocked: [],
    sizeBlockedMessages: [],
    bestQuality: null,
    qualityFallback: false,
    usedDefaultSource: false,
    candidates: [],
    inferredMediaType: null,
    movieHints: [],
    matchedMessages: [],
    matchedKeywords: [],
    search: [],
    usedFallbackScan: false,
    translation: { keywords: [], source: 'none', error: null },
    ...overrides,
  };
}

/* ------------------------------------------------------------------ */
/* 1) 纯函数：归一化 + 确定性匹配                                      */
/* ------------------------------------------------------------------ */

test('normalizeBotTitle: NFKC / 小写 / 去标点空白 / 剥掉尾部集数与年份', () => {
  assert.equal(normalizeBotTitle('白色黑手党时代'), '白色黑手党时代');
  // 全角冒号、空白、大小写、`#` 都不影响比较
  assert.equal(normalizeBotTitle('  Doctor X：白色黑手党时代 '), 'doctorx白色黑手党时代');
  assert.equal(normalizeBotTitle('＃白色黑手党时代'), '白色黑手党时代');
  // 尾部集数/年份（可连续出现）
  assert.equal(normalizeBotTitle('白色黑手党时代 第01集'), '白色黑手党时代');
  assert.equal(normalizeBotTitle('白色黑手党时代 EP12'), '白色黑手党时代');
  assert.equal(normalizeBotTitle('白色黑手党时代 第2期 2026'), '白色黑手党时代');
  // 只有噪音 ⇒ 空串（调用方按 no_result 处理，不会拿空串去匹配）
  assert.equal(normalizeBotTitle(' 《》 '), '');
});

test('normalizeBotTitle: 反复剥尾部格式后缀（蓝光 / 1080P / 国语中字 / 完结）', () => {
  // 真实故障条目：page1 第 1 条就是 `不汗党 蓝光`。
  assert.equal(normalizeBotTitle('不汗党 蓝光'), '不汗党');
  assert.equal(normalizeBotTitle('不汗党 蓝光 1080P'), '不汗党');
  assert.equal(normalizeBotTitle('不汗党（国语中字）'), '不汗党');
  assert.equal(normalizeBotTitle('不汗党 2160P 简中 内嵌 完结'), '不汗党');
  // 与「尾部集数/年份」交替剥到稳定为止
  assert.equal(normalizeBotTitle('不汗党 蓝光 1080P 第03集 2017'), '不汗党');
  assert.equal(normalizeBotTitle('不汗党 全12集'), '不汗党');
  // 只剩噪声 ⇒ 空串（调用方按 no_result 处理）
  assert.equal(normalizeBotTitle('全12集'), '');
  assert.equal(normalizeBotTitle('更新至12集 / 连载中'), '');
});

test('normalizeBotTitle: 英文容器/画质与多语言字幕后缀也剥（尾部锚定 + 交替剥）', () => {
  // 真实 bot_queries#1：同片条目带英文容器后缀（`不汗党 BLURAY`）
  assert.equal(normalizeBotTitle('不汗党 BLURAY'), '不汗党');
  assert.equal(normalizeBotTitle('不汗党 WEB-DL 1080P'), '不汗党');
  // 大小写不敏感（归一化已 lowercase）；年份 token 放行后 token 阶段能一路剥到底
  assert.equal(normalizeBotTitle('不汗党 BluRay 2026'), '不汗党');
  assert.equal(normalizeBotTitle('不汗党 BluRay'), '不汗党');
  assert.equal(normalizeBotTitle('不汗党 H.264'), '不汗党');
  assert.equal(normalizeBotTitle('不汗党 x265 HEVC'), '不汗党');
  assert.equal(normalizeBotTitle('不汗党 BD-Rip'), '不汗党');

  // 多语言后缀：同一部片的不同语种条目必须归到同一个键
  assert.equal(normalizeBotTitle('僵尸新娘 英语'), '僵尸新娘');
  assert.equal(normalizeBotTitle('僵尸新娘 英语'), normalizeBotTitle('僵尸新娘 国语'));
  assert.equal(normalizeBotTitle('僵尸新娘 韩语'), '僵尸新娘');

  // 长词在前：`简繁中字` / `中英双字` 不能被 `中字` / `双字` 先削成残渣
  assert.equal(normalizeBotTitle('不汗党 简繁中字'), '不汗党');
  assert.equal(normalizeBotTitle('不汗党 中英双字'), '不汗党');
  assert.equal(normalizeBotTitle('不汗党 国英双语'), '不汗党');
  // 多轮交替：语言词 + 字幕词
  assert.equal(normalizeBotTitle('不汗党 英语 中字'), '不汗党');

  // 整名只有噪声 ⇒ 空串（与 `完结` 行为一致）
  assert.equal(normalizeBotTitle('BLURAY'), '');
  assert.equal(normalizeBotTitle('英语'), '');
});

test('normalizeBotTitle: 阶段 1 按 token 剥尾 —— 未知尾部 token 不再阻塞已知后缀', () => {
  // 阻塞链：最末 token 不在词表时，它前面的 4k / 1080p / 蓝光 以前一个都剥不掉
  // （后缀剥离一次只吃尾部一个 token）。token 阶段按「词表词 / 纯数字 / 数字+单位 /
  // 集数标记」判定噪声，所以未知的 `10bit` 也不会挡住前面的链路。
  assert.equal(normalizeBotTitle('不汗党 4K HDR 10bit'), '不汗党');
  assert.equal(normalizeBotTitle('不汗党 蓝光 1080P 10bit 60fps'), '不汗党');
  // 词表里根本没有的「数字+单位」（22bit）同样不阻塞
  assert.equal(normalizeBotTitle('不汗党 4K HDR 22bit'), '不汗党');
  // 这轮补的堵点词
  assert.equal(normalizeBotTitle('不汗党 中字版'), '不汗党');
  assert.equal(normalizeBotTitle('不汗党 MP4'), '不汗党');
  assert.equal(normalizeBotTitle('不汗党 中字版 1080p'), '不汗党');
  assert.equal(normalizeBotTitle('不汗党 未删减 1080p'), '不汗党');
  assert.equal(normalizeBotTitle('不汗党 导演剪辑版'), '不汗党');
  assert.equal(normalizeBotTitle('不汗党 國語'), '不汗党');
  // 混排：括号/方括号都是 token 分隔符
  assert.equal(normalizeBotTitle('不汗党【蓝光】1080P'), '不汗党');
  assert.equal(normalizeBotTitle('不汗党(国语版)'), '不汗党');
  // 整名只有噪声 ⇒ 空串（调用方按 no_result 处理）
  assert.equal(normalizeBotTitle('4K HDR 10bit'), '');
});

test('normalizeBotTitle: 地区词不在词表 ⇒ 会阻塞（如实断言，不为此加词）', () => {
  // `韩国` 不在噪声词表，token 阶段只从尾部逐个弹：它一挡，前面的 bluray/2026 全留着。
  assert.equal(normalizeBotTitle('不汗党 BluRay 2026 韩国'), '不汗党bluray2026韩国');
  // 去掉地区词后 `2026`/`bluray` 都能剥（年份 token 放行 → Latin token 阶段生效）
  assert.equal(normalizeBotTitle('不汗党 BluRay 2026'), '不汗党');
  assert.equal(normalizeBotTitle('不汗党 BluRay'), '不汗党');
});

test('normalizeBotTitle: token 阶段不误伤片名主体（Cats / Robots / 季号）', () => {
  assert.equal(normalizeBotTitle('Cats'), 'cats');
  assert.equal(normalizeBotTitle('Robots'), 'robots');
  assert.equal(normalizeBotTitle('英语老师'), '英语老师');
  assert.equal(normalizeBotTitle('韩语教室'), '韩语教室');
  assert.equal(normalizeBotTitle('H264 的秘密'), 'h264的秘密');
  // 数字**贴**在名字上仍是片名的一部分（`不汗党2` / `黑手党2` 是另一部/另一季）
  assert.equal(normalizeBotTitle('不汗党2'), '不汗党2');
  assert.equal(normalizeBotTitle('黑手党2'), '黑手党2');
  // 独立数字 token 只有 **19xx/20xx 年份**算噪声（`NOISE_YEAR`，与 TRAILING_UNIT
  // 同口径）；其余裸数字（`0080`/`731`/`2160`/`2`）都是片名的一部分，不许剥。
  assert.equal(normalizeBotTitle('白夜追凶 2'), '白夜追凶2');
  assert.equal(normalizeBotTitle('不汗党 2'), '不汗党2');
  assert.equal(normalizeBotTitle('隐秘的角落 2'), '隐秘的角落2');
  assert.equal(normalizeBotTitle('不汗党 3'), '不汗党3');
  assert.equal(normalizeBotTitle('不汗党 12'), '不汗党12');
  assert.equal(normalizeBotTitle('不汗党 2160'), '不汗党2160');
  assert.equal(normalizeBotTitle('不汗党 1080'), '不汗党1080');
  // 片名本身就是数字（`13` / `731`）不再被清空
  assert.equal(normalizeBotTitle('13'), '13');
  assert.equal(normalizeBotTitle('731'), '731');
  assert.equal(normalizeBotTitle('2'), '2');
});

test('normalizeBotTitle: `0080` 这类片名内数字不并入正片（错误并榜 → 安全失败）', () => {
  // 真实形态：`机动战士高达 0080` 只差一个数字，剥掉会并到正片、可能下错片。
  assert.equal(normalizeBotTitle('机动战士高达 0080'), '机动战士高达0080');
  assert.equal(normalizeBotTitle('机动战士高达0080'), '机动战士高达0080');
  // 年份例外：19xx/20xx 仍由 TRAILING_UNIT 当尾部集数/年份剥（`不汗党 2026`）
  assert.equal(normalizeBotTitle('不汗党 2026'), '不汗党');
  // 词表词 / 数字+单位仍然剥
  assert.equal(normalizeBotTitle('不汗党 1080p'), '不汗党');
  assert.equal(normalizeBotTitle('不汗党 10bit'), '不汗党');
});

test('normalizeBotTitle: 年份 token 放行（`NOISE_YEAR`）后拉丁后缀不再被年份挡住', () => {
  // 只放行 19xx/20xx：`2026` 被弹掉后，前面的 bluray / webdl / 4k / hdr / hd 能继续剥。
  assert.equal(normalizeBotTitle('不汗党 BluRay 2026'), '不汗党');
  assert.equal(normalizeBotTitle('不汗党 WEB-DL 2026'), '不汗党');
  assert.equal(normalizeBotTitle('不汗党 4K HDR 2026'), '不汗党');
  assert.equal(normalizeBotTitle('不汗党 hd 2026'), '不汗党');
  // 与集数标记串在一起同样走到底
  assert.equal(normalizeBotTitle('不汗党 蓝光 2026'), '不汗党');
  assert.equal(normalizeBotTitle('不汗党 BLURAY 第03集 2017'), '不汗党');

  // 不放宽到别的裸数字：`0080`/`731`/`2160`/`13` 仍不是噪声
  assert.equal(normalizeBotTitle('机动战士高达 0080'), '机动战士高达0080');
  assert.equal(normalizeBotTitle('731'), '731');
  assert.equal(normalizeBotTitle('不汗党 2160'), '不汗党2160');
  assert.equal(normalizeBotTitle('13'), '13');

  // 回归：年份本身、中文后缀、拉丁片名
  assert.equal(normalizeBotTitle('不汗党 2026'), '不汗党');
  assert.equal(normalizeBotTitle('不汗党 蓝光'), '不汗党');
  assert.equal(normalizeBotTitle('Ravi'), 'ravi');
});

test('normalizeBotTitle: 拉丁容器词只在整 token 阶段剥（`Ravi` 不被 `avi` 削掉）', () => {
  assert.equal(normalizeBotTitle('Ravi'), 'ravi');
  assert.equal(normalizeBotTitle('Ravi avi'), 'ravi');
  assert.equal(normalizeBotTitle('不汗党 AVI'), '不汗党');
  // 连写不再剥：安全失败（`不汗党avi` 落近失配/歧义，而不是被削成 `不汗党`）
  assert.equal(normalizeBotTitle('不汗党avi'), '不汗党avi');
});

test('normalizeBotTitle: 只剥尾部，中段出现格式词不得误伤', () => {
  // 反例：`国语` 在片名中间 ⇒ 一个字符都不许动
  assert.equal(normalizeBotTitle('国语版我爱你'), '国语版我爱你');
  assert.equal(normalizeBotTitle('高清时代'), '高清时代');
  assert.equal(normalizeBotTitle('完结篇不汗党'), '完结篇不汗党');
  // 中段噪声 + 尾部噪声：只有尾部被剥
  assert.equal(normalizeBotTitle('国语版我爱你 1080P'), '国语版我爱你');
  // 英文/语言词出现在片名主体里同样不许削（只做既有的小写与去空格）
  assert.equal(normalizeBotTitle('英语老师'), '英语老师');
  assert.equal(normalizeBotTitle('韩语教室'), '韩语教室');
  assert.equal(normalizeBotTitle('H264 的秘密'), 'h264的秘密');
  assert.equal(normalizeBotTitle('BLURAY 的秘密'), 'bluray的秘密');
});

test('pickBotFallbackMatch: `不汗党` 对 `不汗党 蓝光`（episode null）⇒ matched 且选中它', () => {
  // 真实事件 32671 的回归：3 字片名 + 后缀条目，以前因为「短边 ≥4」判成 none。
  const match = pickBotFallbackMatch('不汗党', [
    botEntry({ index: 1, title: '不汗党 蓝光', episode: null, token: 'buhanBD' }),
  ]);
  assert.equal(match.kind, 'matched', JSON.stringify(match));
  if (match.kind !== 'matched') return;
  assert.equal(match.entry.token, 'buhanBD');
  assert.equal(match.entry.title, '不汗党 蓝光');
  assert.equal(match.entry.episode, null, '电影条目没有集数，交给调用方按 S01E01 导入');
  assert.equal(match.normalizedTitle, '不汗党');

  // 同一条真实链路里的英文容器后缀也要归到同一个键（否则只能落 ambiguous）
  const bluray = pickBotFallbackMatch('不汗党', [
    botEntry({ index: 1, title: '不汗党 BLURAY', episode: null, token: 'buhanBR' }),
  ]);
  assert.equal(bluray.kind, 'matched', JSON.stringify(bluray));
  if (bluray.kind !== 'matched') return;
  assert.equal(bluray.normalizedTitle, '不汗党');

  // 同片名的不同版本条目归一组（后缀剥掉后相等），取最小集数
  const versions = pickBotFallbackMatch('不汗党', [
    botEntry({ index: 1, title: '不汗党 蓝光', episode: null, token: 'v1' }),
    botEntry({ index: 2, title: '不汗党 国语', episode: 2, token: 'v2' }),
    botEntry({ index: 3, title: '不汗党 1080P', episode: 1, token: 'v3' }),
  ]);
  assert.equal(versions.kind, 'matched', JSON.stringify(versions));
  if (versions.kind !== 'matched') return;
  assert.equal(versions.entry.token, 'v3');
});

test('pickBotFallbackMatch: 相等豁免字数下限（≥2 字），1 字仍拒绝（R2）', () => {
  assert.equal(BOT_FALLBACK_MIN_EQUAL_LENGTH, 2);
  assert.equal(BOT_FALLBACK_MIN_NEAR_MISS_LENGTH, 3);

  const twoChars = pickBotFallbackMatch('隐秘', [botEntry({ title: '隐秘', episode: 1 })]);
  assert.equal(twoChars.kind, 'matched', JSON.stringify(twoChars));
  if (twoChars.kind !== 'matched') return;
  assert.equal(twoChars.entry.title, '隐秘');

  // 1 字：相等也不认（`片` 对 `片` 没有任何辨识度），也不是近失配（短边 <3）
  assert.deepEqual(pickBotFallbackMatch('片', [botEntry({ title: '片' })]), { kind: 'none' });
  assert.deepEqual(pickBotFallbackMatch('片', [botEntry({ title: '片长两小时' })]), { kind: 'none' });
});

test('pickBotFallbackMatch: 近失配 ⇒ ambiguous 带原始标题（R3），不是 none', () => {
  // 3 字短词包含在 5 字标题里：比值 0.6 但短边 <4 ⇒ 不是 matched，但确实是「相近结果」
  assert.deepEqual(pickBotFallbackMatch('黑手党', [botEntry({ title: '黑手党时代' })]), {
    kind: 'ambiguous',
    titles: ['黑手党时代'],
  });

  // 短边够 3 但比值 < 0.5：同样算近失配（此例尾部不能是噪声词，否则会被阶段 1 剥掉）
  assert.deepEqual(
    pickBotFallbackMatch('测试片名', [botEntry({ title: '测试片名加长版本加长剧场' })]),
    { kind: 'ambiguous', titles: ['测试片名加长版本加长剧场'] },
  );

  // 最多 3 个、按结果顺序、返回**原始**标题（归一化后的串不出现）
  assert.deepEqual(
    pickBotFallbackMatch('黑手党', [
      botEntry({ index: 1, title: '黑手党时代' }),
      botEntry({ index: 2, title: '黑手党家族' }),
      botEntry({ index: 3, title: '黑手党2' }),
      botEntry({ index: 4, title: '黑手党前传' }),
    ]),
    { kind: 'ambiguous', titles: ['黑手党时代', '黑手党家族', '黑手党2'] },
  );

  // 2 字短词不算近失配（下界 3 字），也仍然不是 matched
  assert.deepEqual(pickBotFallbackMatch('白色', [botEntry({ title: '白色黑手党时代' })]), {
    kind: 'none',
  });

  // 完全没有包含关系 ⇒ 仍然是 none（不是「相近结果」）
  assert.deepEqual(pickBotFallbackMatch('不汗党', [botEntry({ title: '曼哈顿计划' })]), {
    kind: 'none',
  });
});

test('pickBotFallbackMatch: 唯一一组取最小集数；整组无集数取第一条', () => {
  const matched = pickBotFallbackMatch('白色黑手党时代', [
    botEntry({ index: 1, episode: 3, token: 't3' }),
    botEntry({ index: 2, episode: 1, token: 't1' }),
    botEntry({ index: 3, episode: 2, token: 't2' }),
  ]);
  assert.equal(matched.kind, 'matched');
  if (matched.kind !== 'matched') return;
  assert.equal(matched.entry.token, 't1');
  assert.equal(matched.entry.episode, 1);

  const noEpisode = pickBotFallbackMatch('白色黑手党时代', [
    botEntry({ index: 1, episode: null, token: 'first' }),
    botEntry({ index: 2, episode: null, token: 'second' }),
  ]);
  assert.equal(noEpisode.kind, 'matched');
  if (noEpisode.kind !== 'matched') return;
  assert.equal(noEpisode.entry.token, 'first');
});

test('pickBotFallbackMatch: 互不包含 / 长度比不足 0.5 ⇒ none（不猜）', () => {
  // 3/7 ≈ 0.43 < 0.5：短查询是长标题的子串，但差距太大
  assert.deepEqual(pickBotFallbackMatch('白手党', [botEntry({ title: '白色黑手党时代' })]), {
    kind: 'none',
  });
  // 完全不包含
  assert.deepEqual(pickBotFallbackMatch('繁花', [botEntry({ title: '白色黑手党时代' })]), {
    kind: 'none',
  });
  // 空归一化结果
  assert.deepEqual(pickBotFallbackMatch('《》', [botEntry()]), { kind: 'none' });
});

test('阈值边界：真实标题 7/14 = 0.5 ⇒ 命中（Lead 决策的旗舰场景）', () => {
  // 真实探针里查询「白色黑手党时代」返回的标题是「Doctor X：白色黑手党时代」：
  // 归一化后 7 字被 14 字包含，比值恰好 0.5。判据是「≥0.5 且短边 ≥4 字」，
  // 所以这条必须命中（否则 PRD 验收 #1 在真实数据上永远过不了）。
  assert.equal(BOT_FALLBACK_LENGTH_RATIO, 0.5);
  assert.equal(BOT_FALLBACK_MIN_MATCH_LENGTH, 4);
  const matched = pickBotFallbackMatch('白色黑手党时代', [
    botEntry({ title: 'Doctor X：白色黑手党时代', episode: 1 }),
  ]);
  assert.equal(matched.kind, 'matched', JSON.stringify(matched));
  if (matched.kind !== 'matched') return;
  assert.equal(matched.entry.title, 'Doctor X：白色黑手党时代');

  // 反过来（查询带拉丁前缀、标题更长）同样命中
  const reversed = pickBotFallbackMatch('Doctor X：白色黑手党时代', [
    botEntry({ title: '白色黑手党时代', episode: 1 }),
  ]);
  assert.equal(reversed.kind, 'matched');
});

test('阈值边界：恰好 0.5 且恰好 4 字 ⇒ 命中；两字短词 2/9 ⇒ 不命中', () => {
  // 4/8 = 0.5，短边 4：两条判据的下界同时满足
  const exact = pickBotFallbackMatch('测试片名', [botEntry({ title: '测试片名加长版本' })]);
  assert.equal(exact.kind, 'matched', JSON.stringify(exact));

  // 2/9 ≈ 0.22：两字短词连长度比都过不了
  assert.deepEqual(pickBotFallbackMatch('白色', [botEntry({ title: '白色黑手党时代加长' })]), {
    kind: 'none',
  });

  // 3/5 = 0.6（比值达标）但短边 3 < 4：不再命中，但也不再「静默没找到」——
  // R3 把它降级成「相近结果」（断言在近失配用例里）
  assert.deepEqual(pickBotFallbackMatch('黑手党', [botEntry({ title: '黑手党时代' })]), {
    kind: 'ambiguous',
    titles: ['黑手党时代'],
  });
});

test('pickBotFallbackMatch: 两个不同标题都过阈值 ⇒ ambiguous（带前 3 个）', () => {
  const match = pickBotFallbackMatch('白色黑手党时代', [
    botEntry({ index: 1, title: '白色黑手党时代', token: 'a' }),
    botEntry({ index: 2, title: '白色黑手党时代 特别篇', token: 'b' }),
    botEntry({ index: 3, title: '白色黑手党时代2', token: 'c' }),
  ]);
  assert.equal(match.kind, 'ambiguous');
  if (match.kind !== 'ambiguous') return;
  assert.deepEqual(match.titles, ['白色黑手党时代', '白色黑手党时代 特别篇', '白色黑手党时代2']);
});

/* ------------------------------------------------------------------ */
/* 2) plan 层：executeWatchPlan 注入假 botFallback                      */
/* ------------------------------------------------------------------ */

interface PlanScene {
  ctx: WatchExecutionContext;
  patches: CommandOutcome[];
  calls: Array<{ title: string; groupOpenId?: string }>;
}

function planScene(
  outcome: BotFallbackOutcome | (() => Promise<BotFallbackOutcome>),
  overrides: Partial<WatchSettings> = {},
): PlanScene {
  const patches: CommandOutcome[] = [];
  const calls: PlanScene['calls'] = [];
  return {
    patches,
    calls,
    ctx: {
      commandId: 501,
      settings: { ...SETTINGS, ...overrides },
      groupOpenId: 'group-fallback',
      answer: (outcome) => patches.push(outcome),
      deps: {
        botFallback: async (input) => {
          calls.push(input);
          return typeof outcome === 'function' ? outcome() : outcome;
        },
      },
    },
  };
}

/** A fresh `想看 X` plan: the ONLY shape allowed to ask the bot index (G1). */
async function noMatchPlan(title: string, allowBotFallback = true) {
  const plan = await planWatch({
    title,
    allowBotFallback,
    settings: SETTINGS,
    deps: { bind: async () => bindResult({ status: 'no_match' }) },
  });
  assert.equal(plan.kind, 'no_match');
  return plan;
}

async function noSourcesPlan(title: string, allowBotFallback = true) {
  const plan = await planWatch({
    title,
    allowBotFallback,
    settings: SETTINGS,
    deps: { bind: async () => bindResult({ status: 'no_sources' }) },
  });
  assert.equal(plan.kind, 'no_sources');
  return plan;
}

test('plan 层 started：命令改 done + drama/subscription/task，回复只一句', async () => {
  const plan = await noMatchPlan('白色黑手党时代');
  const scene = planScene({
    kind: 'started',
    title: '白色黑手党时代',
    episode: 1,
    dramaId: 71,
    subscriptionId: 12,
    taskId: 900,
    duplicate: false,
  });

  const outcome = await executeWatchPlan(scene.ctx, plan);
  assert.deepEqual(outcome, {
    kind: 'bot_started',
    dramaId: 71,
    episode: 1,
    taskId: 900,
    duplicate: false,
    reply: ['频道里没找到《白色黑手党时代》，机器人索引里有，已开始下载第 1 集。'],
  });
  assert.deepEqual(scene.patches, [
    {
      kind: 'terminal',
      reason: 'handled',
      error: null,
      dramaId: 71,
      subscriptionId: 12,
      taskIds: [900],
    },
  ]);
  // 兜底只跑一次，带上群的维度（冷却键）
  assert.deepEqual(scene.calls, [{ title: '白色黑手党时代', groupOpenId: 'group-fallback' }]);
});

test('plan 层 started + duplicate：回复说「已在下载队列里」，任务不重建', async () => {
  const plan = await noMatchPlan('白色黑手党时代');
  const scene = planScene({
    kind: 'started',
    title: '白色黑手党时代',
    episode: 2,
    dramaId: 71,
    subscriptionId: 12,
    taskId: 900,
    duplicate: true,
  });

  const outcome = await executeWatchPlan(scene.ctx, plan);
  assert.equal(outcome.kind, 'bot_started');
  if (outcome.kind !== 'bot_started') return;
  assert.equal(outcome.duplicate, true);
  assert.deepEqual(outcome.reply, [
    '频道里没找到《白色黑手党时代》，机器人索引里有，第 2 集已在下载队列里。',
  ]);
  assert.deepEqual(scene.patches.at(-1)?.taskIds, [900]);
});

test('plan 层 no_result：原 zero-hit 回复逐字保留，只追加一行，不写业务行', async () => {
  const plan = await noMatchPlan('不存在的片名');
  const scene = planScene({ kind: 'no_result' });

  const outcome = await executeWatchPlan(scene.ctx, plan);
  assert.equal(outcome.kind, 'no_match');
  if (outcome.kind !== 'no_match') return;
  assert.equal(outcome.reason, 'bind');
  assert.equal(outcome.dramaId, null);
  assert.deepEqual(outcome.reply, [
    ...plan.reply,
    '机器人里也没找到《不存在的片名》。',
  ]);
  assert.deepEqual(scene.patches, [{ kind: 'terminal', reason: 'no-match', error: 'no_match' }]);
  assert.equal(scene.calls.length, 1);
});

test('plan 层 ambiguous：列出前几个标题要求更精确片名，不落库', async () => {
  const plan = await noMatchPlan('白色黑手党时代');
  const scene = planScene({
    kind: 'ambiguous',
    titles: ['白色黑手党时代', '白色黑手党时代 特别篇', '白色黑手党时代2'],
  });

  const outcome = await executeWatchPlan(scene.ctx, plan);
  assert.equal(outcome.kind, 'no_match');
  if (outcome.kind !== 'no_match') return;
  assert.deepEqual(outcome.reply, [
    ...plan.reply,
    '机器人里有多个相近结果（白色黑手党时代 / 白色黑手党时代 特别篇 / 白色黑手党时代2），请回复更完整的片名。',
  ]);
  assert.deepEqual(scene.patches, [{ kind: 'terminal', reason: 'no-match', error: 'no_match' }]);
});

test('plan 层 ambiguous 单条近失配（真实链路）：回复用单数「有相近结果」', async () => {
  // R3 之后 `ambiguous` 可能只有一条候选。这里不注入 fake botFallback，走真实的
  // `botFallbackDownload` + mock 适配器，断言群里最终看到的整句。
  const scene = await createScene();
  try {
    const plan = await noMatchPlan(NEAR_QUERY);
    const patches: CommandOutcome[] = [];
    const ctx: WatchExecutionContext = {
      commandId: 601,
      settings: SETTINGS,
      groupOpenId: 'group-near',
      answer: (outcome) => patches.push(outcome),
      deps: {},
    };

    const outcome = await executeWatchPlan(ctx, plan);
    assert.equal(outcome.kind, 'no_match');
    if (outcome.kind !== 'no_match') return;
    assert.deepEqual(outcome.reply, [
      ...plan.reply,
      '机器人里有相近结果（黑手党时代），请回复更完整的片名。',
    ]);
    assert.deepEqual(patches, [{ kind: 'terminal', reason: 'no-match', error: 'no_match' }]);
    // 近失配仍然零业务写入（ADR-0008）
    assert.equal(count('SELECT COUNT(*) AS n FROM dramas'), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 0);

    // 边界：两条候选回到复数措辞
    const pluralScene = planScene({ kind: 'ambiguous', titles: ['黑手党时代', '黑手党家族'] });
    const pluralPlan = await noMatchPlan(NEAR_QUERY);
    const pluralOutcome = await executeWatchPlan(pluralScene.ctx, pluralPlan);
    assert.equal(pluralOutcome.kind, 'no_match');
    if (pluralOutcome.kind !== 'no_match') return;
    assert.equal(
      pluralOutcome.reply.at(-1),
      '机器人里有多个相近结果（黑手党时代 / 黑手党家族），请回复更完整的片名。',
    );
  } finally {
    await scene.close();
  }
});

test('plan 层 subscription_required / not_connected / busy / failed：各自一句，状态不变', async () => {
  const cases: Array<{ outcome: BotFallbackOutcome; line: string }> = [
    {
      outcome: { kind: 'subscription_required' },
      line: '机器人能搜到，但需要先在 Telegram 订阅它要求的两个频道。',
    },
    { outcome: { kind: 'not_connected' }, line: 'Telegram 未连接，暂时无法用机器人兜底。' },
    { outcome: { kind: 'busy' }, line: '当前有下载/扫描在跑，稍后再试。' },
    { outcome: { kind: 'failed', message: 'adapter exploded token=SECRET' }, line: '机器人查询失败，稍后再试。' },
  ];

  for (const item of cases) {
    const plan = await noMatchPlan('白色黑手党时代');
    const scene = planScene(item.outcome);
    const outcome = await executeWatchPlan(scene.ctx, plan);
    assert.equal(outcome.kind, 'no_match', item.line);
    if (outcome.kind !== 'no_match') return;
    assert.deepEqual(outcome.reply, [...plan.reply, item.line]);
    assert.deepEqual(scene.patches, [{ kind: 'terminal', reason: 'no-match', error: 'no_match' }]);
  }
});

test('plan 层 no_sources：同样只问一次；未命中保持 no_source，命中则 bot_started', async () => {
  const missPlan = await noSourcesPlan('白色黑手党时代');
  const missScene = planScene({ kind: 'no_result' });
  const missOutcome = await executeWatchPlan(missScene.ctx, missPlan);
  assert.equal(missOutcome.kind, 'no_source');
  if (missOutcome.kind !== 'no_source') return;
  assert.deepEqual(missOutcome.reply, [...missPlan.reply, '机器人里也没找到《白色黑手党时代》。']);
  assert.deepEqual(missScene.patches, [{ kind: 'terminal', reason: 'no-source', error: 'no_sources' }]);

  const hitPlan = await noSourcesPlan('白色黑手党时代');
  const hitScene = planScene({
    kind: 'started',
    title: '白色黑手党时代',
    episode: 1,
    dramaId: 72,
    subscriptionId: 13,
    taskId: 901,
    duplicate: false,
  });
  const hitOutcome = await executeWatchPlan(hitScene.ctx, hitPlan);
  assert.equal(hitOutcome.kind, 'bot_started');
  assert.deepEqual(hitScene.patches, [
    { kind: 'terminal', reason: 'handled', error: null, dramaId: 72, subscriptionId: 13, taskIds: [901] },
  ]);
});

test('plan 层 allowBotFallback=false（选 N / 继续追）：零调用、零写入、回复逐字不变', async () => {
  // 选 N / 已有剧 continue 走的是同一对零命中分支，但 ADR-0008 只允许
  // 用户原话「想看 X」的主计划问机器人；这里两个分支都要证明闸门生效。
  for (const plan of [
    await noMatchPlan('不存在的片名', false),
    await noSourcesPlan('不存在的片名', false),
  ]) {
    assert.equal(plan.allowBotFallback, false, '选 N / continue 计划不得允许兜底');
    const scene = planScene({ kind: 'started', title: '白色黑手党时代', episode: 1, dramaId: 1, subscriptionId: 2, taskId: 3, duplicate: false });
    const outcome = await executeWatchPlan(scene.ctx, plan);
    assert.equal(outcome.kind, plan.kind === 'no_match' ? 'no_match' : 'no_source');
    assert.deepEqual(outcome.reply, plan.reply, '回复必须逐字等于改造前的 zero-hit 文案');
    assert.equal(scene.calls.length, 0, '不允许时不得询问机器人');
    assert.deepEqual(
      scene.patches,
      [
        plan.kind === 'no_match'
          ? { kind: 'terminal', reason: 'no-match', error: 'no_match' }
          : { kind: 'terminal', reason: 'no-source', error: 'no_sources' },
      ],
    );
  }
});

test('plan 层开关关闭：不调用兜底，回复与命令补丁与改造前完全一致', async () => {
  const plan = await noMatchPlan('不存在的片名');
  const scene = planScene({ kind: 'no_result' }, { qqWatchBotFallbackEnabled: false });

  const outcome = await executeWatchPlan(scene.ctx, plan);
  assert.equal(outcome.kind, 'no_match');
  if (outcome.kind !== 'no_match') return;
  assert.deepEqual(outcome.reply, plan.reply);
  assert.deepEqual(scene.patches, [{ kind: 'terminal', reason: 'no-match', error: 'no_match' }]);
  assert.equal(scene.calls.length, 0, '关闭后不得再询问机器人');
});

test('plan 层兜底自身抛错：降级为 failed 文案，watch 流程不崩', async () => {
  const plan = await noMatchPlan('白色黑手党时代');
  const scene = planScene(async () => {
    throw new Error('bot fallback crashed');
  });

  const outcome = await executeWatchPlan(scene.ctx, plan);
  assert.equal(outcome.kind, 'no_match');
  if (outcome.kind !== 'no_match') return;
  assert.deepEqual(outcome.reply, [...plan.reply, '机器人查询失败，稍后再试。']);
  assert.deepEqual(scene.patches, [{ kind: 'terminal', reason: 'no-match', error: 'no_match' }]);
});

/* ------------------------------------------------------------------ */
/* 3) 服务层：mock 适配器（bot.json）+ 真 queueUnit                     */
/* ------------------------------------------------------------------ */

const QUERY = '白色黑手党时代';
const MISMATCH_QUERY = '不存在的片名';
const GATE_QUERY = '需要订阅的片';
const AMBIGUOUS_QUERY = '歧义片名测试剧';
/**
 * 真实故障复现（事件 32671）：用户在群里发「我想看 不汗党」，`bot_queries` id=1 的
 * page1 第 1 条就是 `不汗党 蓝光`，episode 为 null（电影）。
 */
const MOVIE_QUERY = '不汗党';
/**
 * 单条近失配：3 字查询 + 5 字标题（包含成立，但短边 3 < 4 ⇒ 不是确定性命中）。
 * R3 之后结论是 `ambiguous` 且只有**一条**候选，回复必须用单数措辞。
 */
const NEAR_QUERY = '黑手党';
const RESOURCE_TOKEN = 'fallbackToken0001';
const GATE_TOKEN = 'fallbackGateToken0001';
const MOVIE_TOKEN = 'fallbackMovieToken01';
const DOCUMENT_ID = '91001';
const MOVIE_DOCUMENT_ID = '91002';
const MEDIA_FILE_NAME = '[youxiu]【tvzongheba】白色黑手党时代 E01.mp4';
const MOVIE_FILE_NAME = '[youxiu]【tvzongheba】不汗党 蓝光.mp4';

const RESOURCE_CAPTION = `片名：白色黑手党时代 01
又名：Doctor X：白色黑手党时代 / 医生X：白色黑手党时代
地区：韩国
首映：2026-10-09(韩国)
主演：金智媛 / 李姃垠
类型：剧情`;

const MOVIE_CAPTION = `片名：不汗党 01
地区：韩国
首映：2017-05-17(韩国)
主演：薛景求 / 任时完
类型：剧情 / 犯罪`;

const GATE_CAPTION = `⚠️观看影片，请先订阅以下2个频道 👇

👉🎬影视导航👈

👉🎬影视推介👈

成功订阅以上2个频道后，回到此界面即可点击播放`;

interface ResultSpec {
  title: string;
  episode: number | null;
  token: string;
}

interface BotPage {
  text: string;
  entities: Array<{ kind: string; offset: number; length: number; url: string }>;
}

/** `序号 片名 [集数] 年份 地区`（`parseBotResultLine` 的格式），实体指向 token。 */
function botPage(results: ResultSpec[]): BotPage {
  const lines = results.map((result, index) => {
    const no = String(index + 1).padStart(2, '0');
    const episode = result.episode === null ? '' : `${String(result.episode).padStart(2, '0')} `;
    return `${no} ${result.title} ${episode}2026 韩国`;
  });
  const text = `${lines.join('\n')}\n\n第 1/21 页·影片 404 部`;
  const entities: BotPage['entities'] = [];
  let offset = 0;
  for (const [index, line] of lines.entries()) {
    entities.push({
      kind: 'messageEntityTextUrl',
      offset,
      length: line.length,
      url: `https://t.me/Youxiu_bot?start=${results[index]!.token}`,
    });
    offset += line.length + 1;
  }
  return { text, entities };
}

interface BotFixture {
  peerKey: string;
  peerId: number;
  username: string;
  title: string;
  queries: Record<string, { mid: number; date: number; text: string; entities: BotPage['entities'] }>;
  resources: Record<
    string,
    {
      mid: number;
      date: number;
      text: string;
      media?: { documentId: string; fileName: string; mimeType: string; sizeBytes: number };
      mediaFile?: string;
    }
  >;
}

async function seedBotFixture(dataDir: string, media: Buffer): Promise<void> {
  const root = path.join(dataDir, 'mock', 'telegram');
  await mkdir(path.join(root, 'media'), { recursive: true });
  await writeFile(path.join(root, 'media', 'bot-e01.mp4'), media);

  // 真实探针的第 1 页就是这样：查询「白色黑手党时代」，条目标题带拉丁前缀
  // `Doctor X：白色黑手党时代`（归一化 14 字，被查询 7 字包含，比值 0.5）。
  // 服务层因此整条链路都在跑「0.5 边界」，而不是理想化的同名标题。
  const matched = botPage([
    { title: 'Doctor X：白色黑手党时代', episode: 1, token: RESOURCE_TOKEN },
    { title: 'Doctor X：白色黑手党时代', episode: 2, token: 'fallbackToken0002' },
    { title: 'Doctor X：白色黑手党时代', episode: 3, token: 'fallbackToken0003' },
  ]);
  const mismatch = botPage([
    { title: '完全无关的纪录', episode: 1, token: 'fallbackToken0101' },
    { title: '另一部不相干的剧', episode: 1, token: 'fallbackToken0102' },
  ]);
  const ambiguous = botPage([
    { title: '歧义片名测试剧', episode: 1, token: 'fallbackToken0201' },
    { title: '歧义片名测试剧 特别篇', episode: 1, token: 'fallbackToken0202' },
  ]);
  const gated = botPage([{ title: '需要订阅的片', episode: 1, token: GATE_TOKEN }]);
  // 真实故障页：3 字片名的电影条目带「蓝光」后缀且没有集数。
  const movie = botPage([{ title: '不汗党 蓝光', episode: null, token: MOVIE_TOKEN }]);
  // 近失配页：只有一条相近标题，不构成确定性命中。
  const near = botPage([{ title: '黑手党时代', episode: 1, token: 'fallbackToken0401' }]);

  const fixture: BotFixture = {
    peerKey: '@Youxiu_bot',
    peerId: 9000000001,
    username: 'Youxiu_bot',
    title: '优影臻享',
    queries: {
      [QUERY]: { mid: 3001, date: 1796443233, text: matched.text, entities: matched.entities },
      [MISMATCH_QUERY]: { mid: 3101, date: 1796443333, text: mismatch.text, entities: mismatch.entities },
      [AMBIGUOUS_QUERY]: { mid: 3201, date: 1796443433, text: ambiguous.text, entities: ambiguous.entities },
      [GATE_QUERY]: { mid: 3301, date: 1796443533, text: gated.text, entities: gated.entities },
      [MOVIE_QUERY]: { mid: 3501, date: 1796443733, text: movie.text, entities: movie.entities },
      [NEAR_QUERY]: { mid: 3601, date: 1796443833, text: near.text, entities: near.entities },
    },
    resources: {
      [RESOURCE_TOKEN]: {
        mid: 3401,
        date: 1796443633,
        text: RESOURCE_CAPTION,
        media: {
          documentId: DOCUMENT_ID,
          fileName: MEDIA_FILE_NAME,
          mimeType: 'video/mp4',
          sizeBytes: media.length,
        },
        mediaFile: path.join('media', 'bot-e01.mp4'),
      },
      [GATE_TOKEN]: { mid: 3402, date: 1796443643, text: GATE_CAPTION },
      [MOVIE_TOKEN]: {
        mid: 3502,
        date: 1796443743,
        text: MOVIE_CAPTION,
        media: {
          documentId: MOVIE_DOCUMENT_ID,
          fileName: MOVIE_FILE_NAME,
          mimeType: 'video/mp4',
          sizeBytes: media.length,
        },
        // 复用同一个合成 MP4：mock 只按路径读文件，documentId 才是候选的附件键。
        mediaFile: path.join('media', 'bot-e01.mp4'),
      },
    },
  };
  await writeFile(path.join(root, 'bot.json'), `${JSON.stringify(fixture, null, 2)}\n`, 'utf8');
}

interface Scene {
  t: TestApp;
  media: Buffer;
  close(): Promise<void>;
}

async function createScene(): Promise<Scene> {
  // 进程内的单飞锁 / 资源缓存 / 冷却表跨 app 存活：每个场景都清一次。
  resetBotQueryStateForTests();
  resetBotFallbackCooldownForTests();
  const t = await createTestApp({ telegramReady: true });
  // 合成 MP4 只有几 KB：生产默认 500 MiB 下限会让它连下载闸门都过不去。
  updateSettings({ minDownloadSizeMb: 0, botQueryTimeoutMs: 2_000 });
  const media = makeMp4({ episode: 1, paddingBytes: 4096 });
  await seedBotFixture(t.dataDir, media);
  return { t, media, close: () => t.close() };
}

function count(sql: string, ...params: (string | number | null)[]): number {
  const row = getDb().prepare(sql).get(...params) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

function one<T>(sql: string, ...params: (string | number | null)[]): T {
  const row = getDb().prepare(sql).get(...params) as T | undefined;
  assert.ok(row, `row not found: ${sql}`);
  return row;
}

/** Every business row the fallback could ever write (ADR-0008 zero-write check). */
function businessCounts(): {
  dramas: number;
  subscriptions: number;
  candidates: number;
  tasks: number;
  episodes: number;
} {
  return {
    dramas: count('SELECT COUNT(*) AS n FROM dramas'),
    subscriptions: count('SELECT COUNT(*) AS n FROM subscriptions'),
    candidates: count('SELECT COUNT(*) AS n FROM candidates'),
    tasks: count('SELECT COUNT(*) AS n FROM download_tasks'),
    episodes: count('SELECT COUNT(*) AS n FROM episodes'),
  };
}

test('服务层 started：0.5 边界的真实标题命中 → 建剧/集/机器人订阅/候选/下载任务', async () => {
  const scene = await createScene();
  try {
    const outcome = await botFallbackDownload({ title: QUERY, groupOpenId: 'group-a' });
    assert.equal(outcome.kind, 'started', JSON.stringify(outcome));
    if (outcome.kind !== 'started') return;
    assert.equal(outcome.title, '白色黑手党时代');
    assert.equal(outcome.episode, 1, '取该组最小集数');
    // 条目标题是 `Doctor X：白色黑手党时代`，但建剧标题取资源正文的片名
    assert.equal(outcome.title, '白色黑手党时代');
    assert.equal(outcome.duplicate, false);

    // dramas：标题来自机器人正文（去掉尾部集数），别名/地区落库
    const drama = one<{ id: number; title: string; media_type: string }>(
      'SELECT * FROM dramas WHERE id = ?',
      outcome.dramaId,
    );
    assert.equal(drama.title, '白色黑手党时代');

    // episodes：S01E01
    assert.equal(
      count(
        'SELECT COUNT(*) AS n FROM episodes WHERE drama_id = ? AND season_number = 1 AND episode_number = 1',
        outcome.dramaId,
      ),
      1,
    );

    // subscriptions：机器人订阅 kind='bot' 且 enabled=0（调度不会扫描）
    const subscription = one<{ id: number; kind: string; enabled: number; source_id: number }>(
      'SELECT * FROM subscriptions WHERE id = ?',
      outcome.subscriptionId,
    );
    assert.equal(subscription.kind, 'bot');
    assert.equal(Number(subscription.enabled), 0);
    const source = one<{ id: number; kind: string; channel_key: string }>(
      'SELECT * FROM sources WHERE id = ?',
      subscription.source_id,
    );
    assert.equal(source.kind, 'bot');
    assert.equal(source.channel_key, '@Youxiu_bot');

    // download_tasks：手动任务、指向该候选与 S01E01
    const task = one<{
      id: number;
      candidate_id: number;
      drama_id: number;
      state: string;
      automated: number;
      target_path: string;
      target_quality: string | null;
    }>('SELECT * FROM download_tasks WHERE id = ?', outcome.taskId);
    assert.equal(task.drama_id, outcome.dramaId);
    assert.equal(task.state, 'queued');
    assert.equal(Number(task.automated), 0, '兜底是显式请求：不是 automated 任务');
    assert.match(task.target_path, /S01E01/);
    assert.equal(task.target_quality, null);

    // candidates：命中/已确认，attachment 来自机器人资源
    const candidate = one<{
      subscription_id: number;
      drama_id: number;
      attachment_key: string;
      attachment_name: string | null;
      size_bytes: number | null;
      verdict: string;
      review_state: string;
    }>('SELECT * FROM candidates WHERE id = ?', task.candidate_id);
    assert.equal(candidate.subscription_id, outcome.subscriptionId);
    assert.equal(candidate.drama_id, outcome.dramaId);
    assert.equal(candidate.attachment_key, DOCUMENT_ID);
    assert.equal(candidate.attachment_name, MEDIA_FILE_NAME);
    assert.equal(candidate.size_bytes, scene.media.length);
    assert.equal(candidate.verdict, 'matched');
    assert.equal(candidate.review_state, 'confirmed');
  } finally {
    await scene.close();
  }
});

test('服务层回归：`不汗党` + `不汗党 蓝光`（episode null）→ started，按电影命名归档', async () => {
  // 事件 32671 的端到端回归：page1 第 1 条 `不汗党 蓝光` 确实被搜到了，但 3 字片名
  // 过不了「短边 ≥4」⇒ 以前误报 `no_result`（群里回「机器人里也没找到」）。
  const scene = await createScene();
  try {
    const outcome = await botFallbackDownload({ title: MOVIE_QUERY, groupOpenId: 'group-movie' });
    assert.equal(outcome.kind, 'started', JSON.stringify(outcome));
    if (outcome.kind !== 'started') return;
    assert.equal(outcome.title, '不汗党');
    // `episode` 仍按 1 导入（`entry.episode === null → 1`），但类型判定为 `movie`
    // 后归档走 `movieRelativeTargetPath`，路径不含 `SxxEyy`。
    assert.equal(outcome.episode, 1);
    assert.equal(outcome.duplicate, false);
    const task = one<{ target_path: string; drama_id: number }>(
      'SELECT * FROM download_tasks WHERE id = ?',
      outcome.taskId,
    );
    assert.equal(Number(task.drama_id), outcome.dramaId);
    // 电影命名：`剧名 (年份)/剧名 (年份) - <画质>.<ext>`；画质未标注（机器人来源电影的常态）
    // 时**不写画质段**：`剧名 (年份)/剧名 (年份).ext`。
    assert.ok(task.target_path.includes('不汗党 (2017)/'), task.target_path);
    assert.ok(!task.target_path.includes('/S01E01'), `不应走分集命名：${task.target_path}`);
    assert.ok(task.target_path.endsWith('.mp4'), task.target_path);
    assert.equal(
      one<{ media_type: string }>('SELECT media_type FROM dramas WHERE id = ?', outcome.dramaId)
        .media_type,
      'movie',
    );
  } finally {
    await scene.close();
  }
});

test('服务层幂等：换个群再触发同一片名 → duplicate，任务不重建', async () => {
  const scene = await createScene();
  try {
    const first = await botFallbackDownload({ title: QUERY, groupOpenId: 'group-a' });
    assert.equal(first.kind, 'started');
    if (first.kind !== 'started') return;
    // 冷却按群维度：换群不会命中冷却，能真正走到导入 + queueUnit。
    const second = await botFallbackDownload({ title: QUERY, groupOpenId: 'group-b' });
    assert.equal(second.kind, 'started', JSON.stringify(second));
    if (second.kind !== 'started') return;
    assert.equal(second.duplicate, true);
    assert.equal(second.taskId, first.taskId);
    assert.equal(second.dramaId, first.dramaId);
    assert.equal(count('SELECT COUNT(*) AS n FROM dramas'), 1);
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 1);
    assert.equal(count('SELECT COUNT(*) AS n FROM candidates'), 1);
  } finally {
    await scene.close();
  }
});

test('服务层冷却：同群同片 60s 内第二次直接 cooldown，不再问机器人', async () => {
  const scene = await createScene();
  try {
    const calls: string[] = [];
    const deps = {
      search: async (title: string): Promise<BotSearchPage> => {
        calls.push(title);
        return searchBot(title);
      },
    };
    const first = await botFallbackDownload({ title: QUERY, groupOpenId: 'group-cool' }, deps);
    assert.equal(first.kind, 'started', JSON.stringify(first));
    const second = await botFallbackDownload({ title: QUERY, groupOpenId: 'group-cool' }, deps);
    assert.deepEqual(second, { kind: 'cooldown' });
    assert.deepEqual(calls, [QUERY], '冷却命中后不得再调用适配器');
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 1);
  } finally {
    await scene.close();
  }
});

test('服务层冷却过期后可以再查（时间源可注入）', async () => {
  const scene = await createScene();
  try {
    let now = 1_000_000;
    const deps = { now: () => now };
    const first = await botFallbackDownload({ title: QUERY, groupOpenId: 'group-clock' }, deps);
    assert.equal(first.kind, 'started', JSON.stringify(first));
    assert.equal(
      (await botFallbackDownload({ title: QUERY, groupOpenId: 'group-clock' }, deps)).kind,
      'cooldown',
    );
    now += BOT_FALLBACK_COOLDOWN_MS;
    const third = await botFallbackDownload({ title: QUERY, groupOpenId: 'group-clock' }, deps);
    assert.equal(third.kind, 'started', JSON.stringify(third));
    if (third.kind !== 'started') return;
    assert.equal(third.duplicate, true, '过期后重查仍靠 queueUnit 幂等');
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 1);
  } finally {
    await scene.close();
  }
});

test('服务层标题不匹配：机器人有结果但没有确定性匹配 → no_result，零业务写入', async () => {
  const scene = await createScene();
  try {
    const outcome = await botFallbackDownload({ title: MISMATCH_QUERY, groupOpenId: 'group-miss' });
    assert.deepEqual(outcome, { kind: 'no_result' });
    assert.deepEqual(businessCounts(), {
      dramas: 0,
      subscriptions: 0,
      candidates: 0,
      tasks: 0,
      episodes: 0,
    });
  } finally {
    await scene.close();
  }
});

test('服务层歧义：两个相近标题 → ambiguous 带标题，零业务写入', async () => {
  const scene = await createScene();
  try {
    const outcome = await botFallbackDownload({ title: AMBIGUOUS_QUERY, groupOpenId: 'group-amb' });
    assert.equal(outcome.kind, 'ambiguous', JSON.stringify(outcome));
    if (outcome.kind !== 'ambiguous') return;
    assert.deepEqual(outcome.titles, ['歧义片名测试剧', '歧义片名测试剧 特别篇']);
    assert.deepEqual(businessCounts(), {
      dramas: 0,
      subscriptions: 0,
      candidates: 0,
      tasks: 0,
      episodes: 0,
    });
  } finally {
    await scene.close();
  }
});

test('服务层适配器忙：adapter_busy / 原始 bot_chat_busy → busy；unsupported 不再算忙，零业务写入', async () => {
  const scene = await createScene();
  try {
    const appBusy = await botFallbackDownload(
      { title: QUERY, groupOpenId: 'group-busy-1' },
      {
        search: async () => {
          throw new AppError(503, 'adapter_busy', '页面正被下载任务占用');
        },
      },
    );
    assert.deepEqual(appBusy, { kind: 'busy' });

    const adapterBusy = await botFallbackDownload(
      { title: QUERY, groupOpenId: 'group-busy-2' },
      {
        search: async () => {
          throw new AdapterError('bot_chat_busy', '页面正被扫描任务占用，稍后再试');
        },
      },
    );
    assert.deepEqual(adapterBusy, { kind: 'busy' });

    // S5/E3：`unsupported` 不再承担「暂时」语义——同一句文案挂在它上面是 failed，
    // 只有 `bot_chat_busy` 才是「等一下再来」。
    const notBusy = await botFallbackDownload(
      { title: QUERY, groupOpenId: 'group-busy-3' },
      {
        search: async () => {
          throw new AdapterError('unsupported', '页面正被扫描任务占用，稍后再试');
        },
      },
    );
    assert.equal(notBusy.kind, 'failed');

    const emptyContent = await botFallbackDownload(
      { title: QUERY, groupOpenId: 'group-busy-4' },
      {
        search: async () => {
          throw new AdapterError('invalid_request', '发送内容不能为空');
        },
      },
    );
    assert.equal(emptyContent.kind, 'failed', '内容为空不是「忙」，不许排进兜底队列');

    assert.deepEqual(businessCounts(), {
      dramas: 0,
      subscriptions: 0,
      candidates: 0,
      tasks: 0,
      episodes: 0,
    });
  } finally {
    await scene.close();
  }
});

test('服务层会话未就绪：mock 撤销授权 → not_connected，零业务写入', async () => {
  const scene = await createScene();
  try {
    const revoked = await scene.t.client.post('/api/_test/mock/revoke');
    assert.equal(revoked.status, 200, JSON.stringify(revoked.body));

    const outcome = await botFallbackDownload({ title: QUERY, groupOpenId: 'group-offline' });
    assert.deepEqual(outcome, { kind: 'not_connected' });
    assert.deepEqual(businessCounts(), {
      dramas: 0,
      subscriptions: 0,
      candidates: 0,
      tasks: 0,
      episodes: 0,
    });
  } finally {
    await scene.close();
  }
});

test('服务层机器人要求订阅：订阅门槛文案 → subscription_required，零业务写入', async () => {
  const scene = await createScene();
  try {
    const outcome = await botFallbackDownload({ title: GATE_QUERY, groupOpenId: 'group-gate' });
    assert.deepEqual(outcome, { kind: 'subscription_required' });
    assert.deepEqual(businessCounts(), {
      dramas: 0,
      subscriptions: 0,
      candidates: 0,
      tasks: 0,
      episodes: 0,
    });
  } finally {
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 4) QQ 命令入口：想看 → 频道 0 命中 → 机器人兜底 → 最终回复/命令记账   */
/* ------------------------------------------------------------------ */

interface SentMessage {
  kind: 'passive' | 'active';
  groupOpenId: string;
  text: string;
}

interface FakeTransport extends QqTransport {
  sent: SentMessage[];
}

/** Minimal QQ transport: records what the group would have received. */
function createFakeTransport(): FakeTransport {
  const sent: SentMessage[] = [];
  const handlers = new Set<QqMessageHandler>();
  const status: QqTransportStatus = {
    enabled: true,
    provider: 'official',
    state: 'connected',
    connectedAt: nowIso(),
    lastEventAt: nowIso(),
    lastError: null,
    appIdMasked: '****test',
  };
  return {
    sent,
    async start() {
      /* fake */
    },
    async stop() {
      handlers.clear();
    },
    status() {
      return status;
    },
    onMessage(handler: QqMessageHandler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    async reply(target, text): Promise<QqSendResult> {
      sent.push({ kind: 'passive', groupOpenId: target.groupOpenId, text });
      return { ok: true, messageId: `fake-${sent.length}`, passive: true };
    },
    async sendActive(groupOpenId, text): Promise<QqSendResult> {
      sent.push({ kind: 'active', groupOpenId, text });
      return { ok: true, messageId: `fake-active-${sent.length}`, passive: false };
    },
  };
}

let workflowMessageCounter = 0;

function nextMessage(text: string, groupOpenId = 'group-watch'): QqIncomingMessage {
  workflowMessageCounter += 1;
  return {
    provider: 'official',
    groupOpenId,
    memberOpenId: 'member-1',
    memberRole: 'member',
    messageId: `fallback-msg-${workflowMessageCounter}`,
    text,
    receivedAt: nowIso(),
    raw: {},
  };
}

test('QQ 入口：想看 + 频道 0 命中 → 兜底建剧建任务；continue 不兜底；未命中第二次走冷却', async () => {
  const scene = await createScene();
  const fake = createFakeTransport();
  setQqTransportForTests(fake);
  try {
    updateSettings({ qqBotEnabled: true, qqBotGroupAllowlist: [] });

    const first = nextMessage(`想看 ${QUERY}`);
    const dispatched = await enqueueIncomingMessage(first);
    assert.notEqual(dispatched.commandId, null);
    await drainQqQueueForTests();

    const command = one<{
      id: number;
      state: string;
      command: string | null;
      drama_id: number | null;
      subscription_id: number | null;
      final_reply_text: string | null;
      final_reply_sent: number;
    }>('SELECT * FROM qq_commands WHERE id = ?', dispatched.commandId);
    assert.equal(command.command, 'watch');
    assert.equal(command.state, 'done');
    assert.equal(Number(command.final_reply_sent), 1);
    assert.match(
      String(command.final_reply_text ?? ''),
      /频道里没找到《白色黑手党时代》，机器人索引里有，已开始下载第 1 集。/,
    );
    const drama = one<{ id: number; title: string }>(
      'SELECT * FROM dramas WHERE id = ?',
      command.drama_id,
    );
    assert.equal(drama.title, '白色黑手党时代');
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks WHERE drama_id = ?', drama.id), 1);
    // 命令的 taskIds 记账（qq_command_tasks）
    assert.deepEqual(
      (
        getDb()
          .prepare('SELECT task_id FROM qq_command_tasks WHERE command_id = ? ORDER BY sort_order')
          .all(command.id) as { task_id: number }[]
      ).map((row) => Number(row.task_id)),
      [Number(one<{ id: number }>('SELECT id FROM download_tasks LIMIT 1').id)],
    );
    // 机器人订阅挂在命令上（网页能看到任务归属）
    assert.notEqual(command.subscription_id, null);

    // G1：同一个片名立刻再发一次 → 剧已存在 → continue 路径（allowBotFallback=false）
    // 不许再问机器人，回复就是零命中的原话，且不新增任何业务行。
    const second = nextMessage(`想看 ${QUERY}`);
    await enqueueIncomingMessage(second);
    await drainQqQueueForTests();
    const secondCommand = one<{ final_reply_text: string | null; state: string }>(
      'SELECT * FROM qq_commands WHERE provider = ? AND message_id = ?',
      second.provider,
      second.messageId,
    );
    const secondText = String(secondCommand.final_reply_text ?? '');
    assert.match(secondText, /没找到《白色黑手党时代》：还没有可用的频道/);
    assert.doesNotMatch(secondText, /机器人|已开始下载/, 'continue 路径不得触发兜底');
    assert.equal(count('SELECT COUNT(*) AS n FROM dramas'), 1, '不得建第二部剧');
    assert.equal(count('SELECT COUNT(*) AS n FROM download_tasks'), 1, '不得建第二个任务');

    // G3：机器人「没找到」之后 60s 内再发同一片名 → 冷却文案（不是「有下载在跑」）
    const missOne = nextMessage(`想看 ${MISMATCH_QUERY}`);
    await enqueueIncomingMessage(missOne);
    await drainQqQueueForTests();
    const missOneReply = String(
      one<{ final_reply_text: string | null }>(
        'SELECT final_reply_text FROM qq_commands WHERE provider = ? AND message_id = ?',
        missOne.provider,
        missOne.messageId,
      ).final_reply_text ?? '',
    );
    assert.match(missOneReply, /机器人里也没找到《不存在的片名》。/);

    const missTwo = nextMessage(`想看 ${MISMATCH_QUERY}`);
    await enqueueIncomingMessage(missTwo);
    await drainQqQueueForTests();
    const missTwoReply = String(
      one<{ final_reply_text: string | null }>(
        'SELECT final_reply_text FROM qq_commands WHERE provider = ? AND message_id = ?',
        missTwo.provider,
        missTwo.messageId,
      ).final_reply_text ?? '',
    );
    assert.match(missTwoReply, /刚查过《不存在的片名》，请稍后再试。/);
    assert.doesNotMatch(missTwoReply, /下载\/扫描在跑/);
    assert.equal(count('SELECT COUNT(*) AS n FROM dramas'), 1, '冷却期内不得建剧');
  } finally {
    resetQqWorkflowStateForTests();
    resetQqTransportForTests();
    await scene.close();
  }
});

/* ------------------------------------------------------------------ */
/* 5) 设置：默认开、可持久化、非法值拒绝                                */
/* ------------------------------------------------------------------ */
test('设置：qqWatchBotFallbackEnabled 默认 true、可写入且校验布尔', async () => {
  const scene = await createScene();
  try {
    assert.equal(getSettings().qqWatchBotFallbackEnabled, true);

    assert.throws(
      () =>
        updateSettings({
          qqWatchBotFallbackEnabled: 'yes' as unknown as boolean,
        }),
      /必须是布尔值/,
    );

    updateSettings({ qqWatchBotFallbackEnabled: false });
    assert.equal(getSettings().qqWatchBotFallbackEnabled, false);
    const stored = one<{ value: string }>(
      "SELECT value FROM app_settings WHERE key = 'qqWatchBotFallbackEnabled'",
    );
    assert.equal(stored.value, '0', '关掉后必须落库（否则下一次保存会丢）');
    updateSettings({ qqWatchBotFallbackEnabled: true });
    assert.equal(getSettings().qqWatchBotFallbackEnabled, true);
  } finally {
    await scene.close();
  }
});
