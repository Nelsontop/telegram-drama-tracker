/**
 * QQ watch plan (GLOSSARY: **watch-plan**).
 *
 * Every `想看 <剧名>` write goes through one decision value:
 *
 *  - `planWatch(input)` decides. It never writes. The result is a discriminated
 *    union (`subscribe` / `resume` / `ask_size` / `no_match` / `no_sources`), so
 *    the ADR-0004 rule ("0 hits ⇒ no drama / subscription / task") is expressed
 *    by the value the decision produces, not by call-site ordering. `ambiguous`
 *    is resolved here (coverage first, quality as the tie-break) and never
 *    escapes as a separate state.
 *  - `acceptedSizePlan(q, dramaId)` turns an accepted size-floor question into
 *    the matching `subscribe` plan (floor bypass, re-ingest of the discovery
 *    messages, no 4K rescan because the quality filter was never applied).
 *  - `sourceChoicePlan(dramaId, title, bind)` builds the subscribe plan of an
 *    explicit `选 N` source choice (never rewrites `media_type`).
 *  - `executeWatchPlan(ctx, plan)` is the only writer for every kind: creating
 *    the drama (new title only), the media-type re-bind, the inferred media-type
 *    backfill, the subscription, the pending size question together with its
 *    command state (one transaction), the seed messages, the rescan-on-empty-4K
 *    fallback, the resume ladder (enable → optional search seed → scan → retry)
 *    and the command bookkeeping.
 *
 * The execution result is a `WatchOutcome`: one branch per decision, each
 * carrying only its own data (`subscribed` / `asked_size` / `no_match` with a
 * `reason` / `no_source` / `resumed` with the decided `action`). A `subscribe`
 * plan that cannot produce a subscription reports `no_match` + `reason: 'rebind'`
 * instead of the caller guessing from a nullable drama id.
 *
 * The resume outcome (`already_done` / `catching_up` / `started` / `active` /
 * `retried` / `retry_failed` / `no_candidate` / `scan_failed`) is decided here
 * as well. It depends on the scan — which is a write — so it is decided during
 * execution and reported on `WatchOutcome.action`; callers no longer re-derive
 * it from coverage/task rows.
 *
 * Reply text is byte-identical to the pre-refactor flow: the builders moved
 * here unchanged.
 *
 * Bot fallback (feat-12-05-qq-bot-fallback, design §0/§2): the two ADR-0004
 * zero-hit branches (`no_match` / `no_sources`) — and only those — ask the
 * `@Youxiu_bot` index once before returning. A deterministic match becomes a
 * real drama + candidate + download task through `services/qq/bot-fallback.ts`
 * and is reported as `bot_started`; anything else keeps the zero-hit semantics
 * and only appends one plain-language line. The exception and its thresholds are
 * recorded in ADR-0008; the channel-side ladder is untouched.
 */

import { all, get, run } from '../../db/index.ts';
import { recordEvent } from '../../events.ts';
import { nowIso } from '../../lib/util.ts';
import type { WebMessage } from '../../adapters/types.ts';
import {
  computeDramaCoverage,
  saveSubscription,
  updateDrama,
  type DramaDTO,
  type SubscriptionInput,
} from '../catalog.ts';
import { resolveDramaVarietyFormat, type CoverageDTO } from '../coverage.ts';
import { enqueueDramaMetadata } from '../metadata/queue.ts';
import { minDownloadSizeBytes } from '../settings.ts';
import type { Quality } from '../matcher.ts';
import {
  getBackfillPages,
  getInitialCatchupRemaining,
  requestImmediateScan,
  scanSubscriptionNow,
  seedDiscoveredMessages,
  seedSubscriptionBackfill,
  type ManualScanResult,
} from '../scheduler.ts';
import { isTaskInFlight, retryTask } from '../task-queue.ts';
import {
  bindSourceForDrama,
  bindToSource,
  scanMovieResourceHints,
  type BindCandidate,
  type BindInput,
  type BindResult,
  type MovieResourceHint,
  type SizeBlockedMatch,
} from './bind.ts';
import { uniqueKeywords } from './commands.ts';
import { composeQqUserReply, type QqReplyActionTaken, type QqReplyFacts } from './llm.ts';
import {
  type PendingQuestion,
  type SizeAcceptArgs,
} from './pending.ts';
import { createDramaForTitle, getDramaById, normalizeDramaTitle } from './resolve.ts';
import { botFallbackDownload, type BotFallbackOutcome } from './bot-fallback.ts';

export type DramaMediaType = 'tv' | 'variety' | 'movie' | 'unknown';

/** Settings the watch flow reads (a structural subset of `AppSettings`). */
export interface WatchSettings {
  qqDefaultSourceId: number | null;
  qqDefaultQuality: string;
  schedulerIntervalSeconds: number;
  timezone: string;
  /**
   * Zero-hit bot fallback switch (feat-12-05-qq-bot-fallback, design §3).
   * Optional so callers/tests that predate the slice keep compiling: absent
   * means "enabled" (`AppSettings` always fills it in production).
   */
  qqWatchBotFallbackEnabled?: boolean;
}

/** A drama the plan/execution can reason about (a structural `DramaDTO`). */
export interface WatchDrama {
  id: number;
  title: string;
  aliases: string[];
  totalEpisodes: number | null;
}

/** Candidate offering below-floor episodes (the `ask_size` plan payload). */
export interface SizeBlockedCandidate {
  sourceId: number;
  sourceTitle: string;
  sizeBlocked: SizeBlockedMatch[];
  sizeBlockedMessages: WebMessage[];
}

/**
 * What produced a `subscribe` plan. Each shape carries its own payload, so the
 * execution never probes an optional sub-shape and never depends on what the
 * call site remembered to pass:
 *  - `discovery`: the watch ladder itself; a near-tie auto-pick is an audit fact.
 *    This is the only shape that may infer/persist `dramas.media_type`.
 *  - `accepted_size`: an accepted size-floor question. Floor bypassed, the
 *    question's own discovery messages re-ingested, no quality preference left
 *    to re-evaluate (so no 4K rescan).
 *  - `chosen_source`: an explicit `选 N` source choice. It never rewrote the
 *    drama's media type nor claimed an auto-recognition in the reply.
 */
export type SubscribeOrigin =
  | {
      kind: 'discovery';
      /** Set when a near-tie list was auto-picked (audit fact only). */
      autoPick: { consideredSources: number } | null;
    }
  | { kind: 'accepted_size'; messages: WebMessage[] }
  | { kind: 'chosen_source' };

/**
 * The decision value. Exactly one ladder outcome per watch command:
 *  - `subscribe`: at least one source hit; start a subscription for `dramaId`
 *    (create the drama first when `null`). `origin` says which write path.
 *  - `resume`: the drama already has a subscription; re-enable it and run the
 *    resume ladder (scan → retry → outcome). The reply is decided by the
 *    execution because the outcome depends on the scan.
 *  - `ask_size`: only below-floor episodes; persist a pending question, create
 *    nothing until the user accepts. The prompt text is built by the execution
 *    from the same floor value the question stores.
 *  - `no_match` / `no_sources`: ADR-0004 zero-hit outcomes; no writes. `title` is
 *    the requested title and `allowBotFallback` says whether this very plan may
 *    consult the bot index (ADR-0008) — only a fresh `想看 X` sets it, so `选 N`,
 *    a source choice or an existing-drama continue never trigger the fallback.
 */
export type WatchPlan =
  | {
      kind: 'subscribe';
      /** `null` when the drama still has to be created (hits are proven first). */
      dramaId: number | null;
      title: string;
      /** The discovery result the subscription is built from. */
      bind: BindResult;
      origin: SubscribeOrigin;
    }
  | {
      kind: 'resume';
      /** The drama whose subscription is resumed. */
      dramaId: number;
      /** The stored subscription, re-enabled and scanned by the execution. */
      subscription: WatchSubscription;
    }
  | {
      kind: 'ask_size';
      title: string;
      dramaId: number | null;
      candidate: SizeBlockedCandidate;
    }
  | {
      kind: 'no_match';
      title: string;
      /** `true` only for a fresh `想看 X` (ADR-0008 G1). */
      allowBotFallback: boolean;
      reply: string[];
    }
  | {
      kind: 'no_sources';
      title: string;
      /** `true` only for a fresh `想看 X` (ADR-0008 G1). */
      allowBotFallback: boolean;
      reply: string[];
    };

/* ----------------------------------------------------- small shared helpers */

/** Drama alias cap (mirrors the catalog/QQ title limits). */
const MAX_DRAMA_ALIASES = 20;

/** Bounded pending payload: 95 posts are fine, thousands are not. */
const MAX_SIZE_ACCEPT_MESSAGES = 500;

/** Plain-language quality label for user-visible replies (no p/i jargon). */
function qualityLabel(quality: string | null | undefined): string {
  switch (quality) {
    case '2160p':
      return '4K';
    case '1080p':
      return '1080P';
    case '720p':
      return '720P';
    case '480p':
      return '480P';
    default:
      return '实际可用';
  }
}

/** Read `dramas.media_type` (read-only); absent/legacy values mean unknown. */
function readDramaMediaType(dramaId: number): DramaMediaType {
  const row = get<{ media_type: string | null }>(
    'SELECT media_type FROM dramas WHERE id = ?',
    dramaId,
  );
  const value = row?.media_type;
  return value === 'movie'
    ? 'movie'
    : value === 'variety'
      ? 'variety'
      : value === 'tv'
        ? 'tv'
        : 'unknown';
}

function mediaTypeLabel(mediaType: 'tv' | 'variety' | 'movie'): string {
  if (mediaType === 'movie') return '电影';
  if (mediaType === 'variety') return '综艺节目';
  return '电视剧';
}

/** Complete units only ("已入库"), see `computeDramaCoverage`. */
function countArchivedMedia(dramaId: number): number {
  return computeDramaCoverage(dramaId).have;
}

/** Other library titles, so same-name-different-drama messages go to review. */
function otherDramaTitles(excludeId: number): string[] {
  const rows = all<{ id: number; title: string; alias: string | null }>(
    `SELECT d.id AS id, d.title AS title, a.alias AS alias
       FROM dramas d
       LEFT JOIN drama_aliases a ON a.drama_id = d.id
      WHERE d.id != ?
      ORDER BY d.id ASC, a.sort_order ASC`,
    excludeId,
  );
  const titles: string[] = [];
  for (const row of rows) {
    titles.push(row.title);
    if (typeof row.alias === 'string' && row.alias !== '') titles.push(row.alias);
  }
  return titles.slice(0, 20);
}

/** Bind input for an existing drama. */
function bindInputForDrama(
  drama: WatchDrama,
  mediaType: DramaMediaType,
  settings: WatchSettings,
  titles: string[] = otherDramaTitles(drama.id),
): BindInput {
  return {
    dramaTitle: drama.title,
    aliases: drama.aliases,
    totalEpisodes: drama.totalEpisodes,
    defaultSourceId: settings.qqDefaultSourceId,
    preferredQuality: settings.qqDefaultQuality as Quality,
    otherDramaTitles: titles,
    mediaType,
  };
}

/** Bind input for a not-yet-created drama. */
function bindInputForNewTitle(
  title: string,
  mediaType: DramaMediaType,
  settings: WatchSettings,
): BindInput {
  return {
    dramaTitle: title,
    aliases: [],
    totalEpisodes: null,
    defaultSourceId: settings.qqDefaultSourceId,
    preferredQuality: settings.qqDefaultQuality as Quality,
    otherDramaTitles: [],
    mediaType,
  };
}

/** Which rule set produced a bind hit (`unknown` when nothing was inferred). */
function bindMediaType(bind: BindResult): DramaMediaType {
  return bind.inferredMediaType ?? 'unknown';
}

/* ------------------------------------------------------ media-type backfill */

/**
 * Persist an auto-detected media type only while the drama is still `unknown`
 * (CAS: a concurrent/user-set tv/movie is never overwritten). Audited so the
 * inference can be reviewed later.
 */
function backfillInferredMediaType(
  dramaId: number,
  inferred: 'tv' | 'variety' | 'movie',
  bind: BindResult,
): boolean {
  try {
    const updated = run(
      `UPDATE dramas SET media_type = ?, updated_at = ? WHERE id = ? AND media_type = 'unknown'`,
      inferred,
      nowIso(),
      dramaId,
    );
    if (updated.changes === 0) return false;
    recordEvent({
      category: 'metadata',
      refType: 'drama',
      refId: dramaId,
      message: `根据来源资源自动识别媒体类型：${mediaTypeLabel(inferred)}`,
      data: {
        dramaId,
        inferred,
        sourceTitle: bind.sourceTitle,
        examples: bind.movieHints.flatMap((hint) => hint.examples).slice(0, 3),
      },
    });
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------ metadata wait */

const DEFAULT_METADATA_BIND_WAIT_MS = 8_000;
const MAX_METADATA_BIND_WAIT_MS = 60_000;

/**
 * Metadata enrichment for a newly created drama, mirroring the web
 * `POST /api/dramas` path. Returns the queue promise so the watch flow can wait a
 * bounded time for the movie/tv classification; synchronous failures (queue
 * module unavailable/misconfigured) resolve to `null` instead of throwing.
 */
function enqueueMetadataForNewDrama(dramaId: number): Promise<unknown> | null {
  try {
    return enqueueDramaMetadata(dramaId).catch(() => undefined);
  } catch {
    /* background enrichment must never affect the reply path */
    return null;
  }
}

/** Bounded metadata wait; overridable for tests (QQ_METADATA_WAIT_MS). */
function metadataBindWaitMs(): number {
  const raw = process.env.QQ_METADATA_WAIT_MS;
  // `Number('')` is 0 — an unset/blank variable must fall back to the default.
  if (raw === undefined || raw.trim() === '') return DEFAULT_METADATA_BIND_WAIT_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return DEFAULT_METADATA_BIND_WAIT_MS;
  return Math.min(MAX_METADATA_BIND_WAIT_MS, Math.trunc(value));
}

/**
 * Wait at most `QQ_METADATA_WAIT_MS` (default 8s) for metadata before binding.
 * A timeout, provider failure or disabled queue simply continues immediately.
 */
async function waitForMetadataBeforeBind(promise: Promise<unknown> | null): Promise<void> {
  if (!promise) return;
  const waitMs = metadataBindWaitMs();
  if (waitMs <= 0) return;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      promise.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/* ------------------------------------------------------- discovery / review */

/**
 * Seed messages of a search-first bind (slice 4). Only *search* hits qualify: a
 * bind that needed the legacy 2-page history fallback means the keyword search
 * found nothing, so the first-creation catch-up stays in charge (user decision).
 */
function seedMessagesFromBind(bind: BindResult): WebMessage[] {
  if (bind.usedFallbackScan) return [];
  return bind.matchedMessages;
}

/**
 * Persist the translation keywords that actually produced a search hit as drama
 * aliases. The scheduler re-runs the VS03 matcher, whose title gate only accepts
 * `dramas.title` + `drama_aliases`; without this a translated-only post
 * (`Old Drama 第1集`) would be excluded when the seed is ingested and on every
 * later scan. Only real search hits may write aliases — the legacy history
 * fallback must not inject translated names into the library.
 */
function persistSearchAliases(drama: DramaDTO, bind: BindResult): DramaDTO {
  if (bind.usedFallbackScan) return drama;
  const translationKeywords = Array.isArray(bind.translation?.keywords)
    ? bind.translation.keywords
    : [];
  if (translationKeywords.length === 0) return drama;
  const matchedKeys = new Set(
    bind.matchedKeywords
      .map((keyword) => normalizeDramaTitle(keyword))
      .filter((key) => key !== ''),
  );
  const seen = new Set(
    [drama.title, ...drama.aliases]
      .map((alias) => normalizeDramaTitle(alias))
      .filter((key) => key !== ''),
  );
  const additions: string[] = [];
  for (const raw of translationKeywords) {
    const keyword = String(raw ?? '').trim();
    const key = normalizeDramaTitle(keyword);
    if (keyword === '' || key === '') continue;
    // Only keywords the search actually matched may become aliases.
    if (!matchedKeys.has(key)) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    additions.push(keyword);
  }
  if (additions.length === 0) return drama;

  const aliases = [...drama.aliases, ...additions].slice(0, MAX_DRAMA_ALIASES);
  if (aliases.length === drama.aliases.length) return drama;
  const updated = updateDrama(drama.id, { aliases });
  recordEvent({
    category: 'qq',
    refType: 'drama',
    refId: drama.id,
    message: '已补充剧集搜索别名',
    data: { aliases: additions, matchedKeywords: bind.matchedKeywords },
  });
  return updated;
}

/**
 * Oldest numeric Telegram message id in the seed, or `null` when every key is
 * non-numeric (mock/fixture data). The hourly backfill continues from *older*
 * than this position instead of re-sweeping from the channel head.
 */
function oldestNumericMessageKey(messages: WebMessage[]): string | null {
  let oldest: number | null = null;
  for (const message of messages) {
    const raw = String(message.messageKey ?? '').trim();
    if (!/^\d+$/.test(raw)) continue;
    const value = Number(raw);
    if (!Number.isSafeInteger(value)) continue;
    if (oldest === null || value < oldest) oldest = value;
  }
  return oldest === null ? null : String(oldest);
}

/* --------------------------------------------------------------- scanning */

export interface ScanOptions {
  queueMissing?: boolean;
  backfillPages?: number;
  seedMessages?: WebMessage[];
}

const QQ_WATCH_BACKFILL_PAGES_DEFAULT = 5;
const QQ_WATCH_BACKFILL_PAGES_MAX = 20;

/**
 * How many older pages a QQ watch may read on its *first* catch-up. Read at
 * call time so tests can tune it; a stale/blank value keeps the default.
 */
function qqWatchBackfillPages(): number {
  const raw = process.env.QQ_WATCH_BACKFILL_PAGES;
  if (raw === undefined || raw.trim() === '') return QQ_WATCH_BACKFILL_PAGES_DEFAULT;
  const value = Number(raw);
  if (!Number.isFinite(value)) return QQ_WATCH_BACKFILL_PAGES_DEFAULT;
  return Math.min(QQ_WATCH_BACKFILL_PAGES_MAX, Math.max(0, Math.trunc(value)));
}

function scanErrorSummary(error: unknown): string {
  const code = (error as { code?: string } | null)?.code;
  if (typeof code === 'string' && code !== '') return `错误码 ${code}`;
  return '暂时不可用';
}

async function scanSafely(
  subscriptionId: number,
  options: ScanOptions = {},
): Promise<{ scan: ManualScanResult | null; error: string | null }> {
  try {
    // task-12: read the newest page here. The source cursor belongs to the
    // scheduled old-history sweep and may already point *older* than the messages
    // bind just matched; reusing it would leave the subscription with 0 tasks.
    // A first-creation catch-up is in progress: only confirm the head here (no
    // backfill pages), the scheduler ticks sweep the older history in batches.
    const firstCatchUp = getBackfillPages(subscriptionId) === 0;
    const seed = options.seedMessages ?? [];
    const scan = await scanSubscriptionNow(subscriptionId, {
      queueMissing: options.queueMissing ?? true,
      fromLatest: true,
      backfillPages: options.backfillPages ?? (firstCatchUp ? qqWatchBackfillPages() : 1),
      // Search hits seed this scan: they are ingested and queued immediately,
      // and the 100-page catch-up is skipped (slice 4).
      ...(seed.length > 0 ? { seedMessages: seed } : {}),
    });
    return { scan, error: null };
  } catch (error) {
    return { scan: null, error: scanErrorSummary(error) };
  }
}

/* ------------------------------------------------------------ no-match text */

/**
 * No-resource reply. ADR 0004: a watch that finds 0 resources must not create a
 * drama/subscription/task, so the wording says "没找到" instead of "已经记下".
 */
function buildNoMatchLines(
  title: string,
  scannedCount: number,
  failedCount: number,
  movieHintCount: number,
): string[] {
  const lines: string[] = [];
  if (scannedCount > 0) {
    lines.push(
      `没找到《${title}》。我看了现有的 ${scannedCount} 个频道，暂时没找到它；可能是频道还没收录，或剧名不太一样，补充频道后再发「想看 ${title}」试试。`,
    );
  } else {
    lines.push(
      `没找到《${title}》：还没有可用的频道。请先在网页端「来源管理」添加频道，然后再发「想看 ${title}」。`,
    );
  }
  if (failedCount > 0) {
    lines.push(`其中 ${failedCount} 个频道暂时打不开，稍后我会再试。`);
  }
  if (movieHintCount > 0) {
    lines.push(
      `另外发现有 ${movieHintCount} 个没有集号的电影文件。如果《${title}》是电影，请在网页端把它的类型改成「电影」后再发一次。`,
    );
  }
  return lines;
}

/* ------------------------------------------------ bot-fallback text (ADR-0008) */

/**
 * Zero-hit + bot match. The sentence states where it was found so the group can
 * tell the channel ladder and the bot index apart, then names the unit.
 */
function buildBotStartedLine(
  outcome: Extract<BotFallbackOutcome, { kind: 'started' }>,
): string {
  return outcome.duplicate
    ? `频道里没找到《${outcome.title}》，机器人索引里有，第 ${outcome.episode} 集已在下载队列里。`
    : `频道里没找到《${outcome.title}》，机器人索引里有，已开始下载第 ${outcome.episode} 集。`;
}

/**
 * Ambiguity line. R3 之后 `ambiguous` 也可能只有一个候选（近失配：包含成立但没过
 * 确定性命据），所以「多个」只在真有多个标题时说；单条用「有相近结果（X）」。
 */
function buildAmbiguousLine(titles: readonly string[]): string {
  const head = titles.length > 1 ? '机器人里有多个相近结果' : '机器人里有相近结果';
  if (titles.length === 0) return `${head}，请回复更完整的片名。`;
  return `${head}（${titles.join(' / ')}），请回复更完整的片名。`;
}

/**
 * One line appended to the unchanged channel-side zero-hit reply (design §2).
 * `null` when the fallback did not run at all (switch off), so a disabled
 * fallback keeps the historic reply byte-identical. Adapter messages, error
 * codes and tokens never reach the group.
 */
function buildBotFallbackNote(title: string, outcome: BotFallbackOutcome | null): string | null {
  if (outcome === null) return null;
  switch (outcome.kind) {
    case 'no_result':
      return `机器人里也没找到《${title}》。`;
    case 'ambiguous':
      return buildAmbiguousLine(outcome.titles);
    case 'subscription_required':
      return '机器人能搜到，但需要先在 Telegram 订阅它要求的两个频道。';
    case 'not_connected':
      return 'Telegram 未连接，暂时无法用机器人兜底。';
    case 'cooldown':
      return `刚查过《${title}》，请稍后再试。`;
    case 'busy':
      return '当前有下载/扫描在跑，稍后再试。';
    case 'queued':
      // 排队分支有自己的 outcome/回复（`bot_queued`），不会走到这里。
      return null;
    case 'failed':
      // 内部 message 只进 events（ADR-0008），群里永远是这句。
      return '机器人查询失败，稍后再试。';
    case 'started':
      // 已由 buildBotStartedLine 回复，调用方不会走到这里。
      return null;
  }
}

/**
 * Run the zero-hit fallback at most once. Two gates, in this order (ADR-0008 G1):
 *  1. the plan itself must allow it (`选 N` / source choice / existing-drama
 *     continue never do);
 *  2. the settings switch must not be off (absent = on, design §3).
 * An injected/real failure is downgraded to `failed` so a bot problem can never
 * break the watch flow or write anything.
 */
async function runBotFallback(
  ctx: WatchExecutionContext,
  deps: ResolvedExecuteDeps,
  plan: Extract<WatchPlan, { kind: 'no_match' | 'no_sources' }>,
): Promise<BotFallbackOutcome | null> {
  if (plan.allowBotFallback !== true) return null;
  if (ctx.settings.qqWatchBotFallbackEnabled === false) return null;
  const groupOpenId = ctx.groupOpenId ?? ctx.replyContext?.groupOpenId;
  try {
    return await deps.botFallback({
      title: plan.title,
      ...(groupOpenId === undefined ? {} : { groupOpenId }),
    });
  } catch {
    // G4（Lead 接受）：模块自身异常不写事件，只降级成群可见的 failed。
    return { kind: 'failed', message: 'bot fallback threw' };
  }
}

/* ------------------------------------------------ coverage-first auto-pick */

/**
 * A near-tie bind (`ambiguous`) is no longer a question: `bind.candidates` is
 * already ordered by matched episodes desc → quality desc → source id asc
 * (`resultFromCandidates`), which is the user-confirmed "coverage first" rule.
 * Promote the first hit to a regular `bound` result; `candidates` keeps the
 * full ordered list for the audit trail.
 */
function autoPickSource(bind: BindResult): BindResult {
  const top = bind.candidates[0];
  if (bind.status !== 'ambiguous' || top === undefined) return bind;
  return {
    ...bind,
    status: 'bound',
    sourceId: top.sourceId,
    sourceTitle: top.sourceTitle,
    matchedEpisodes: top.matchedEpisodes,
    matched: top.matched,
    sizeBlocked: top.sizeBlocked,
    sizeBlockedMessages: top.sizeBlockedMessages,
    bestQuality: top.bestQuality,
    qualityFallback: top.qualityFallback,
    matchedMessages: top.matchedMessages,
    matchedKeywords: top.matchedKeywords,
    search: top.search,
    usedFallbackScan: top.usedFallbackScan,
    candidates: bind.candidates,
  };
}

/* ------------------------------------------------- size-floor questions */

/** Source offering the most below-floor episodes (ties keep the earlier source). */
function pickSizeBlockedCandidate(bind: BindResult): BindCandidate | null {
  let best: BindCandidate | null = null;
  for (const candidate of bind.candidates) {
    if (candidate.sizeBlocked.length === 0) continue;
    if (best === null || candidate.sizeBlocked.length > best.sizeBlocked.length) {
      best = candidate;
    }
  }
  return best;
}

function megabytesLabel(bytes: number): number {
  return Math.max(1, Math.round(bytes / (1024 * 1024)));
}

function buildSizeFloorPrompt(
  title: string,
  episodes: SizeBlockedMatch[],
  sizeFloorBytes: number,
): string {
  const sizes = episodes
    .map((episode) => episode.sizeBytes)
    .filter((size) => Number.isFinite(size) && size > 0);
  const minMb = megabytesLabel(sizes.length > 0 ? Math.min(...sizes) : 0);
  const maxMb = megabytesLabel(sizes.length > 0 ? Math.max(...sizes) : 0);
  const floorMb = megabytesLabel(sizeFloorBytes);
  return `《${title}》找到了 ${episodes.length} 集，但每集约 ${minMb}–${maxMb} MB，低于当前 ${floorMb}MB 下载下限。接受这些小文件并开始下载吗？回复「接受」或「取消」。`;
}

/** Plain JSON copy of the discovery messages (no adapter objects/functions). */
function serializeSizeBlockedMessages(messages: WebMessage[]): WebMessage[] {
  const seen = new Set<string>();
  const result: WebMessage[] = [];
  for (const message of messages) {
    if (typeof message?.messageKey !== 'string' || seen.has(message.messageKey)) continue;
    seen.add(message.messageKey);
    result.push({
      messageKey: message.messageKey,
      link: message.link ?? null,
      text: String(message.text ?? ''),
      postedAt: String(message.postedAt ?? ''),
      attachments: (message.attachments ?? []).map((attachment) => ({
        attachmentKey: String(attachment.attachmentKey ?? ''),
        fileName: String(attachment.fileName ?? ''),
        sizeBytes:
          typeof attachment.sizeBytes === 'number' && Number.isFinite(attachment.sizeBytes)
            ? attachment.sizeBytes
            : null,
        mimeType: attachment.mimeType ?? null,
      })),
    });
    if (result.length >= MAX_SIZE_ACCEPT_MESSAGES) break;
  }
  return result;
}

/* ------------------------------------------------------------ plan: decide */

export interface WatchPlanDeps {
  /** Discovery (default `bindSourceForDrama`). */
  bind?: (input: BindInput) => Promise<BindResult>;
  /** Existing-drama lookup (default `getDramaById`). */
  getDrama?: (dramaId: number) => DramaDTO;
  /** `dramas.media_type` reader (default `readDramaMediaType`). */
  readMediaType?: (dramaId: number) => DramaMediaType;
  /** Extra per-drama title exclusion list (default `otherDramaTitles`). */
  otherDramaTitles?: (excludeId: number) => string[];
  /** Movie-only explanation scan for an explicit-tv drama. */
  scanMovieHints?: (input: BindInput) => Promise<MovieResourceHint[]>;
}

export interface WatchPlanInput {
  /** New-title watch. Ignored when `dramaId` is set. */
  title?: string;
  /** Existing drama without a subscription. */
  dramaId?: number;
  /**
   * The drama's stored subscription (read by the caller). When present the
   * decision is `resume`: no bind, no coverage scan, no ladder — the plan only
   * carries the subscription the execution must re-enable and re-scan.
   */
  existing?: WatchSubscription;
  /**
   * Whether the zero-hit branches of THIS plan may ask the bot index (ADR-0008).
   * Default `false`; only the workflow's fresh `想看 X` entry point sets it, so a
   * `选 N` / source-choice / existing-drama continue can never trigger a fallback
   * even when it ends in `no_match` / `no_sources`.
   */
  allowBotFallback?: boolean;
  settings: WatchSettings;
  deps?: WatchPlanDeps;
}

interface DecideContext {
  title: string;
  dramaId: number | null;
  mediaType: DramaMediaType;
  bindInput: BindInput;
  deps: WatchPlanDeps;
}

/**
 * Decide what a watch command should do. Read-only: the only DB access is the
 * existing-drama lookup / media-type read (or the injected equivalents), so a
 * zero-hit plan cannot create a drama, subscription or task. An `existing`
 * subscription short-circuits everything: a resume plan writes nothing at all.
 */
export async function planWatch(input: WatchPlanInput): Promise<WatchPlan> {
  const deps = input.deps ?? {};
  const bindFn = deps.bind ?? bindSourceForDrama;
  const allowBotFallback = input.allowBotFallback === true;

  if (input.existing !== undefined) {
    const resumeId = input.dramaId ?? input.existing.dramaId;
    if (typeof resumeId === 'number') {
      return { kind: 'resume', dramaId: resumeId, subscription: input.existing };
    }
    // No drama id anywhere: fall through to the ladder (the caller's bug, but
    // never a reason to invent a drama id).
  }

  if (typeof input.dramaId === 'number') {

    const drama = (deps.getDrama ?? getDramaById)(input.dramaId);
    const mediaType = (deps.readMediaType ?? readDramaMediaType)(drama.id);
    const titles = (deps.otherDramaTitles ?? otherDramaTitles)(drama.id);
    const bindInput = bindInputForDrama(drama, mediaType, input.settings, titles);
    const bind = await bindFn(bindInput);
    return decide(
      bind,
      { title: drama.title, dramaId: drama.id, mediaType, bindInput, deps },
      allowBotFallback,
    );
  }

  const title = String(input.title ?? '').trim();
  const bindInput = bindInputForNewTitle(title, 'unknown', input.settings);
  const bind = await bindFn(bindInput);
  return decide(
    bind,
    { title, dramaId: null, mediaType: 'unknown', bindInput, deps },
    allowBotFallback,
  );
}

async function decide(
  bind: BindResult,
  context: DecideContext,
  allowBotFallback: boolean,
): Promise<WatchPlan> {
  // ADR 0004: no configured source is a zero-hit outcome — nothing is written.
  if (bind.status === 'no_sources') {
    return {
      kind: 'no_sources',
      title: context.title,
      allowBotFallback,
      reply: buildNoMatchLines(context.title, 0, 0, 0),
    };
  }
  // Only below-floor matches: ask instead of saying "not found", and create no
  // drama/subscription until the user accepts. A matched candidate always wins
  // — that source is auto-picked without asking.
  if (bind.matchedEpisodes === 0) {
    const candidate = pickSizeBlockedCandidate(bind);
    if (candidate !== null) {
      return {
        kind: 'ask_size',
        title: context.title,
        dramaId: context.dramaId,
        candidate,
      };
    }
  }
  if (bind.status === 'no_match' || bind.candidates.length === 0) {
    const failedCount = bind.candidates.filter(
      (candidate) => typeof candidate.scanError === 'string' && candidate.scanError !== '',
    ).length;
    let movieHintCount = bind.movieHints.reduce((sum, hint) => sum + hint.count, 0);
    // The `unknown` path already scanned movie rules inside bind(); an
    // explicitly-tv existing drama gets one extra scan for the explanation.
    if (context.dramaId !== null && bind.movieHints.length === 0 && context.mediaType === 'tv') {
      const scanHints = context.deps.scanMovieHints ?? scanMovieResourceHints;
      const hints = await scanHints(context.bindInput).catch((): MovieResourceHint[] => []);
      movieHintCount = hints.reduce((sum, hint) => sum + hint.count, 0);
    }
    const lines = buildNoMatchLines(
      context.title,
      bind.candidates.length,
      failedCount,
      movieHintCount,
    );
    return { kind: 'no_match', title: context.title, allowBotFallback, reply: lines };
  }

  // Hits exist: the only remaining outcome is a subscription. Near-tie lists are
  // resolved here (coverage first) so `ambiguous` never escapes as a state.
  const autoPick =
    bind.status === 'ambiguous' ? { consideredSources: bind.candidates.length } : null;
  return {
    kind: 'subscribe',
    dramaId: context.dramaId,
    title: context.title,
    bind: autoPickSource(bind),
    origin: { kind: 'discovery', autoPick },
  };
}

/**
 * An accepted size-floor question as a `subscribe` plan. Pure: nothing is read
 * or written. `dramaId` is the drama the question belonged to, or `null` when it
 * was asked before the drama existed — the execution then creates it exactly as
 * the watch ladder does. `origin` carries the discovery messages to re-ingest
 * and says the floor is bypassed with no quality preference to re-evaluate.
 */
export function acceptedSizePlan(q: SizeAcceptArgs, dramaId: number | null): WatchPlan {
  const bind: BindResult = {
    status: 'bound',
    sourceId: q.sourceId,
    sourceTitle: q.sourceTitle,
    matchedEpisodes: 0,
    matched: [],
    sizeBlocked: q.episodes.map((episode) => ({ ...episode })),
    sizeBlockedMessages: q.messages.map((message) => ({ ...message })),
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
  };
  return {
    kind: 'subscribe',
    dramaId,
    title: q.title,
    bind,
    origin: {
      kind: 'accepted_size',
      messages: q.messages.map((message) => ({ ...message })),
    },
  };
}

/**
 * An explicit source choice (`选 N` on a legacy source question) as a
 * `subscribe` plan. `origin: 'chosen_source'` records the policy: this path never
 * infers nor rewrites the drama's media type.
 */
export function sourceChoicePlan(dramaId: number, title: string, bind: BindResult): WatchPlan {
  return {
    kind: 'subscribe',
    dramaId,
    title,
    bind,
    origin: { kind: 'chosen_source' },
  };
}

/**
 * Discovery for an explicit source choice: bind exactly the chosen source (no
 * default-source preference, the drama's own media type, the same title
 * exclusions the ladder uses). Read-only; the result becomes `sourceChoicePlan`.
 */
export async function bindChosenSource(
  drama: WatchDrama,
  settings: WatchSettings,
  sourceId: number,
): Promise<BindResult> {
  return bindToSource(
    {
      dramaTitle: drama.title,
      aliases: drama.aliases,
      totalEpisodes: drama.totalEpisodes,
      defaultSourceId: null,
      preferredQuality: settings.qqDefaultQuality as Quality,
      otherDramaTitles: otherDramaTitles(drama.id),
      mediaType: readDramaMediaType(drama.id),
    },
    sourceId,
  );
}

/* --------------------------------------------------------- plan: execute */

/** Command columns the execution owns (applied through the caller's writer). */
export interface WatchCommandPatch {
  /** Command kind (the `accept` answer owns its own kind). */
  command?: string;
  state?: string;
  error?: string | null;
  dramaId?: number | null;
  subscriptionId?: number | null;
  taskIds?: number[];
  factsJson?: string;
  /**
   * The pending question itself. Carried by the patch (never written directly)
   * so the question's scalars/child rows and the command state land in one
   * transaction.
   */
  pending?: PendingQuestion | null;
  /** Pending answer bookkeeping (`accept`), independent of `pending`. */
  pendingAction?: string | null;
}

export interface WatchSubscription {
  id: number;
  sourceId: number;
  include: string[];
  exclude: string[];
  qualityPref: Quality | null;
  startEpisode: number | null;
  scheduleIntervalSeconds: number;
  timezone: string;
  enabled: boolean;
  allowSmallFiles: boolean;
  /** Set when the value came from the catalog (`SubscriptionDTO`). */
  dramaId?: number;
}

type ScanRunner = (
  subscriptionId: number,
  options: ScanOptions,
) => Promise<{ scan: ManualScanResult | null; error: string | null }>;

/** The coverage facts a watch reply may mention (a structural `CoverageDTO`). */
export type WatchCoverage = Pick<
  CoverageDTO,
  | 'have'
  | 'totalKnown'
  | 'missingTotal'
  | 'downloadableMissingCount'
  | 'mode'
  | 'missingDates'
  | 'archivedDates'
>;

/** Latest download task of a drama, as the resume reply needs it. */
export interface DramaTaskSummary {
  id: number;
  state: string;
  progress_bytes: number;
  total_bytes: number | null;
  error_code: string | null;
  target_quality: string | null;
  archive_phase: string | null;
  archive_progress_bytes: number;
  archive_total_bytes: number | null;
}

/** Composed user-facing reply (LLM wording, deterministic template fallback). */
export interface WatchReplyComposition {
  text: string;
  source: 'llm' | 'template';
}

export interface WatchExecuteDeps {
  bind?: (input: BindInput) => Promise<BindResult>;
  /** One explicit source (resume search seed / source choice). */
  bindSource?: (input: BindInput, sourceId: number) => Promise<BindResult>;
  getDrama?: (dramaId: number) => DramaDTO;
  createDrama?: (title: string) => DramaDTO;
  refreshMetadata?: (dramaId: number) => Promise<void>;
  readMediaType?: (dramaId: number) => DramaMediaType;
  backfillMediaType?: (
    dramaId: number,
    inferred: 'tv' | 'variety' | 'movie',
    bind: BindResult,
  ) => boolean;
  persistAliases?: (drama: DramaDTO, bind: BindResult) => DramaDTO;
  saveSubscription?: (dramaId: number, input: SubscriptionInput) => WatchSubscription;
  seedBackfill?: (subscriptionId: number, cursor: string | null) => void;
  /** Re-ingests an accepted size question's discovery messages. */
  seedDiscovered?: (subscriptionId: number, messages: WebMessage[]) => void;
  scan?: ScanRunner;
  candidateStats?: (subscriptionId: number) => { matched: number; needsReview: number };
  requestScan?: (subscriptionId: number) => void;
  countArchived?: (dramaId: number) => number;
  varietyFormat?: (dramaId: number) => 'episode' | 'date' | null;
  coverage?: (dramaId: number) => WatchCoverage;
  deleteCandidates?: (subscriptionId: number) => void;
  minDownloadSize?: () => number;
  /** Pages the first-creation catch-up still has to read (resume ladder). */
  initialCatchupRemaining?: (subscriptionId: number) => number;
  latestTask?: (dramaId: number) => DramaTaskSummary | null;
  /** Re-uses a failed/cancelled task (budgets reset). */
  retryTask?: (taskId: number) => { ok: boolean };
  /**
   * Zero-hit bot fallback (design §0). Defaults to
   * `services/qq/bot-fallback.botFallbackDownload`; tests inject a fake so the
   * watch flow never talks to a real bot.
   */
  botFallback?: (input: { title: string; groupOpenId?: string }) => Promise<BotFallbackOutcome>;
  /** Wording only: the LLM may rephrase, never re-decide (contract §5.4). */
  composeReply?: (input: {
    text: string;
    groupOpenId?: string;
    facts: QqReplyFacts;
  }) => Promise<WatchReplyComposition>;
}

export interface WatchExecutionContext {
  commandId: number;
  settings: WatchSettings;
  /** Command writer owned by the workflow (state/pending/facts/task ids). */
  updateCommand: (patch: WatchCommandPatch) => void;
  /**
   * Writer of the command that owns the pending question (size acceptance).
   * Omitted only when the execution has no earlier command to book.
   */
  updatePendingCommand?: (patch: WatchCommandPatch) => void;
  /** QQ group the command came from (bot-fallback cooldown key). */
  groupOpenId?: string;
  /** Original message context for reply wording (LLM prompt only). */
  replyContext?: { text: string; groupOpenId?: string };
  deps?: WatchExecuteDeps;
}

/**
 * What the caller still has to do: send `reply` (nothing else).
 *
 * One branch per decision, each carrying only its own data: the execution can no
 * longer report a `subscribe` plan as `no_match` with a drama id that a real
 * `no_match` never has — the rebind failure has its own `reason`.
 */
export type WatchOutcome =
  | { kind: 'subscribed'; dramaId: number; subscriptionId: number; reply: string[] }
  | {
      kind: 'asked_size';
      /** The size-floor candidate: the source offering the below-floor episodes. */
      sourceId: number;
      title: string;
      reply: string[];
    }
  | {
      kind: 'no_match';
      /** `bind`: the plan proved 0 hits and wrote nothing. `rebind`: a `subscribe`
       *  plan could not produce a subscription (the drama exists, nothing was
       *  subscribed). */
      reason: 'bind' | 'rebind';
      /** Real drama id for `rebind`; `bind` created nothing (ADR-0004). */
      dramaId: number | null;
      reply: string[];
    }
  | { kind: 'no_source'; reply: string[] }
  | {
      /**
       * The zero-hit branches found a deterministic bot match and a task was
       * created (`duplicate` = the episode already had one). The command is
       * booked `done` with the bot subscription/task, so the group sees one
       * plain sentence and the web UI shows a real task.
       */
      kind: 'bot_started';
      dramaId: number;
      episode: number;
      taskId: number;
      duplicate: boolean;
      reply: string[];
    }
  | {
      /**
       * 机器人会话正忙，请求已入队（feat-12-05-bot-fallback-queue design §4）。
       * 命令直接记 `done`：没有可归属的剧/任务，后续结果由 worker 主动发回群。
       */
      kind: 'bot_queued';
      /** 该群当前的排队条数（含这条）。 */
      pending: number;
      reply: string[];
    }
  | {
      kind: 'resumed';
      /** The resume ladder outcome; the caller never re-derives it. */
      action: QqReplyActionTaken;
      reply: string[];
    };

interface ResolvedExecuteDeps {
  bind: (input: BindInput) => Promise<BindResult>;
  bindSource: (input: BindInput, sourceId: number) => Promise<BindResult>;
  getDrama: (dramaId: number) => DramaDTO;
  createDrama: (title: string) => DramaDTO;
  refreshMetadata: (dramaId: number) => Promise<void>;
  readMediaType: (dramaId: number) => DramaMediaType;
  backfillMediaType: (
    dramaId: number,
    inferred: 'tv' | 'variety' | 'movie',
    bind: BindResult,
  ) => boolean;
  persistAliases: (drama: DramaDTO, bind: BindResult) => DramaDTO;
  saveSubscription: (dramaId: number, input: SubscriptionInput) => WatchSubscription;
  seedBackfill: (subscriptionId: number, cursor: string | null) => void;
  seedDiscovered: (subscriptionId: number, messages: WebMessage[]) => void;
  scan: ScanRunner;
  candidateStats: (subscriptionId: number) => { matched: number; needsReview: number };
  requestScan: (subscriptionId: number) => void;
  countArchived: (dramaId: number) => number;
  varietyFormat: (dramaId: number) => 'episode' | 'date' | null;
  coverage: (dramaId: number) => WatchCoverage;
  deleteCandidates: (subscriptionId: number) => void;
  minDownloadSize: () => number;
  initialCatchupRemaining: (subscriptionId: number) => number;
  latestTask: (dramaId: number) => DramaTaskSummary | null;
  retryTask: (taskId: number) => { ok: boolean };
  botFallback: (input: { title: string; groupOpenId?: string }) => Promise<BotFallbackOutcome>;
  composeReply: (input: {
    text: string;
    groupOpenId?: string;
    facts: QqReplyFacts;
  }) => Promise<WatchReplyComposition>;
}


async function refreshNewDramaMetadata(dramaId: number): Promise<void> {
  await waitForMetadataBeforeBind(enqueueMetadataForNewDrama(dramaId));
}

function resolveExecuteDeps(
  deps: WatchExecuteDeps = {},
  commandId?: number,
): ResolvedExecuteDeps {
  return {
    bind: deps.bind ?? bindSourceForDrama,
    bindSource: deps.bindSource ?? bindToSource,
    getDrama: deps.getDrama ?? getDramaById,
    createDrama: deps.createDrama ?? ((title: string) => createDramaForTitle(title, 'QQ 群')),
    refreshMetadata: deps.refreshMetadata ?? refreshNewDramaMetadata,
    readMediaType: deps.readMediaType ?? readDramaMediaType,
    backfillMediaType: deps.backfillMediaType ?? backfillInferredMediaType,
    persistAliases: deps.persistAliases ?? persistSearchAliases,
    saveSubscription: deps.saveSubscription ?? saveSubscription,
    seedBackfill: deps.seedBackfill ?? seedSubscriptionBackfill,
    seedDiscovered:
      deps.seedDiscovered ??
      ((subscriptionId: number, messages: WebMessage[]) => {
        seedDiscoveredMessages(subscriptionId, messages, { queueMissing: true });
      }),
    scan: deps.scan ?? scanSafely,
    candidateStats: deps.candidateStats ?? candidateStats,
    requestScan: deps.requestScan ?? requestImmediateScan,
    countArchived: deps.countArchived ?? countArchivedMedia,
    varietyFormat: deps.varietyFormat ?? resolveDramaVarietyFormat,
    coverage: deps.coverage ?? ((dramaId: number) => computeDramaCoverage(dramaId)),
    deleteCandidates:
      deps.deleteCandidates ??
      ((subscriptionId: number) => {
        run('DELETE FROM candidates WHERE subscription_id = ?', subscriptionId);
      }),
    minDownloadSize: deps.minDownloadSize ?? minDownloadSizeBytes,
    initialCatchupRemaining: deps.initialCatchupRemaining ?? getInitialCatchupRemaining,
    latestTask: deps.latestTask ?? latestDramaTask,
    retryTask: deps.retryTask ?? retryTask,
    botFallback:
      deps.botFallback ??
      ((input) =>
        botFallbackDownload({
          ...input,
          // 排队的主动回执要挂到原命令的审计行上；注入的 fake 不接收这个字段，
          // 保持既有测试对调用参数的逐字断言（112）。
          ...(commandId === undefined ? {} : { commandId }),
        })),
    composeReply: deps.composeReply ?? composeQqUserReply,
  };
}

interface CandidateStats {
  matched: number;
  needsReview: number;
}

function candidateStats(subscriptionId: number): CandidateStats {
  const matched = get<{ n: number }>(
    "SELECT COUNT(DISTINCT COALESCE(season_number, 1) || 'x' || episode_number) AS n FROM candidates WHERE subscription_id = ? AND verdict = 'matched' AND episode_number IS NOT NULL",
    subscriptionId,
  );
  const needsReview = get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM candidates WHERE subscription_id = ? AND verdict = 'needs_review'",
    subscriptionId,
  );
  return {
    matched: Number(matched?.n ?? 0),
    needsReview: Number(needsReview?.n ?? 0),
  };
}

function subscriptionInputFrom(
  sub: WatchSubscription,
  overrides: Partial<WatchSubscription> = {},
): SubscriptionInput {
  return {
    sourceId: overrides.sourceId ?? sub.sourceId,
    include: overrides.include ?? sub.include,
    exclude: overrides.exclude ?? sub.exclude,
    qualityPref:
      overrides.qualityPref !== undefined ? overrides.qualityPref : sub.qualityPref,
    startEpisode: overrides.startEpisode !== undefined ? overrides.startEpisode : sub.startEpisode,
    scheduleIntervalSeconds:
      overrides.scheduleIntervalSeconds ?? sub.scheduleIntervalSeconds,
    timezone: overrides.timezone ?? sub.timezone,
    enabled: overrides.enabled ?? sub.enabled,
    allowSmallFiles: overrides.allowSmallFiles ?? sub.allowSmallFiles,
  };
}

/** Execute exactly one plan. All writes live here; the outcome is returned. */
export async function executeWatchPlan(
  ctx: WatchExecutionContext,
  plan: WatchPlan,
): Promise<WatchOutcome> {
  const deps = resolveExecuteDeps(ctx.deps, ctx.commandId);

  switch (plan.kind) {
    case 'no_sources':
    case 'no_match': {
      // ADR-0004 branches: the only place the bot index is consulted (ADR-0008),
      // once, before the zero-hit bookkeeping. A deterministic match is a real
      // write; everything else keeps the channel-side outcome and reply.
      const fallback = await runBotFallback(ctx, deps, plan);
      if (fallback !== null && fallback.kind === 'queued') {
        // design §4：排队没有业务行可记账，命令直接 done；群里先回「已排队」，
        // 结果由下载 worker 的空闲 tick 主动发回。
        ctx.updateCommand({ state: 'done', error: null });
        return {
          kind: 'bot_queued',
          pending: fallback.pending,
          reply: [
            ...plan.reply,
            `当前机器人会话正忙，《${plan.title}》已排队，等空档自动查并回复。`,
          ],
        };
      }
      if (fallback !== null && fallback.kind === 'started') {
        ctx.updateCommand({
          state: 'done',
          error: null,
          dramaId: fallback.dramaId,
          subscriptionId: fallback.subscriptionId,
          taskIds: [fallback.taskId],
        });
        return {
          kind: 'bot_started',
          dramaId: fallback.dramaId,
          episode: fallback.episode,
          taskId: fallback.taskId,
          duplicate: fallback.duplicate,
          reply: [buildBotStartedLine(fallback)],
        };
      }
      const note = buildBotFallbackNote(plan.title, fallback);
      const reply = note === null ? plan.reply : [...plan.reply, note];
      if (plan.kind === 'no_sources') {
        ctx.updateCommand({ state: 'no_source', error: 'no_sources' });
        return { kind: 'no_source', reply };
      }
      ctx.updateCommand({ state: 'no_match', error: 'no_match' });
      return { kind: 'no_match', reason: 'bind', dramaId: null, reply };
    }

    case 'ask_size': {
      const candidate = plan.candidate;
      // One floor read: the question row and the prompt text can never disagree.
      const floorBytes = deps.minDownloadSize();
      const pending: SizeAcceptArgs = {
        kind: 'size_accept',
        title: plan.title,
        sourceId: candidate.sourceId,
        sourceTitle: candidate.sourceTitle,
        sizeFloorBytes: floorBytes,
        dramaId: plan.dramaId,
        episodes: candidate.sizeBlocked.map((episode) => ({ ...episode })),
        messages: serializeSizeBlockedMessages(candidate.sizeBlockedMessages),
      };
      // The question and the command state travel in ONE patch: the caller's
      // writer persists the pending scalars/child rows and the state inside the
      // same transaction (the old flow committed the question, then the state).
      ctx.updateCommand({
        state: 'awaiting_size_accept',
        ...(plan.dramaId === null ? {} : { dramaId: plan.dramaId }),
        pending,
      });
      return {
        kind: 'asked_size',
        title: plan.title,
        sourceId: candidate.sourceId,
        reply: [buildSizeFloorPrompt(plan.title, candidate.sizeBlocked, floorBytes)],
      };
    }

    case 'resume':
      return executeResume(ctx, plan, deps);

    case 'subscribe':
      return executeSubscribe(ctx, plan, deps);
  }
}

async function executeSubscribe(
  ctx: WatchExecutionContext,
  plan: Extract<WatchPlan, { kind: 'subscribe' }>,
  deps: ResolvedExecuteDeps,
): Promise<WatchOutcome> {
  const origin = plan.origin;
  let bind = plan.bind;
  let drama: DramaDTO;

  if (plan.dramaId === null) {
    // ADR 0004: creating the drama is only reachable from a plan that already
    // proved hits exist, so a zero-hit watch never gets here.
    drama = deps.createDrama(plan.title);
    ctx.updateCommand({ dramaId: drama.id });
    await deps.refreshMetadata(drama.id);

    if (origin.kind === 'accepted_size') {
      // The size question came from a new title: the question row learns the
      // drama id (the old answer flow wrote it right after creating the drama).
      ctx.updatePendingCommand?.({ dramaId: drama.id });
      return runAcceptedSize(ctx, deps, plan, origin.messages, drama);
    }

    // A metadata-classified media type may require one more bind with that rule
    // set (unknown probe inferred a different kind).
    const metadataType = deps.readMediaType(drama.id);
    const hitType = bindMediaType(bind);
    if (metadataType !== 'unknown' && hitType !== 'unknown' && metadataType !== hitType) {
      bind = await deps.bind(bindInputForNewTitle(drama.title, metadataType, ctx.settings));
      if (bind.status === 'no_match' || bind.status === 'no_sources') {
        const failedCount = bind.candidates.filter(
          (candidate) => typeof candidate.scanError === 'string' && candidate.scanError !== '',
        ).length;
        const lines = buildNoMatchLines(drama.title, bind.candidates.length, failedCount, 0);
        ctx.updateCommand({ state: 'no_match', error: 'no_match' });
        // The plan said subscribe, the execution ended as no_match: say so, and
        // say which failure it was.
        return { kind: 'no_match', reason: 'rebind', dramaId: drama.id, reply: lines };
      }
    }
  } else {
    drama = deps.getDrama(plan.dramaId);
    if (origin.kind === 'accepted_size') {
      return runAcceptedSize(ctx, deps, plan, origin.messages, drama);
    }
  }

  // task-11: `unknown` dramas may have been recognized as tv/variety/movie from
  // the scanned resources. Persist it with a CAS update (never overrides a
  // user-set type) and keep using this very bind result for the subscription.
  // Only the discovery plan may do this: a chosen source never rewrote
  // media_type, and an accepted size question short-circuits above.
  const mediaType = deps.readMediaType(drama.id);
  const inferred =
    origin.kind === 'discovery' && bind.inferredMediaType !== null && mediaType === 'unknown'
      ? bind.inferredMediaType
      : null;
  const inferredApplied =
    inferred !== null ? deps.backfillMediaType(drama.id, inferred, bind) : false;

  return runSubscription(ctx, deps, {
    dramaId: drama.id,
    bind,
    seed: seedMessagesFromBind(bind),
    inferredMediaType: inferredApplied ? inferred : null,
    autoPick: origin.kind === 'discovery' ? origin.autoPick : null,
  });
}

interface SubscribeRun {
  dramaId: number;
  bind: BindResult;
  seed: WebMessage[];
  inferredMediaType: 'tv' | 'variety' | 'movie' | null;
  autoPick: { consideredSources: number } | null;
}

/**
 * Create/refresh the subscription and the first scan, then build the reply. This
 * is the former `startSubscriptionForSource` body, unchanged apart from being
 * driven by a `subscribe` plan and returning the reply instead of sending it.
 */
async function runSubscription(
  ctx: WatchExecutionContext,
  deps: ResolvedExecuteDeps,
  run: SubscribeRun,
): Promise<WatchOutcome> {
  const settings = ctx.settings;
  let drama = deps.getDrama(run.dramaId);
  const bind = run.bind;
  if (bind.status !== 'bound' || typeof bind.sourceId !== 'number') {
    // ADR 0004: no matched resources means no subscription. A `subscribe` plan
    // that ends here is a rebind failure, not the zero-hit plan outcome.
    ctx.updateCommand({ state: 'no_match', error: 'no_match' });
    return {
      kind: 'no_match',
      reason: 'rebind',
      dramaId: drama.id,
      reply: [`没找到《${drama.title}》可以下载的资源，暂时不建追剧。`],
    };
  }
  // A real search hit may only be findable through a translated/original title.
  // Persist those keywords as drama aliases *before* the subscription rule and
  // the seed scan: the scheduler's title gate reads title+aliases only, so
  // without this the seeded messages (and future translated posts) are excluded.
  drama = deps.persistAliases(drama, bind);
  const selected = bind.candidates.find((candidate) => candidate.sourceId === bind.sourceId);
  // Slice 4: the keywords that produced the search hits join the subscription
  // rule so later sweeps recognize the same posts (cap 12 to keep it bounded).
  const keywords = uniqueKeywords([
    drama.title,
    ...drama.aliases,
    ...bind.matchedKeywords,
  ]).slice(0, 12);
  let qualityPref: Quality | null =
    bind.qualityFallback || selected?.qualityFallback
      ? null
      : (settings.qqDefaultQuality as Quality);
  const subInput: SubscriptionInput = {
    sourceId: bind.sourceId as number,
    include: keywords,
    exclude: [],
    qualityPref,
    startEpisode: 1,
    scheduleIntervalSeconds: settings.schedulerIntervalSeconds,
    timezone: settings.timezone,
    enabled: true,
  };
  let sub = deps.saveSubscription(drama.id, subInput);

  // Search-first seed (slice 4): the keyword search already located the older
  // episodes, so anchor the hourly backfill at the oldest hit and ingest those
  // messages in the first scan. `runSubscription` then skips the 100-page
  // first-creation catch-up and queues every discovered gap immediately.
  const seed = run.seed;
  if (seed.length > 0) deps.seedBackfill(sub.id, oldestNumericMessageKey(seed));

  // Without a seed a new subscription may have an initial catch-up pending (up to
  // `INITIAL_CATCHUP_PAGES` older pages). Its first scan only confirms the head:
  // the scheduler sweep finds the older episodes and queues every task in one
  // batch when it ends. The scan itself queues tasks when the channel already
  // fits in the newest page (nothing older to sweep, or a search seed).
  const scanOptions: ScanOptions = {
    backfillPages: 0,
    ...(seed.length > 0 ? { seedMessages: seed } : {}),
  };
  let { scan, error } = await deps.scan(sub.id, scanOptions);
  let stats = deps.candidateStats(sub.id);
  let fallback = bind.qualityFallback || selected?.qualityFallback || false;
  const fallbackQuality = bind.bestQuality ?? selected?.bestQuality ?? null;

  // 4K produced no candidates at scan time → rescan once without a quality
  // preference and explain the downgrade (research §0 / task requirement).
  // With the catch-up pending no task exists yet, so candidate matches are what
  // proves the quality filter wrong. Movies have no episode numbers, so
  // `stats.matched` is always 0 there and they never take this path. The seed is
  // passed again: dropping the candidates would otherwise lose the old hits.
  if (
    !fallback &&
    !error &&
    deps.readMediaType(drama.id) !== 'movie' &&
    stats.matched === 0
  ) {
    qualityPref = null;
    sub = deps.saveSubscription(
      drama.id,
      subscriptionInputFrom(sub, { qualityPref: null, enabled: true }),
    );
    // Candidates were judged against the 4K rule; drop them so the rescan can
    // re-evaluate the same messages without the quality filter.
    deps.deleteCandidates(sub.id);
    const rescan = await deps.scan(sub.id, scanOptions);
    scan = rescan.scan;
    error = rescan.error;
    stats = deps.candidateStats(sub.id);
    if (stats.matched > 0) fallback = true;
  }

  // Same catch-up hand-off as the existing-subscription path: the next tick
  // continues any remaining backfill immediately.
  deps.requestScan(sub.id);

  const lines = buildSubscribeReply(deps, drama, bind, {
    scan,
    error,
    stats,
    fallback,
    fallbackQuality,
    qualityPref,
    inferredMediaType: run.inferredMediaType,
  });

  ctx.updateCommand({
    state: error ? 'scan_failed' : 'done',
    subscriptionId: sub.id,
    taskIds: scan?.taskIds ?? [],
    error: error ?? null,
    factsJson: JSON.stringify({
      sourceId: bind.sourceId,
      sourceTitle: bind.sourceTitle ?? null,
      matchedEpisodes: bind.matchedEpisodes,
      qualityPref,
      usedDefaultSource: bind.usedDefaultSource,
      qualityFallback: fallback,
      fallbackQuality,
      seedMessages: seed.length,
      skippedCatchup: scan?.skippedCatchup ?? false,
      ...(run.inferredMediaType === null ? {} : { inferredMediaType: run.inferredMediaType }),
      ...(run.autoPick === null
        ? {}
        : { autoPickedSource: true, consideredSources: run.autoPick.consideredSources }),
    }),
  });

  return {
    kind: 'subscribed',
    dramaId: drama.id,
    subscriptionId: sub.id,
    reply: lines,
  };
}

/**
 * The accepted size-floor answer. Historic behaviour, now expressed by the plan:
 * save the subscription with the floor bypassed and no quality preference,
 * re-ingest exactly the discovery messages (their episodes become tasks right
 * away), ask the scheduler for a scan and send the fixed confirmation. No 4K
 * rescan: an accepted question already dropped the quality preference, so there
 * is nothing a rescan could re-evaluate.
 */
async function runAcceptedSize(
  ctx: WatchExecutionContext,
  deps: ResolvedExecuteDeps,
  plan: Extract<WatchPlan, { kind: 'subscribe' }>,
  messages: WebMessage[],
  drama: DramaDTO,
): Promise<WatchOutcome> {
  const settings = ctx.settings;
  const sub = deps.saveSubscription(drama.id, {
    sourceId: plan.bind.sourceId as number,
    include: uniqueKeywords([drama.title, ...drama.aliases]).slice(0, 12),
    exclude: [],
    qualityPref: null,
    startEpisode: 1,
    scheduleIntervalSeconds: settings.schedulerIntervalSeconds,
    timezone: settings.timezone,
    enabled: true,
    allowSmallFiles: true,
  });
  // Re-ingest exactly what discovery found. The 100-page catch-up cannot be
  // relied on for old posts (e.g. 2024 uploads); these messages are ingested
  // under the new subscription (matcher floor disabled, quality null) and their
  // episodes are queued immediately. The scheduled catch-up still runs later for
  // other content; task idempotency keys prevent duplicates.
  if (messages.length > 0) deps.seedDiscovered(sub.id, messages);
  deps.requestScan(sub.id);

  // The question row keeps its payload and records the answer (`accept`).
  ctx.updatePendingCommand?.({
    state: 'done',
    dramaId: drama.id,
    subscriptionId: sub.id,
    pendingAction: 'accept',
  });
  ctx.updateCommand({
    command: 'accept',
    state: 'done',
    dramaId: drama.id,
    subscriptionId: sub.id,
  });
  return {
    kind: 'subscribed',
    dramaId: drama.id,
    subscriptionId: sub.id,
    reply: [`好的，已接受小文件，正在为你回补/下载《${drama.title}》…`],
  };
}

interface SubscribeReplyFacts {
  scan: ManualScanResult | null;
  error: string | null;
  stats: CandidateStats;
  fallback: boolean;
  fallbackQuality: string | null;
  qualityPref: Quality | null;
  inferredMediaType: 'tv' | 'variety' | 'movie' | null;
}

/** User-visible subscribe reply (contract §5.3: plain words, no source names). */
function buildSubscribeReply(
  deps: ResolvedExecuteDeps,
  drama: DramaDTO,
  bind: BindResult,
  facts: SubscribeReplyFacts,
): string[] {
  const { scan, error, stats, fallback, fallbackQuality, qualityPref, inferredMediaType } = facts;
  const tasksCreated = scan?.tasksCreated ?? 0;
  const catchUpRemaining = scan?.initialCatchupRemaining ?? 0;
  const effectiveQuality = fallback ? fallbackQuality : qualityPref;
  // Date-named variety counts 期 and names the units by date.
  const dateMode =
    deps.readMediaType(drama.id) === 'variety' && deps.varietyFormat(drama.id) === 'date';
  const dateLabels = dateMode ? deps.coverage(drama.id).missingDates : [];
  const lines: string[] = [];
  if (error) {
    lines.push(`《${drama.title}》找到了，但刚才检查频道时出了点问题，稍后我再试。`);
  } else if (tasksCreated > 0) {
    lines.push(
      dateMode && dateLabels.length > 0
        ? `《${drama.title}》找到了，已经开始下载 ${dateLabels.join('、')} 这 ${dateLabels.length} 期（${qualityLabel(effectiveQuality)} 画质）。`
        : `《${drama.title}》找到了，已经开始下载（${qualityLabel(effectiveQuality)} 画质）。`,
    );
    if (fallback) lines.push('没找到 4K，先用现有最清楚的版本下载。');
  } else if (catchUpRemaining > 0) {
    // First-creation sweep is still running: no task until it finishes.
    lines.push(
      dateMode
        ? `《${drama.title}》找到了，正在回补更早的期数，扫完会一次性开始下载。`
        : `《${drama.title}》找到了，正在回补更早的集数，扫完会一次性开始下载。`,
    );
  } else {
    // task-19: an empty task count must reflect reality, not "maybe already done".
    const archivedCount = deps.countArchived(drama.id);
    if (archivedCount > 0) {
      lines.push(`《${drama.title}》已经下载好了，不用再下啦。`);
    } else {
      lines.push(`《${drama.title}》还没找到可以下载的新内容，我会继续帮你留意。`);
    }
    if (fallback) lines.push('没找到 4K，先用现有最清楚的版本下载。');
  }
  // The detected kind is user-visible in plain words (no jargon, contract §5.3).
  if (inferredMediaType === 'variety') lines.push('已自动识别为综艺节目。');
  if (!error && stats.needsReview > 0) {
    lines.push(`还有 ${stats.needsReview} 条我不太确定，之后可以在网页端确认。`);
  }
  return lines;
}

/* ---------------------------------------------------------- plan: resume */

function latestDramaTask(dramaId: number): DramaTaskSummary | null {
  return (
    get<DramaTaskSummary>(
      `SELECT id, state, progress_bytes, total_bytes, error_code, target_quality,
              archive_phase, archive_progress_bytes, archive_total_bytes
         FROM download_tasks WHERE drama_id = ? ORDER BY id DESC LIMIT 1`,
      dramaId,
    ) ?? null
  );
}

/**
 * The one "already downloaded" rule of a resume (task-19): a movie is complete
 * when any usable file exists, an episodic drama only when every known aired unit
 * is archived.
 *
 * `buildSubscribeReply` asks a different question for a *new* subscription —
 * "did anything get archived at all?" (`archivedCount > 0`) — because there the
 * empty task list must not be explained as "already done" just because one
 * episode happens to be on disk. Both rules live here, next to each other, so
 * the difference is a decision instead of a coincidence.
 */
function resumeComplete(
  mediaType: DramaMediaType,
  archivedCount: number,
  coverage: WatchCoverage,
): boolean {
  return mediaType === 'movie'
    ? archivedCount > 0
    : coverage.have > 0 && coverage.totalKnown && coverage.missingTotal === 0;
}

/** Facts of a resume reply (contract §5.4): the model may only rephrase these. */
function resumeReplyFacts(
  deps: ResolvedExecuteDeps,
  drama: DramaDTO,
  subscription: WatchSubscription,
  coverage: WatchCoverage,
  latest: DramaTaskSummary | null,
  archivedCount: number,
  action: QqReplyActionTaken,
): QqReplyFacts {
  const downloadPercent =
    latest !== null && latest.progress_bytes > 0 && latest.total_bytes !== null && latest.total_bytes > 0
      ? Math.min(100, Math.round((latest.progress_bytes / latest.total_bytes) * 100))
      : null;
  // task-23: while archiving, the meaningful progress is the media-library copy
  // (download itself is already 100%), so replies must not say "下载 100%".
  const archiving = latest !== null && (latest.state === 'archiving' || latest.archive_phase !== null);
  const archivePercent =
    latest !== null &&
    latest.archive_total_bytes !== null &&
    latest.archive_total_bytes > 0 &&
    latest.archive_progress_bytes >= 0
      ? Math.min(100, Math.round((latest.archive_progress_bytes / latest.archive_total_bytes) * 100))
      : null;
  const progressPercent = archiving ? archivePercent : downloadPercent;
  // Date-named variety speaks in 期; the wording is driven by these facts.
  const dateMode = coverage.mode === 'date';
  return {
    title: drama.title,
    mediaType: deps.readMediaType(drama.id),
    ...(dateMode
      ? {
          dateMode: true,
          dates: action === 'already_done' ? coverage.archivedDates : coverage.missingDates,
        }
      : {}),
    archivedCount,
    totalKnown: coverage.totalKnown,
    missingTotal: coverage.totalKnown ? coverage.missingTotal : null,
    downloadableMissing: coverage.totalKnown ? coverage.downloadableMissingCount : null,
    quality: latest?.target_quality ?? subscription.qualityPref ?? null,
    latestTask:
      latest === null
        ? null
        : {
            state: latest.state,
            progressPercent,
            archivePhase: latest.archive_phase ?? null,
            archiveProgressPercent: archivePercent,
            archiveTotalBytes: latest.archive_total_bytes ?? null,
            error: latest.error_code ?? null,
          },
    actionTaken: action,
  };
}

/**
 * Re-run search-first discovery against an existing subscription's source. Used
 * while a first-creation catch-up is still pending: the resume persists matched
 * translation aliases / merges keywords when the hit is real, then seeds the
 * scan; a search miss (or an error) keeps the catch-up. Never throws.
 */
async function searchSeedForExistingSource(
  deps: ResolvedExecuteDeps,
  drama: { id: number; title: string; aliases: string[]; totalEpisodes: number | null },
  mediaType: DramaMediaType,
  settings: WatchSettings,
  sourceId: number,
): Promise<BindResult | null> {
  try {
    const bind = await deps.bindSource(bindInputForDrama(drama, mediaType, settings), sourceId);
    if (bind.status !== 'bound' || bind.sourceId !== sourceId) return null;
    return bind;
  } catch {
    return null;
  }
}

/**
 * Resume one existing subscription. The former `continueWatch` body, now driven
 * by a `resume` plan: re-enable, optional search seed, one scan, the status-aware
 * ladder (already done / catching up / started / active / retried / retry failed /
 * no candidate), the composed reply and the command bookkeeping. Returns the
 * decided action so the caller never re-derives it from coverage/task rows.
 */
async function executeResume(
  ctx: WatchExecutionContext,
  plan: Extract<WatchPlan, { kind: 'resume' }>,
  deps: ResolvedExecuteDeps,
): Promise<WatchOutcome> {
  const drama = deps.getDrama(plan.dramaId);
  const settings = ctx.settings;
  ctx.updateCommand({ dramaId: drama.id });
  const mediaType = deps.readMediaType(drama.id);

  const sub = deps.saveSubscription(
    drama.id,
    subscriptionInputFrom(plan.subscription, {
      enabled: true,
      qualityPref: plan.subscription.qualityPref ?? (settings.qqDefaultQuality as Quality),
    }),
  );
  // task-19: keep scanning (fromLatest) so new episodes/resources are found, then
  // answer from the REAL state instead of a fixed template. While the
  // first-creation catch-up is pending this only confirms the head; the
  // scheduler sweep keeps creating tasks afterwards.
  const catchUpPending = deps.initialCatchupRemaining(sub.id) > 0;
  // Slice 4: while the first-creation catch-up is pending, one search-first
  // re-bind against the subscription's own source can locate the older episodes.
  // A real hit persists its matched translation aliases (the scheduler's title
  // gate only reads title+aliases) and merges the matched keywords into the
  // subscription rule, then seeds this scan. A search miss (or an error) keeps
  // the existing bounded catch-up unchanged.
  let seed: WebMessage[] = [];
  if (catchUpPending) {
    const rebound = await searchSeedForExistingSource(deps, drama, mediaType, settings, sub.sourceId);
    if (rebound !== null && !rebound.usedFallbackScan) {
      deps.persistAliases(drama, rebound);
      const include = uniqueKeywords([...sub.include, ...rebound.matchedKeywords]).slice(0, 12);
      if (include.length > sub.include.length) {
        deps.saveSubscription(drama.id, subscriptionInputFrom(sub, { include, enabled: true }));
      }
      seed = rebound.matchedMessages;
      if (seed.length > 0) deps.seedBackfill(sub.id, oldestNumericMessageKey(seed));
    }
  }
  const { scan, error } = await deps.scan(
    sub.id,
    catchUpPending
      ? {
          queueMissing: true,
          backfillPages: 0,
          ...(seed.length > 0 ? { seedMessages: seed } : {}),
        }
      : {},
  );
  // Catch-up is not finished in one scan: keep the subscription due so the next
  // scheduler tick continues the bounded backfill instead of waiting a full
  // schedule interval.
  deps.requestScan(sub.id);
  const stats = deps.candidateStats(sub.id);
  if (error) {
    // The sanitized error stays in the command audit; the group sees plain text.
    const composed = await composeResumeReply(
      ctx,
      deps,
      drama,
      sub,
      mediaType,
      deps.latestTask(drama.id),
      deps.countArchived(drama.id),
      'scan_failed',
    );
    ctx.updateCommand({
      state: 'scan_failed',
      subscriptionId: sub.id,
      error,
      factsJson: JSON.stringify({ source: composed.source, action: 'scan_failed' }),
    });
    return {
      kind: 'resumed',
      action: 'scan_failed',
      reply: [composed.text],
    };
  }

  const archivedCount = deps.countArchived(drama.id);
  const coverage = deps.coverage(drama.id);
  const latest = deps.latestTask(drama.id);
  const tasksCreated = scan?.tasksCreated ?? 0;
  const complete = resumeComplete(mediaType, archivedCount, coverage);

  let action: QqReplyActionTaken;
  let retriedTaskId: number | null = null;
  if (complete) {
    action = 'already_done';
  } else if ((scan?.initialCatchupRemaining ?? 0) > 0) {
    // First-creation sweep still running: tasks are queued only when it ends.
    action = 'catching_up';
  } else if (tasksCreated > 0) {
    action = 'started';
  } else if (latest !== null && isTaskInFlight(latest.state)) {
    action = 'active';
  } else if (latest !== null && (latest.state === 'failed' || latest.state === 'cancelled')) {
    // The failed task occupies its idempotency key, so the scan above could not
    // create a new one (tasksCreated=0). Reuse it via retry (budgets reset).
    const retried = deps.retryTask(latest.id);
    action = retried.ok ? 'retried' : 'retry_failed';
    if (retried.ok) retriedTaskId = latest.id;
  } else {
    action = 'no_candidate';
  }

  const composed = await composeResumeReply(
    ctx,
    deps,
    drama,
    sub,
    mediaType,
    latest,
    archivedCount,
    action,
  );
  const reply = [composed.text];
  if (stats.needsReview > 0) {
    reply.push(`还有 ${stats.needsReview} 条我不太确定，之后可以在网页端确认。`);
  }
  ctx.updateCommand({
    state: 'done',
    subscriptionId: sub.id,
    taskIds: retriedTaskId !== null ? [retriedTaskId] : (scan?.taskIds ?? []),
    error: null,
    factsJson: JSON.stringify({
      source: composed.source,
      action,
      archivedCount,
      latestTaskState: latest?.state ?? null,
      latestTaskId: latest?.id ?? null,
      retriedTaskId,
      tasksCreated,
    }),
  });
  return { kind: 'resumed', action, reply };
}

/** Compose one resume reply (LLM wording, deterministic template fallback). */
async function composeResumeReply(
  ctx: WatchExecutionContext,
  deps: ResolvedExecuteDeps,
  drama: DramaDTO,
  subscription: WatchSubscription,
  mediaType: DramaMediaType,
  latest: DramaTaskSummary | null,
  archivedCount: number,
  action: QqReplyActionTaken,
): Promise<WatchReplyComposition> {
  const coverage = deps.coverage(drama.id);
  const facts = resumeReplyFacts(
    deps,
    drama,
    subscription,
    coverage,
    latest,
    archivedCount,
    action,
  );
  return deps.composeReply({
    text: ctx.replyContext?.text ?? '',
    ...(ctx.replyContext?.groupOpenId === undefined
      ? {}
      : { groupOpenId: ctx.replyContext.groupOpenId }),
    facts,
  });
}
