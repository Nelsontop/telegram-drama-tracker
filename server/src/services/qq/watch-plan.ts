/**
 * QQ watch plan (GLOSSARY: **watch-plan**).
 *
 * One `想看 <剧名>` command used to walk the same ladder twice — once for a new
 * title (`startWatchForNewTitle`) and once for an existing drama without a
 * subscription (`continueWatch`): `no_sources → size-blocked → no_match →
 * ambiguous → subscribe`, each with its own copy of the reply builders.
 *
 * This module replaces both ladders with two values:
 *
 *  - `planWatch(input)` decides. It never writes. The result is a discriminated
 *    union (`subscribe` / `ask_size` / `no_match` / `no_sources`), so the
 *    ADR-0004 rule ("0 hits ⇒ no drama / subscription / task") is expressed by
 *    the value the decision produces, not by call-site ordering. `ambiguous` is
 *    resolved here (coverage first, quality as the tie-break) and never escapes
 *    as a separate state.
 *  - `executeWatchPlan(ctx, plan)` performs the writes for exactly one plan:
 *    creating the drama (new title only), the media-type re-bind, the inferred
 *    media-type backfill, the subscription, the pending size question, the seed
 *    messages, the rescan-on-empty-4K fallback and the command bookkeeping.
 *
 * Reply text is byte-identical to the pre-refactor flow: the builders moved
 * here unchanged.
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
import { resolveDramaVarietyFormat } from '../coverage.ts';
import { enqueueDramaMetadata } from '../metadata/queue.ts';
import { minDownloadSizeBytes } from '../settings.ts';
import type { Quality } from '../matcher.ts';
import {
  getBackfillPages,
  requestImmediateScan,
  scanSubscriptionNow,
  seedSubscriptionBackfill,
  type ManualScanResult,
} from '../scheduler.ts';
import {
  bindSourceForDrama,
  scanMovieResourceHints,
  type BindCandidate,
  type BindInput,
  type BindResult,
  type MovieResourceHint,
  type SizeBlockedMatch,
} from './bind.ts';
import { uniqueKeywords } from './commands.ts';
import {
  savePendingQuestion,
  type SizeAcceptArgs,
} from './pending.ts';
import { createDramaForTitle, getDramaById, normalizeDramaTitle } from './resolve.ts';

export type DramaMediaType = 'tv' | 'variety' | 'movie' | 'unknown';

/** Settings the watch flow reads (a structural subset of `AppSettings`). */
export interface WatchSettings {
  qqDefaultSourceId: number | null;
  qqDefaultQuality: string;
  schedulerIntervalSeconds: number;
  timezone: string;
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
 * The decision value. Exactly one ladder outcome per watch command:
 *  - `subscribe`: at least one source hit; start a subscription for `dramaId`
 *    (create the drama first when `null`).
 *  - `ask_size`: only below-floor episodes; persist a pending question, create
 *    nothing until the user accepts.
 *  - `no_match` / `no_sources`: ADR-0004 zero-hit outcomes; no writes.
 */
export type WatchPlan =
  | {
      kind: 'subscribe';
      dramaId: number | null;
      title: string;
      bind: BindResult;
      seed: WebMessage[];
      reply: string[];
      /** Set when a near-tie list was auto-picked (audit fact only). */
      autoPick?: { consideredSources: number } | null;
    }
  | {
      kind: 'ask_size';
      candidate: SizeBlockedCandidate;
      dramaId: number | null;
      title: string;
      reply: string[];
    }
  | { kind: 'no_match'; lines: string[]; reply: string[] }
  | { kind: 'no_sources'; lines: string[]; reply: string[] };

/* ----------------------------------------------------- small shared helpers */

/** Drama alias cap (mirrors the catalog/QQ title limits). */
const MAX_DRAMA_ALIASES = 20;

/** Bounded pending payload: 95 posts are fine, thousands are not. */
const MAX_SIZE_ACCEPT_MESSAGES = 500;

/** Plain-language quality label for user-visible replies (no p/i jargon). */
export function qualityLabel(quality: string | null | undefined): string {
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
export function readDramaMediaType(dramaId: number): DramaMediaType {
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
export function countArchivedMedia(dramaId: number): number {
  return computeDramaCoverage(dramaId).have;
}

/** Other library titles, so same-name-different-drama messages go to review. */
export function otherDramaTitles(excludeId: number): string[] {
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
export function bindInputForDrama(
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
export function bindInputForNewTitle(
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
export function backfillInferredMediaType(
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
export function enqueueMetadataForNewDrama(dramaId: number): Promise<unknown> | null {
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
export async function waitForMetadataBeforeBind(promise: Promise<unknown> | null): Promise<void> {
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
export function seedMessagesFromBind(bind: BindResult): WebMessage[] {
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
export function persistSearchAliases(drama: DramaDTO, bind: BindResult): DramaDTO {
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
export function oldestNumericMessageKey(messages: WebMessage[]): string | null {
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

export async function scanSafely(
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
export function buildNoMatchLines(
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

/* ------------------------------------------------ coverage-first auto-pick */

/**
 * A near-tie bind (`ambiguous`) is no longer a question: `bind.candidates` is
 * already ordered by matched episodes desc → quality desc → source id asc
 * (`resultFromCandidates`), which is the user-confirmed "coverage first" rule.
 * Promote the first hit to a regular `bound` result; `candidates` keeps the
 * full ordered list for the audit trail.
 */
export function autoPickSource(bind: BindResult): BindResult {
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
export function pickSizeBlockedCandidate(bind: BindResult): BindCandidate | null {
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

export function buildSizeFloorPrompt(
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
  minDownloadSizeBytes?: () => number;
}

export interface WatchPlanInput {
  /** New-title watch. Ignored when `dramaId` is set. */
  title?: string;
  /** Existing drama without a subscription. */
  dramaId?: number;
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
 * zero-hit plan cannot create a drama, subscription or task.
 */
export async function planWatch(input: WatchPlanInput): Promise<WatchPlan> {
  const deps = input.deps ?? {};
  const bindFn = deps.bind ?? bindSourceForDrama;

  if (typeof input.dramaId === 'number') {
    const drama = (deps.getDrama ?? getDramaById)(input.dramaId);
    const mediaType = (deps.readMediaType ?? readDramaMediaType)(drama.id);
    const titles = (deps.otherDramaTitles ?? otherDramaTitles)(drama.id);
    const bindInput = bindInputForDrama(drama, mediaType, input.settings, titles);
    const bind = await bindFn(bindInput);
    return decide(bind, {
      title: drama.title,
      dramaId: drama.id,
      mediaType,
      bindInput,
      deps,
    });
  }

  const title = String(input.title ?? '').trim();
  const bindInput = bindInputForNewTitle(title, 'unknown', input.settings);
  const bind = await bindFn(bindInput);
  return decide(bind, {
    title,
    dramaId: null,
    mediaType: 'unknown',
    bindInput,
    deps,
  });
}

async function decide(bind: BindResult, context: DecideContext): Promise<WatchPlan> {
  // ADR 0004: no configured source is a zero-hit outcome — nothing is written.
  if (bind.status === 'no_sources') {
    const lines = buildNoMatchLines(context.title, 0, 0, 0);
    return { kind: 'no_sources', lines, reply: lines };
  }
  // Only below-floor matches: ask instead of saying "not found", and create no
  // drama/subscription until the user accepts. A matched candidate always wins
  // — that source is auto-picked without asking.
  if (bind.matchedEpisodes === 0) {
    const candidate = pickSizeBlockedCandidate(bind);
    if (candidate !== null) {
      const floorBytes = (context.deps.minDownloadSizeBytes ?? minDownloadSizeBytes)();
      return {
        kind: 'ask_size',
        candidate,
        dramaId: context.dramaId,
        title: context.title,
        reply: [buildSizeFloorPrompt(context.title, candidate.sizeBlocked, floorBytes)],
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
    return { kind: 'no_match', lines, reply: lines };
  }

  // Hits exist: the only remaining outcome is a subscription. Near-tie lists are
  // resolved here (coverage first) so `ambiguous` never escapes as a state.
  const autoPick =
    bind.status === 'ambiguous' ? { consideredSources: bind.candidates.length } : null;
  const picked = autoPickSource(bind);
  return {
    kind: 'subscribe',
    dramaId: context.dramaId,
    title: context.title,
    bind: picked,
    seed: seedMessagesFromBind(picked),
    reply: [],
    autoPick,
  };
}

/* --------------------------------------------------------- plan: execute */

/** Command columns the execution owns (applied through the caller's writer). */
export interface WatchCommandPatch {
  state?: string;
  error?: string | null;
  dramaId?: number | null;
  subscriptionId?: number | null;
  taskIds?: number[];
  factsJson?: string;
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
}

type ScanRunner = (
  subscriptionId: number,
  options: ScanOptions,
) => Promise<{ scan: ManualScanResult | null; error: string | null }>;

export interface WatchExecuteDeps {
  bind?: (input: BindInput) => Promise<BindResult>;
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
  scan?: ScanRunner;
  candidateStats?: (subscriptionId: number) => { matched: number; needsReview: number };
  requestScan?: (subscriptionId: number) => void;
  countArchived?: (dramaId: number) => number;
  varietyFormat?: (dramaId: number) => 'episode' | 'date' | null;
  coverage?: (dramaId: number) => { missingDates: string[] };
  deleteCandidates?: (subscriptionId: number) => void;
  minDownloadSize?: () => number;
}

export interface WatchExecutionContext {
  commandId: number;
  settings: WatchSettings;
  /** Command writer owned by the workflow (state/pending/facts/task ids). */
  updateCommand: (patch: WatchCommandPatch) => void;
  deps?: WatchExecuteDeps;
}

/** What the caller still has to do: send `reply` (nothing else). */
export interface WatchExecution {
  kind: WatchPlan['kind'];
  reply: string[];
  state: string;
  dramaId: number | null;
  subscriptionId: number | null;
}

interface ResolvedExecuteDeps {
  bind: (input: BindInput) => Promise<BindResult>;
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
  scan: ScanRunner;
  candidateStats: (subscriptionId: number) => { matched: number; needsReview: number };
  requestScan: (subscriptionId: number) => void;
  countArchived: (dramaId: number) => number;
  varietyFormat: (dramaId: number) => 'episode' | 'date' | null;
  coverage: (dramaId: number) => { missingDates: string[] };
  deleteCandidates: (subscriptionId: number) => void;
  minDownloadSize: () => number;
}

async function refreshNewDramaMetadata(dramaId: number): Promise<void> {
  await waitForMetadataBeforeBind(enqueueMetadataForNewDrama(dramaId));
}

function resolveExecuteDeps(deps: WatchExecuteDeps = {}): ResolvedExecuteDeps {
  return {
    bind: deps.bind ?? bindSourceForDrama,
    getDrama: deps.getDrama ?? getDramaById,
    createDrama: deps.createDrama ?? ((title: string) => createDramaForTitle(title, 'QQ 群')),
    refreshMetadata: deps.refreshMetadata ?? refreshNewDramaMetadata,
    readMediaType: deps.readMediaType ?? readDramaMediaType,
    backfillMediaType: deps.backfillMediaType ?? backfillInferredMediaType,
    persistAliases: deps.persistAliases ?? persistSearchAliases,
    saveSubscription: deps.saveSubscription ?? saveSubscription,
    seedBackfill: deps.seedBackfill ?? seedSubscriptionBackfill,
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
  };
}

interface CandidateStats {
  matched: number;
  needsReview: number;
}

export function candidateStats(subscriptionId: number): CandidateStats {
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

export function subscriptionInputFrom(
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

/** Execution knobs that are not part of the plan value. */
export interface WatchExecuteOptions {
  /**
   * Infer/persist `media_type` from the bind result (task-11). The watch ladder
   * (new title / existing drama) uses the default `true`; the explicit
   * source-choice path passes `false` because it historically never rewrote the
   * drama's media type nor claimed an auto-recognition in the reply.
   */
  inferMediaType?: boolean;
}

/** Execute exactly one plan. All writes live here; the reply is returned. */
export async function executeWatchPlan(
  ctx: WatchExecutionContext,
  plan: WatchPlan,
  options: WatchExecuteOptions = {},
): Promise<WatchExecution> {
  const deps = resolveExecuteDeps(ctx.deps);

  switch (plan.kind) {
    case 'no_sources':
      ctx.updateCommand({ state: 'no_source', error: 'no_sources' });
      return {
        kind: plan.kind,
        reply: plan.reply,
        state: 'no_source',
        dramaId: null,
        subscriptionId: null,
      };

    case 'no_match':
      ctx.updateCommand({ state: 'no_match', error: 'no_match' });
      return {
        kind: plan.kind,
        reply: plan.reply,
        state: 'no_match',
        dramaId: null,
        subscriptionId: null,
      };

    case 'ask_size': {
      const pending: SizeAcceptArgs = {
        kind: 'size_accept',
        title: plan.title,
        sourceId: plan.candidate.sourceId,
        sourceTitle: plan.candidate.sourceTitle,
        sizeFloorBytes: deps.minDownloadSize(),
        dramaId: plan.dramaId,
        episodes: plan.candidate.sizeBlocked.map((episode) => ({ ...episode })),
        messages: serializeSizeBlockedMessages(plan.candidate.sizeBlockedMessages),
      };
      // The pending question is persisted by the execution (the command state
      // follows through the caller's writer); the two writes touch disjoint
      // columns, so this stays exactly as atomic as the old single update.
      savePendingQuestion(ctx.commandId, pending);
      ctx.updateCommand({
        state: 'awaiting_size_accept',
        ...(plan.dramaId === null ? {} : { dramaId: plan.dramaId }),
      });
      return {
        kind: plan.kind,
        reply: plan.reply,
        state: 'awaiting_size_accept',
        dramaId: plan.dramaId,
        subscriptionId: null,
      };
    }

    case 'subscribe':
      return executeSubscribe(ctx, plan, deps, options);
  }
}

async function executeSubscribe(
  ctx: WatchExecutionContext,
  plan: Extract<WatchPlan, { kind: 'subscribe' }>,
  deps: ResolvedExecuteDeps,
  options: WatchExecuteOptions,
): Promise<WatchExecution> {
  let bind = plan.bind;
  let drama: DramaDTO;

  if (plan.dramaId === null) {
    // ADR 0004: creating the drama is only reachable from a plan that already
    // proved hits exist, so a zero-hit watch never gets here.
    drama = deps.createDrama(plan.title);
    ctx.updateCommand({ dramaId: drama.id });
    await deps.refreshMetadata(drama.id);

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
        return {
          kind: 'subscribe',
          reply: lines,
          state: 'no_match',
          dramaId: drama.id,
          subscriptionId: null,
        };
      }
    }
  } else {
    drama = deps.getDrama(plan.dramaId);
  }

  // task-11: `unknown` dramas may have been recognized as tv/variety/movie from
  // the scanned resources. Persist it with a CAS update (never overrides a
  // user-set type) and keep using this very bind result for the subscription.
  // The explicit source-choice path opts out: it never rewrote media_type.
  const mediaType = deps.readMediaType(drama.id);
  const inferred =
    (options.inferMediaType ?? true) &&
    bind.inferredMediaType !== null &&
    mediaType === 'unknown'
      ? bind.inferredMediaType
      : null;
  const inferredApplied =
    inferred !== null ? deps.backfillMediaType(drama.id, inferred, bind) : false;

  return runSubscription(ctx, deps, {
    dramaId: drama.id,
    bind,
    seed: seedMessagesFromBind(bind),
    inferredMediaType: inferredApplied ? inferred : null,
    autoPick: plan.autoPick ?? null,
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
): Promise<WatchExecution> {
  const settings = ctx.settings;
  let drama = deps.getDrama(run.dramaId);
  const bind = run.bind;
  if (bind.status !== 'bound' || typeof bind.sourceId !== 'number') {
    // ADR 0004: no matched resources means no subscription.
    ctx.updateCommand({ state: 'no_match', error: 'no_match' });
    return {
      kind: 'subscribe',
      reply: [`没找到《${drama.title}》可以下载的资源，暂时不建追剧。`],
      state: 'no_match',
      dramaId: drama.id,
      subscriptionId: null,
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
    kind: 'subscribe',
    reply: lines,
    state: error ? 'scan_failed' : 'done',
    dramaId: drama.id,
    subscriptionId: sub.id,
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
