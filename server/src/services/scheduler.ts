import { rmSync } from 'node:fs';
import path from 'node:path';
import { all, get, run, transaction } from '../db/index.ts';
import { recordEvent } from '../events.ts';
import { nowIso } from '../lib/util.ts';
import { getAdapter } from '../runtime.ts';
import { isAdapterError, type WebAdapter, type WebMessage } from '../adapters/types.ts';
import {
  createTask,
  isMaintenanceActive,
  isScanRetryableTask,
  retryTask,
  transitionTask,
  type TaskDTO,
  type TaskRow,
} from './task-queue.ts';
import {
  computeCoverage,
  dateEpisodeKey,
  formatAirDateLabel,
  isUnitArchived,
  resolveDramaVarietyFormat,
  syncAiredCompletion,
} from './coverage.ts';
import {
  dramaAliases,
  replaceSubscriptionFallbackEpisodes,
  replaceSubscriptionKeywords,
  replaceSubscriptionMissing,
  subscriptionFallbackEpisodes,
  subscriptionKeywords,
} from './catalog.ts';
import {
  compareCandidatesByPreference,
  matchMessage,
  normalizeQuality,
  parseSegment,
  qualityRank,
  segmentGroupKey,
  type MatchContext,
  type MatchDecision,
  type MatchRules,
  type Quality,
} from './matcher.ts';
import { getSettings, minDownloadSizeBytes } from './settings.ts';
import { normalizeSegmentIndex } from './archive.ts';
import {
  candidateRelativeTargetPath,
  ensureEpisode,
  findDrama,
  findSource,
  type CandidateRow,
  type DramaRow,
  type SourceRow,
} from './download.ts';

/**
 * Subscription scheduler (contract §5 "调度", VS05).
 *
 * Simplification (documented in docs): `next_run_at` is persisted as a UTC
 * ISO timestamp computed from `now + schedule_interval_seconds`. The stored
 * `timezone` is kept for display/diagnostics; daylight-saving aware local
 * wall-clock scheduling is intentionally out of scope for the first version.
 */

export interface SubscriptionRow {
  id: number;
  drama_id: number;
  source_id: number;
  quality_pref: string | null;
  start_episode: number | null;
  schedule_interval_seconds: number;
  timezone: string;
  enabled: number;
  rule_version: number;
  last_scan_at: string | null;
  next_run_at: string | null;
  /** 'primary' (drama rule) or 'fallback' (per-episode helper, migration 015). */
  kind: string;
  /** Temporary bypass of the global minimum download size floor (migration 020). */
  allow_small_files: number;
  /** Last automatic source-switch probe, ISO (migration 023; cooldown anchor). */
  auto_switch_probe_at: string | null;
  /** Highest episode the current source was ever seen at (migration 023, monotonic). */
  auto_switch_seen_max: number;
  /**
   * How the last probe ended (migration 024): `null` (never probed / manual
   * source change reset), `'no_better_source'`, `'flood_wait'` or `'switched'`.
   * Drives the cooldown length.
   */
  auto_switch_probe_outcome: string | null;
  /** Last successful automatic switch, ISO (migration 023, history only). */
  auto_switch_at: string | null;
  /** Successful automatic switches (migration 023, history only). */
  auto_switch_count: number;
  created_at: string;
  updated_at: string;
}

export interface MissingEpisode {
  season: number;
  episode: number;
  /** `YYYY-MM-DD` for a date-named variety unit; `null` for a 期号/集号 gap. */
  airDate?: string | null;
  /** 上/下 part (`1`/`2`); `null` = whole 期 / not a date unit. */
  part?: number | null;
  /** Split-期 segment (1..99). Absent = 1 (single/legacy resource). */
  segment?: number;
}

/** Target episode of a fallback subscription. */
interface FallbackEpisodeTarget {
  season: number;
  episode: number;
}

export interface SchedulerTickResult {
  due: number;
  scanned: number;
  ingested: number;
  tasksCreated: number;
  errors: number;
}

const DEFAULT_SCAN_LIMIT = 50;
const MAX_SUBSCRIPTIONS_PER_TICK = 5;
/** Safety re-check delay when scanning fails (never a tight retry loop). */
const ERROR_RECHECK_SECONDS = 120;

/**
 * Initial catch-up (first-creation sweep): how many older pages a brand-new
 * subscription reads before creating any task. Read at call time so tests (and
 * an operator without a redeploy) can tune it.
 */
function initialCatchupPages(): number {
  return clampEnvInt('INITIAL_CATCHUP_PAGES', 100, 0, 300);
}

/** Pages read per tick while a catch-up is running. */
function initialCatchupBatchPages(): number {
  return clampEnvInt('INITIAL_CATCHUP_BATCH_PAGES', 5, 1, 20);
}

/** Delay before the next catch-up tick (keeps the sweep moving without hammering). */
function initialCatchupContinueMs(): number {
  return clampEnvInt('INITIAL_CATCHUP_CONTINUE_MS', 2000, 500, 60_000);
}

function clampEnvInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** Other sources a retired episode may be retried from (default 2). */
function fallbackMaxSources(): number {
  return clampEnvInt('FALLBACK_MAX_SOURCES', 2, 1, 5);
}

/* ------------------------------------------- automatic source switch (023) */

/**
 * Automatic source switch (docs/implementation/auto-switch-source-plan.md).
 *
 * All three knobs are read at call time (same convention as the catch-up knobs
 * above) so tests and an operator can tune behaviour without a redeploy; the
 * only persistent state lives in the `subscriptions.auto_switch_*` columns.
 */
function autoSwitchSourceEnabled(): boolean {
  const raw = process.env.AUTO_SWITCH_SOURCE;
  if (raw === undefined || raw.trim() === '') return true;
  return !['0', 'false', 'off', 'no'].includes(raw.trim().toLowerCase());
}

/** Minimum interval between two probes of the same subscription, in `target_ahead` mode (default 30min). */
function autoSwitchTargetCooldownSeconds(): number {
  return clampEnvInt('AUTO_SWITCH_TARGET_COOLDOWN_SECONDS', 1800, 300, 86400);
}

/** Interval between two probes while a source merely looks stalled (default 1h). */
function autoSwitchStalledCooldownSeconds(): number {
  return clampEnvInt('AUTO_SWITCH_STALLED_COOLDOWN_SECONDS', 3600, 300, 86400);
}

/**
 * Long cooldown after a probe that produced nothing to act on — no better
 * source (`stalled`) or a rate limit (default 6h).
 */
function autoSwitchCooldownSeconds(): number {
  return clampEnvInt('AUTO_SWITCH_COOLDOWN_SECONDS', 21600, 300, 604800);
}

/** Outcome codes persisted in `subscriptions.auto_switch_probe_outcome` (migration 024). */
type AutoSwitchProbeOutcomeCode = 'no_better_source' | 'flood_wait' | 'switched';

/**
 * Cooldown of the *next* probe, given why this one is running and how the last
 * one ended (plan §2):
 * - a rate limit always wins: probing again while Telegram is still angry only
 *   extends the block, so `flood_wait` uses the long pause in every mode;
 * - a known aired target that is ahead is the next strongest signal → 30min
 *   (even after an empty probe: new episodes can appear right after a probe);
 * - a merely stalled source gets 1h, or the long pause when the last probe
 *   already came back empty.
 */
function autoSwitchCooldownFor(mode: AutoSwitchMode, lastOutcome: string | null): number {
  if (lastOutcome === 'flood_wait') return autoSwitchCooldownSeconds();
  if (mode === 'target_ahead') return autoSwitchTargetCooldownSeconds();
  if (lastOutcome === 'no_better_source') return autoSwitchCooldownSeconds();
  return autoSwitchStalledCooldownSeconds();
}

/** Remember a probe that did not switch (its outcome selects the next cooldown). */
function recordAutoSwitchProbeOutcome(
  subscriptionId: number,
  probeAt: string,
  outcome: AutoSwitchProbeOutcomeCode,
): void {
  run(
    `UPDATE subscriptions
        SET auto_switch_probe_at = ?, auto_switch_probe_outcome = ?
      WHERE id = ?`,
    probeAt,
    outcome,
    subscriptionId,
  );
}

/** Other sources probed per lag (default 3). */
function autoSwitchMaxSources(): number {
  return clampEnvInt('AUTO_SWITCH_MAX_SOURCES', 3, 1, 5);
}

/** One search page per query: discovery, not a full channel sweep. */
const AUTO_SWITCH_SEARCH_LIMIT = 50;

/**
 * Target episodes of a fallback subscription (`subscription_fallback_episodes`).
 * Malformed legacy entries were already dropped when the table was backfilled /
 * written, so the query result is clean.
 */
function parseFallbackEpisodes(subscriptionId: number): FallbackEpisodeTarget[] {
  return subscriptionFallbackEpisodes(subscriptionId).map((item) => ({
    season: item.season,
    episode: item.episode,
  }));
}

/**
 * Package 1 (robustness review 风险 1): cursors are per subscription, not per
 * source. One source can feed several subscriptions; a shared cursor let the
 * first subscription advance the position used by the next one, which skipped
 * episodes permanently. Each subscription now keeps a *latest* position (head
 * sweep, so new episodes are never missed) and a *backfill* position (older
 * history sweep) that only ever moves towards older messages.
 */
export interface SubscriptionCursorRow {
  subscription_id: number;
  latest_cursor: string | null;
  latest_scanned_at: string | null;
  backfill_cursor: string | null;
  backfill_scanned_at: string | null;
  backfill_done: number;
  backfill_pages: number;
  /** Older pages still to read by the first-creation automatic catch-up. */
  initial_catchup_remaining: number;
  created_at: string;
  updated_at: string;
}

function getSubscriptionCursor(subscriptionId: number): SubscriptionCursorRow | undefined {
  return get<SubscriptionCursorRow>(
    'SELECT * FROM subscription_cursors WHERE subscription_id = ?',
    subscriptionId,
  );
}

/**
 * `backfill_pages` of a subscription (`0` when the row does not exist yet, i.e.
 * it has never backfilled). The QQ watch flow uses it to pick the budget for
 * its first catch-up without reading the cursor table directly.
 */
export function getBackfillPages(subscriptionId: number): number {
  return Number(getSubscriptionCursor(subscriptionId)?.backfill_pages ?? 0);
}

/**
 * Older pages the subscription's initial catch-up still has to read. `0` means
 * no catch-up is pending: either it never applied (pre-migration rows) or it
 * already finished. A subscription without a cursor row has never been scanned,
 * so no catch-up has started; `runSubscription` seeds the row on the first scan.
 */
export function getInitialCatchupRemaining(subscriptionId: number): number {
  return Math.max(0, Number(getSubscriptionCursor(subscriptionId)?.initial_catchup_remaining ?? 0));
}

/**
 * Read the per-subscription cursor row, creating it on first use. The backfill
 * position starts `NULL`: the first sweep always begins right after the newest
 * page (see `runSubscription`). Inheriting `sources.cursor_json` here used to
 * seed a position that could already be *older* than the latest page, which
 * permanently skipped the messages in between (the ep6 blind spot).
 */
function ensureSubscriptionCursor(subscription: SubscriptionRow, now: Date): SubscriptionCursorRow {
  const existing = getSubscriptionCursor(subscription.id);
  if (existing) return existing;
  const stamp = now.toISOString();
  run(
    `INSERT INTO subscription_cursors
       (subscription_id, latest_cursor, latest_scanned_at, backfill_cursor,
        backfill_scanned_at, backfill_done, backfill_pages,
        initial_catchup_remaining, created_at, updated_at)
     VALUES (?, NULL, NULL, NULL, NULL, 0, 0, ?, ?, ?)
     ON CONFLICT(subscription_id) DO NOTHING`,
    subscription.id,
    initialCatchupPages(),
    stamp,
    stamp,
  );
  const row = getSubscriptionCursor(subscription.id);
  if (!row) throw new Error(`订阅 #${subscription.id} 游标初始化失败`);
  return row;
}

/**
 * Persist the newest-page position. `latest_cursor` is diagnostic (each tick
 * rescans from the head) but it makes the two positions independently
 * observable. `fromLatest` scans only touch this side, never the backfill.
 */
function persistLatestCursor(subscriptionId: number, now: Date, cursor: string | null): void {
  run(
    `UPDATE subscription_cursors
        SET latest_cursor = ?, latest_scanned_at = ?, updated_at = ?
      WHERE subscription_id = ?`,
    cursor,
    now.toISOString(),
    nowIso(),
    subscriptionId,
  );
}

/**
 * Persist the backfill position. The caller only passes a cursor returned by
 * scanning *from* the stored backfill position, so the value is monotonic in
 * the adapter's own ordering; `null` is only used at first initialization.
 */
function persistBackfillCursor(
  subscriptionId: number,
  now: Date,
  cursor: string | null,
  done: boolean,
  pages: number,
): void {
  run(
    `UPDATE subscription_cursors
        SET backfill_cursor = ?, backfill_scanned_at = ?, backfill_done = ?,
            backfill_pages = ?, updated_at = ?
      WHERE subscription_id = ?`,
    cursor,
    now.toISOString(),
    done ? 1 : 0,
    pages,
    nowIso(),
    subscriptionId,
  );
}

/** Persist the remaining page budget of the first-creation catch-up. */
function persistInitialCatchupRemaining(subscriptionId: number, remaining: number): void {
  run(
    `UPDATE subscription_cursors
        SET initial_catchup_remaining = ?, updated_at = ?
      WHERE subscription_id = ?`,
    Math.max(0, Math.trunc(remaining)),
    nowIso(),
    subscriptionId,
  );
}

/**
 * Search-first discovery (slice 4): anchor the hourly backfill at the *oldest*
 * search hit so it continues towards older history instead of re-sweeping from
 * the channel head. Also clears the first-creation catch-up budget, because the
 * search already located the older episodes (`runSubscription` then queues their
 * tasks immediately).
 *
 * `cursor` is a Telegram message id; anything non-numeric (mock/fixture keys) is
 * ignored — a bogus position would make the next sweep skip real messages.
 */
export function seedSubscriptionBackfill(subscriptionId: number, cursor: string | null): void {
  const raw = String(cursor ?? '').trim();
  if (!/^\d+$/.test(raw)) return;
  const stamp = nowIso();
  run(
    `INSERT INTO subscription_cursors
       (subscription_id, latest_cursor, latest_scanned_at, backfill_cursor,
        backfill_scanned_at, backfill_done, backfill_pages,
        initial_catchup_remaining, created_at, updated_at)
     VALUES (?, NULL, NULL, ?, NULL, 0, 1, 0, ?, ?)
     ON CONFLICT(subscription_id) DO UPDATE SET
       backfill_cursor = excluded.backfill_cursor,
       backfill_scanned_at = NULL,
       backfill_done = 0,
       backfill_pages = 1,
       initial_catchup_remaining = 0,
       updated_at = excluded.updated_at`,
    subscriptionId,
    raw,
    stamp,
    stamp,
  );
}

/**
 * Persist per-source scan bookkeeping. There is no shared source-level cursor
 * any more (migration 017 dropped `sources.cursor_json`); scan positions live in
 * `subscription_cursors`.
 */
function persistSourceScanState(sourceId: number, now: Date): void {
  run(
    `UPDATE sources SET last_scan_at = ?, health = 'healthy', last_error = NULL, updated_at = ?
     WHERE id = ?`,
    now.toISOString(),
    nowIso(),
    sourceId,
  );
}

/**
 * Build the VS03 matcher context for one subscription. Candidate parsing is
 * reused from `services/matcher.ts` (owner: catalog) instead of duplicating
 * rule semantics here — the scheduler is only responsible for *when* to scan.
 */
export function buildMatchContext(subscription: SubscriptionRow, drama: DramaRow): MatchContext {
  const include = subscriptionKeywords(subscription.id, 'include');
  const exclude = subscriptionKeywords(subscription.id, 'exclude');
  const aliases = dramaAliases(drama.id);
  const knownSeasons = all<{ season_number: number }>(
    'SELECT DISTINCT season_number FROM episodes WHERE drama_id = ? ORDER BY season_number ASC',
    drama.id,
  ).map((row) => row.season_number);
  const otherDramaTitles = all<{ title: string }>(
    'SELECT title FROM dramas WHERE id != ?',
    drama.id,
  ).map((row) => row.title);
  const rules: MatchRules = {
    include,
    exclude,
    qualityPref: (subscription.quality_pref as Quality | null) ?? null,
    startEpisode: subscription.start_episode,
    totalEpisodes: drama.total_episodes,
  };
  return {
    dramaTitle: drama.title,
    aliases,
    rules,
    knownSeasons,
    otherDramaTitles,
    // task-36: movie mode ignores episode/season semantics in the matcher.
    // task-variety: variety is episodic — pass the kind through so the matcher
    // also accepts 「第N期」 (tv keeps the 集-only vocabulary).
    mediaType:
      drama.media_type === 'movie'
        ? 'movie'
        : drama.media_type === 'variety'
          ? 'variety'
          : 'tv',
    // Global size floor: tiny attachments are skipped for tv and movie alike.
    // A QQ size-floor acceptance bypasses it for this subscription until the
    // initial catch-up has queued its batch (migration 020).
    minFileSizeBytes: subscription.allow_small_files === 1 ? 0 : minDownloadSizeBytes(),
  };
}

/** Matched candidate rows for one subscription (event wording, task-12). */
function countMatchedCandidates(subscriptionId: number): number {
  const row = get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM candidates WHERE subscription_id = ? AND verdict = 'matched'",
    subscriptionId,
  );
  return Number(row?.n ?? 0);
}

/** One matched message/attachment pair, before anything is persisted. */
interface PreparedCandidate {
  message: WebMessage;
  attachment: WebMessage['attachments'][number];
  decision: MatchDecision;
  /** Segment group key for variety rows; `null` for non-segment files. */
  segmentBase: string | null;
}

/** Identity tuple a segment continuation inherits from its seg1 anchor. */
interface SegmentIdentity {
  seasonNumber: number | null;
  episodeNumber: number | null;
  airDate: string | null;
  part: 1 | 2 | null;
}

function segmentIdentityKey(identity: SegmentIdentity): string {
  return JSON.stringify([
    identity.seasonNumber,
    identity.episodeNumber,
    identity.airDate,
    identity.part,
  ]);
}

function segmentIdentityOf(decision: MatchDecision): SegmentIdentity {
  return {
    seasonNumber: decision.seasonNumber,
    episodeNumber: decision.episodeNumber,
    airDate: decision.airDate,
    part: decision.part,
  };
}

/** `随主消息并入 <日期/期号标签>` (`2026-11-05 下` / `第 4 期`). */
function segmentIdentityLabel(identity: SegmentIdentity): string {
  if (identity.airDate !== null) {
    return formatAirDateLabel(identity.airDate, identity.part);
  }
  if (identity.episodeNumber !== null) return `第 ${identity.episodeNumber} 期`;
  if (identity.seasonNumber !== null) return `第 ${identity.seasonNumber} 季`;
  return '主消息';
}

/** A seg1 anchor: the identity a continuation adopts plus its quality. */
interface SegmentAnchor {
  identity: SegmentIdentity;
  quality: Quality | null;
}

/**
 * Continuation association for one scanned batch (plan §3.2).
 *
 * A 期 split into several videos uploads seg2/seg3 as empty-text messages whose
 * file name (`第4期（下）_4K_…_seg2.mp4`) has no show title, so the title gate
 * stores them as `excluded`. When the same batch also contains the seg1 message
 * of the same segment group, the continuation inherits the anchor's identity
 * (season/episode/airDate/part) and becomes `matched`; it is not re-run through
 * the title/include/quality gates. Ambiguous anchors keep it `excluded` with an
 * explicit reason, and a missing anchor leaves it for the historical relink.
 */
function associateSegmentContinuations(entries: PreparedCandidate[]): void {
  const anchors = new Map<string, Map<string, SegmentAnchor>>();
  for (const entry of entries) {
    if (
      entry.segmentBase === null ||
      entry.decision.segment !== 1 ||
      entry.decision.verdict !== 'matched'
    ) {
      continue;
    }
    const identity = segmentIdentityOf(entry.decision);
    let bucket = anchors.get(entry.segmentBase);
    if (bucket === undefined) {
      bucket = new Map();
      anchors.set(entry.segmentBase, bucket);
    }
    bucket.set(segmentIdentityKey(identity), { identity, quality: entry.decision.quality });
  }
  if (anchors.size === 0) return;

  for (const entry of entries) {
    const decision = entry.decision;
    if (decision.verdict !== 'excluded') continue;
    if (decision.segment === null || decision.segment < 2) continue;
    if (entry.message.text.trim() !== '') continue;
    if (entry.segmentBase === null) continue;
    const bucket = anchors.get(entry.segmentBase);
    if (bucket === undefined || bucket.size === 0) continue;

    if (bucket.size > 1) {
      entry.decision = {
        ...decision,
        reason: '分段续传无法唯一归属主消息，已跳过',
      };
      continue;
    }
    const anchor = bucket.values().next().value as SegmentAnchor;
    entry.decision = {
      ...decision,
      verdict: 'matched',
      reason: `分段续传（seg${decision.segment}），随主消息并入 ${segmentIdentityLabel(
        anchor.identity,
      )}`,
      seasonNumber: anchor.identity.seasonNumber,
      episodeNumber: anchor.identity.episodeNumber,
      airDate: anchor.identity.airDate,
      part: anchor.identity.part,
      // 画质取续传文件自身标注，缺失则继承锚点.
      quality: decision.quality ?? anchor.quality,
    };
  }
}

/** Hard bound per ingest; a production library has far fewer segment rows. */
const SEGMENT_RELINK_LIMIT = 1000;

/** Segment fields read back for the historical relink (migration 027). */
interface SegmentCandidateRow {
  id: number;
  attachment_name: string | null;
  verdict: string;
  review_state: string;
  season_number: number | null;
  episode_number: number | null;
  air_date: string | null;
  part: number | null;
  segment_index: number | null;
  segment_base: string | null;
}

/**
 * Repairs segment candidates stored before multi-segment support (or whose
 * message the scan cursor will never read again) without re-reading the
 * message. Runs at the end of every variety ingest (plan §3.2).
 *
 * - `segment_index`/`segment_base` are derived from `attachment_name` and
 *   backfilled for every seg-like row: pure metadata, human review decisions
 *   are not touched;
 * - an `excluded` + `review_state='auto'` continuation is matched against
 *   `segment=1` anchors (`matched`, or human `confirmed`) of the same group;
 *   only a unique identity is adopted — ambiguous groups stay `excluded`,
 *   and `needs_review`/`confirmed`/`rejected` rows are never overwritten.
 */
export function relinkSegmentContinuations(
  subscriptionId: number,
  dramaId: number,
  now: Date = new Date(),
): number {
  const rows = all<SegmentCandidateRow>(
    `SELECT id, attachment_name, verdict, review_state, season_number, episode_number,
            air_date, part, segment_index, segment_base
       FROM candidates
      WHERE subscription_id = ? AND drama_id = ?
        AND attachment_name LIKE '%seg%'
      ORDER BY id ASC
      LIMIT ?`,
    subscriptionId,
    dramaId,
    SEGMENT_RELINK_LIMIT,
  );
  if (rows.length === 0) return 0;

  const entries = rows.map((row) => {
    const name = row.attachment_name ?? '';
    return { row, segment: parseSegment(name), group: segmentGroupKey(name) };
  });

  // Metadata backfill first, so later grouping can use `segment_base` directly.
  for (const entry of entries) {
    if (entry.segment === null || entry.group === null) continue;
    if (entry.row.segment_index === entry.segment && entry.row.segment_base === entry.group) {
      continue;
    }
    run(
      'UPDATE candidates SET segment_index = ?, segment_base = ? WHERE id = ?',
      entry.segment,
      entry.group,
      entry.row.id,
    );
  }

  const anchors = new Map<string, Map<string, SegmentIdentity>>();
  for (const entry of entries) {
    if (entry.segment !== 1 || entry.group === null) continue;
    if (entry.row.verdict !== 'matched' && entry.row.review_state !== 'confirmed') continue;
    // An anchor without any identity cannot help a continuation.
    if (entry.row.episode_number === null && entry.row.air_date === null) continue;
    const identity: SegmentIdentity = {
      seasonNumber: entry.row.season_number,
      episodeNumber: entry.row.episode_number,
      airDate: entry.row.air_date,
      part: entry.row.part === 1 || entry.row.part === 2 ? entry.row.part : null,
    };
    let bucket = anchors.get(entry.group);
    if (bucket === undefined) {
      bucket = new Map();
      anchors.set(entry.group, bucket);
    }
    bucket.set(segmentIdentityKey(identity), identity);
  }
  if (anchors.size === 0) return 0;

  let relinked = 0;
  for (const entry of entries) {
    const { row } = entry;
    if (entry.segment === null || entry.segment < 2) continue;
    if (entry.group === null) continue;
    if (row.verdict !== 'excluded' || row.review_state !== 'auto') continue;
    const bucket = anchors.get(entry.group);
    if (bucket === undefined || bucket.size !== 1) continue;
    const anchor = bucket.values().next().value as SegmentIdentity;
    const updated = run(
      `UPDATE candidates
          SET verdict = 'matched', season_number = ?, episode_number = ?, air_date = ?,
              part = ?, segment_index = ?, segment_base = ?, reason = ?, updated_at = ?
        WHERE id = ? AND verdict = 'excluded' AND review_state = 'auto'`,
      anchor.seasonNumber,
      anchor.episodeNumber,
      anchor.airDate,
      anchor.part,
      entry.segment,
      entry.group,
      `分段续传（seg${entry.segment}），随主消息并入 ${segmentIdentityLabel(anchor)}`,
      now.toISOString(),
      row.id,
    );
    if (updated.changes > 0) relinked += 1;
  }
  return relinked;
}

/**
 * Match and upsert candidates for a batch of messages. Shared by the scheduler
 * and the daily reconciliation so both use exactly the same rule semantics.
 * Returns the number of new rows plus rows whose verdict/quality changed (a rule
 * change reclassifies untouched candidates on the next scan; human decisions in
 * `review_state` are never overwritten).
 */
export function ingestCandidateMessages(
  subscription: SubscriptionRow,
  source: SourceRow,
  drama: DramaRow,
  messages: WebMessage[],
  now: Date = new Date(),
): number {
  const matchContext = buildMatchContext(subscription, drama);
  const isVariety = drama.media_type === 'variety';

  // First pass: match everything, then associate segment continuations. An
  // anchor may appear after its continuations in the scanned batch, so the
  // identity cannot be resolved inline.
  const prepared: PreparedCandidate[] = [];
  for (const message of messages) {
    for (const attachment of message.attachments) {
      const decision = matchMessage(matchContext, message, {
        attachmentKey: attachment.attachmentKey,
        fileName: attachment.fileName,
        sizeBytes: attachment.sizeBytes ?? null,
      });
      prepared.push({
        message,
        attachment,
        decision,
        segmentBase: isVariety ? segmentGroupKey(attachment.fileName) : null,
      });
    }
  }
  if (isVariety) associateSegmentContinuations(prepared);

  // First matched candidate decides the drama's naming (CAS: only while NULL).
  let varietyFormat = isVariety ? resolveDramaVarietyFormat(drama.id) : null;
  let ingested = 0;
  for (const entry of prepared) {
    const { message, attachment, decision } = entry;
    // Date identity (variety only): the air date + 上/下 part is the episode
    // identity even when a 期号 is present. The synthetic key keeps 上/下 as two
    // independent units and leaves `parsed_episode` free for audit.
    const dateIdentity = isVariety && decision.airDate !== null && decision.episodeNumber === null;
    const seasonNumber = dateIdentity ? 1 : decision.seasonNumber;
    const episodeNumber = dateIdentity
      ? dateEpisodeKey(decision.airDate as string, decision.part)
      : decision.episodeNumber;
    const reviewState = decision.verdict === 'needs_review' ? 'needs_review' : 'auto';
    // Split-期 metadata is variety-only; tv/movie keep it NULL so a stray
    // `seg1` in a TV file name never turns into multi-file semantics.
    const segmentIndex = isVariety ? decision.segment : null;
    const segmentBase = isVariety ? entry.segmentBase : null;
    const inserted = run(
      `INSERT INTO candidates
         (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
          parsed_season, parsed_episode, parsed_range_from, parsed_range_to,
          parsed_quality, parsed_collection,
          quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
          season_number, episode_number, air_date, part, segment_index, segment_base,
          first_seen_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(subscription_id, message_key, attachment_key) DO UPDATE SET
         verdict = excluded.verdict,
         reason = excluded.reason,
         quality = excluded.quality,
         parsed_season = excluded.parsed_season,
         parsed_episode = excluded.parsed_episode,
         parsed_range_from = excluded.parsed_range_from,
         parsed_range_to = excluded.parsed_range_to,
         parsed_quality = excluded.parsed_quality,
         parsed_collection = excluded.parsed_collection,
         season_number = excluded.season_number,
         episode_number = excluded.episode_number,
         air_date = excluded.air_date,
         part = excluded.part,
         segment_index = excluded.segment_index,
         segment_base = excluded.segment_base,
         updated_at = excluded.updated_at
       WHERE candidates.review_state = 'auto'
         AND (candidates.verdict <> excluded.verdict
              OR candidates.quality IS NOT excluded.quality
              OR candidates.season_number IS NOT excluded.season_number
              OR candidates.episode_number IS NOT excluded.episode_number
              OR candidates.air_date IS NOT excluded.air_date
              OR candidates.part IS NOT excluded.part
              OR candidates.segment_index IS NOT excluded.segment_index
              OR candidates.segment_base IS NOT excluded.segment_base)`,
      subscription.id,
      source.id,
      drama.id,
      message.messageKey,
      message.link ?? null,
      message.text,
      decision.parsed.season,
      dateIdentity ? null : decision.parsed.episode,
      decision.parsed.episodeRange?.from ?? null,
      decision.parsed.episodeRange?.to ?? null,
      decision.parsed.quality,
      decision.parsed.collection ? 1 : 0,
      decision.quality,
      attachment.sizeBytes ?? null,
      attachment.attachmentKey,
      attachment.fileName,
      decision.verdict,
      decision.reason,
      reviewState,
      seasonNumber,
      episodeNumber,
      // Only variety has date identity. A tv/movie post may mention a date in
      // its title/file name; persisting it here would turn episode 5/6 of the
      // same day into one synthetic date unit.
      isVariety ? decision.airDate : null,
      isVariety ? decision.part : null,
      segmentIndex,
      segmentBase,
      now.toISOString(),
      now.toISOString(),
    );
    if (inserted.changes > 0) ingested += 1;
    if (isVariety && varietyFormat === null && decision.verdict === 'matched') {
      varietyFormat = decision.airDate !== null ? 'date' : 'episode';
      run(
        `UPDATE dramas SET variety_format = ?, updated_at = ?
          WHERE id = ? AND variety_format IS NULL`,
        varietyFormat,
        now.toISOString(),
        drama.id,
      );
    }
  }

  // Historical fix: rows stored as `excluded` before this feature (or whose
  // message is no longer on a scanned page) are repaired without re-reading the
  // message, so production seg2/seg3 rows get downloaded after a restart.
  if (isVariety) relinkSegmentContinuations(subscription.id, drama.id, now);

  return ingested;
}

/* ------------------------------------- cross-source candidate reuse (C) */

/**
 * Cross-subscription message reuse (docs/implementation/cross-source-refresh-plan.md §C).
 *
 * A message another drama's scan already stored (often as `excluded` for that
 * drama) can be a perfect match for a different drama. Re-matching it against
 * *this* subscription's rules turns it into a normal candidate without waiting
 * for a cooldown or re-searching the channel. The download worker resolves the
 * channel from `candidates.source_id`, so the foreign origin is preserved.
 *
 * All knobs are read at call time (same convention as the catch-up knobs).
 */
function crossSourceIngestEnabled(): boolean {
  const raw = process.env.CROSS_SOURCE_INGEST;
  if (raw === undefined || raw.trim() === '') return true;
  return !['0', 'false', 'off', 'no'].includes(raw.trim().toLowerCase());
}

/** How far back stored messages may be reused (default 7 days). */
function crossSourceLookbackHours(): number {
  return clampEnvInt('CROSS_SOURCE_LOOKBACK_HOURS', 168, 1, 720);
}

/** Hard bound on rows read per refresh (default 500). */
function crossSourceMaxRows(): number {
  return clampEnvInt('CROSS_SOURCE_MAX_ROWS', 500, 10, 2000);
}

/** `%`, `_` and `\` in a title/alias are literals of the LIKE pattern. */
function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

/** Stored candidate row the cross-source query reads (read-only projection). */
interface CrossSourceCandidateRow {
  id: number;
  source_id: number;
  message_key: string;
  message_link: string | null;
  raw_text: string;
  parsed_season: number | null;
  parsed_episode: number | null;
  parsed_range_from: number | null;
  parsed_range_to: number | null;
  parsed_quality: string | null;
  parsed_collection: number;
  size_bytes: number | null;
  attachment_key: string;
  attachment_name: string | null;
  first_seen_at: string;
}

export interface CrossSourceRefreshResult {
  /** New candidate rows written for this drama's primary subscription. */
  ingested: number;
  /** De-duplicated stored rows examined by the matcher. */
  scrutinized: number;
}

/**
 * Reuse messages already stored for *other* dramas as candidates of this drama.
 *
 * Bounded and read-only towards the source: only rows whose `raw_text` mentions
 * the title/alias inside the lookback window are read (never a full-table scan),
 * each `(message_key, attachment_key)` is matched once, and only `matched`
 * decisions are written. Existing rows are never updated (`DO NOTHING`), so a
 * human review decision can never be overwritten.
 */
export function refreshCrossSourceCandidates(
  dramaId: number,
  now: Date = new Date(),
): CrossSourceRefreshResult {
  if (!crossSourceIngestEnabled()) return { ingested: 0, scrutinized: 0 };
  const drama = findDrama(dramaId);
  // A movie is a single resource with its own dedupe; no episode reuse.
  if (!drama || drama.media_type === 'movie') return { ingested: 0, scrutinized: 0 };
  const subscription = get<SubscriptionRow>(
    "SELECT * FROM subscriptions WHERE drama_id = ? AND kind = 'primary' AND enabled = 1 ORDER BY id ASC LIMIT 1",
    drama.id,
  );
  if (!subscription) return { ingested: 0, scrutinized: 0 };

  const titles = [...new Set(
    [drama.title, ...dramaAliases(drama.id)]
      .map((title) => String(title ?? '').trim())
      .filter((title) => title !== ''),
  )];
  if (titles.length === 0) return { ingested: 0, scrutinized: 0 };

  const lookbackHours = crossSourceLookbackHours();
  const cutoff = new Date(now.getTime() - lookbackHours * 3600_000).toISOString();
  const likeClauses = titles.map(() => "c.raw_text LIKE ? ESCAPE '\\'").join(' OR ');
  const rows = all<CrossSourceCandidateRow>(
    `SELECT c.id, c.source_id, c.message_key, c.message_link, c.raw_text,
            c.parsed_season, c.parsed_episode, c.parsed_range_from, c.parsed_range_to,
            c.parsed_quality, c.parsed_collection, c.size_bytes,
            c.attachment_key, c.attachment_name, c.first_seen_at
       FROM candidates c
      WHERE c.drama_id <> ?
        AND c.source_id IS NOT NULL
        AND c.attachment_key IS NOT NULL
        AND c.first_seen_at >= ?
        AND (${likeClauses})
      ORDER BY c.first_seen_at DESC, c.id DESC
      LIMIT ?`,
    drama.id,
    cutoff,
    ...titles.map((title) => `%${escapeLikePattern(title)}%`),
    crossSourceMaxRows(),
  );

  // The same attachment can be stored by several foreign subscriptions: match
  // each `(message_key, attachment_key)` once, with the newest stored row.
  const seen = new Set<string>();
  const unique: CrossSourceCandidateRow[] = [];
  for (const row of rows) {
    const key = `${row.message_key}\u0000${row.attachment_key}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(row);
  }

  const matchContext = buildMatchContext(subscription, drama);
  const stamp = now.toISOString();
  let ingested = 0;
  let maxEpisode = 0;
  for (const row of unique) {
    const decision = matchMessage(
      matchContext,
      {
        messageKey: row.message_key,
        link: row.message_link,
        text: row.raw_text,
        attachments: [
          {
            attachmentKey: row.attachment_key,
            fileName: row.attachment_name ?? '',
            sizeBytes: row.size_bytes,
          },
        ],
      },
      {
        attachmentKey: row.attachment_key,
        fileName: row.attachment_name ?? '',
        sizeBytes: row.size_bytes,
      },
    );
    // Ambiguous/excluded rows are silently dropped: reusing them would only add
    // `needs_review` noise to a subscription that never scanned this message.
    if (decision.verdict !== 'matched') continue;
    const inserted = run(
      `INSERT INTO candidates
         (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
          parsed_season, parsed_episode, parsed_range_from, parsed_range_to,
          parsed_quality, parsed_collection,
          quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
          season_number, episode_number, first_seen_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'matched', ?, 'auto', ?, ?, ?, ?)
       ON CONFLICT(subscription_id, message_key, attachment_key) DO NOTHING`,
      subscription.id,
      // Never the subscription's own source: the download worker resolves the
      // channel from here, and the message lives on the foreign one.
      row.source_id,
      drama.id,
      row.message_key,
      row.message_link,
      row.raw_text,
      row.parsed_season,
      row.parsed_episode,
      row.parsed_range_from,
      row.parsed_range_to,
      row.parsed_quality,
      decision.parsed.collection ? 1 : 0,
      decision.quality,
      row.size_bytes,
      row.attachment_key,
      row.attachment_name,
      decision.reason,
      decision.seasonNumber,
      decision.episodeNumber,
      stamp,
      stamp,
    );
    if (inserted.changes <= 0) continue;
    ingested += 1;
    if (decision.episodeNumber !== null) {
      maxEpisode = Math.max(maxEpisode, decision.episodeNumber);
    }
  }

  if (ingested > 0) {
    recordEvent({
      category: 'scheduler',
      refType: 'subscription',
      refId: subscription.id,
      message: `订阅 #${subscription.id} 复用其它来源消息 ${ingested} 条（最高第 ${maxEpisode} 集）`,
      data: { ingested, maxEpisode, lookbackHours },
    });
  }
  return { ingested, scrutinized: unique.length };
}

export interface SeedDiscoveredResult {
  ingested: number;
  matchedCandidates: number;
  tasksCreated: number;
  taskIds: number[];
}

/**
 * QQ size-floor acceptance: re-ingest the exact messages discovery found under
 * the new subscription, then queue their episodes immediately.
 *
 * This deliberately does not depend on the initial catch-up window: the real
 * matches may be years old and far outside the 100-page sweep. The scheduled
 * catch-up still runs later (`requestImmediateScan`) for other content; the
 * idempotency keys keep it from duplicating these tasks.
 */
export function seedDiscoveredMessages(
  subscriptionId: number,
  messages: WebMessage[],
  options: { queueMissing?: boolean } = {},
): SeedDiscoveredResult {
  const subscription = get<SubscriptionRow>(
    'SELECT * FROM subscriptions WHERE id = ?',
    subscriptionId,
  );
  if (!subscription) throw new Error('订阅规则不存在');
  const source = findSource(subscription.source_id);
  if (!source) throw new Error('订阅来源不存在');
  const drama = findDrama(subscription.drama_id);
  if (!drama) throw new Error('订阅剧集不存在');

  const now = new Date();
  const ingested = ingestCandidateMessages(subscription, source, drama, messages, now);
  const matchedCandidates = countMatchedCandidates(subscription.id);
  if (options.queueMissing === false || messages.length === 0) {
    return { ingested, matchedCandidates, tasksCreated: 0, taskIds: [] };
  }

  // Seed candidates are authoritative observations of what the source offers;
  // sync first so the aired boundary is derived from them (the messages may be
  // far older than the current head).
  const sync = syncAiredCompletion(drama.id);
  // Size-floor acceptance is an operator action: retryable terminal tasks are
  // re-queued immediately instead of waiting for the hourly backoff.
  const missing = computeMissingEpisodes(
    subscription,
    drama,
    sync.boundary.boundary,
    now,
    { manual: true },
  );
  // QQ watch tasks are manual (matches the normal immediate-scan behaviour).
  const queued = enqueueMissingTasks(subscription, drama, missing, false);
  recordEvent({
    category: 'scheduler',
    refType: 'subscription',
    refId: subscription.id,
    message: `订阅 #${subscription.id} 已导入搜索命中的小文件 ${messages.length} 条，创建任务 ${queued.created} 个`,
    data: {
      subscriptionId: subscription.id,
      dramaId: drama.id,
      seedMessages: messages.length,
      ingested,
      matchedCandidates,
      taskIds: queued.taskIds,
      discovery: 'size_accept',
    },
  });
  return {
    ingested,
    matchedCandidates,
    tasksCreated: queued.created,
    taskIds: queued.taskIds,
  };
}

/** Options of one subscription scan (scheduler tick / manual scan / QQ watch). */
export interface RunSubscriptionOptions {
  queueMissing?: boolean;
  manual?: boolean;
  fromLatest?: boolean;
  /**
   * How many older pages to read after the latest page. Explicit callers win;
   * otherwise a scheduled/manual scan advances one page and a `fromLatest`
   * scan advances none (preserves the historical task-12 behaviour).
   */
  backfillPages?: number;
  /**
   * Search-first discovery (slice 4): messages the keyword search already found
   * for this subscription. They are ingested like scanned messages in this very
   * scan, and the first-creation 100-page catch-up is skipped (tasks queued
   * immediately) because the older episodes were already located.
   */
  seedMessages?: WebMessage[];
  /** Audit only: search pages the caller read to collect the seed messages. */
  seedSearchPages?: number;
}

interface RunSubscriptionOutcome {
  scanned: number;
  ingested: number;
  /** All matched candidates of this subscription (not just new/changed rows). */
  matchedCandidates: number;
  tasksCreated: number;
  taskIds: number[];
  /** Retryable terminal tasks re-queued in place by this scan (`manual` only). */
  tasksRetried: number;
  retriedTaskIds: number[];
  upcomingCount: number;
  airedBoundary: number;
  cancelledUpcoming: number;
  mediaType: 'tv' | 'variety' | 'movie';
  /** Older pages the initial catch-up still has to read after this scan. */
  initialCatchupRemaining: number;
  /** This scan completed an active initial catch-up (tasks were queued). */
  initialCatchupFinished: boolean;
  /** Search-hit seed messages ingested by this scan (0 = no seed). */
  seedMessages: number;
  /** True when this scan skipped the first-creation catch-up (search seed). */
  skippedCatchup: boolean;
  /** Candidates reused from messages another drama's scan already stored. */
  crossIngested: number;
}

/**
 * Merge seed (search-hit) messages with the scanned pages. Seed order wins so the
 * search copy is the one ingested; duplicates are dropped by `messageKey`.
 */
function mergeSeedMessages(seed: WebMessage[], scanned: WebMessage[]): WebMessage[] {
  const seen = new Set<string>();
  const merged: WebMessage[] = [];
  for (const message of [...seed, ...scanned]) {
    if (seen.has(message.messageKey)) continue;
    seen.add(message.messageKey);
    merged.push(message);
  }
  return merged;
}

/** Scan one subscription, persist candidates, create idempotent auto tasks. */
async function runSubscription(
  subscription: SubscriptionRow,
  now: Date,
  options: RunSubscriptionOptions = {},
): Promise<RunSubscriptionOutcome> {
  const source = findSource(subscription.source_id);
  if (!source) throw new Error('订阅来源不存在');
  const drama = findDrama(subscription.drama_id);
  if (!drama) throw new Error('订阅剧集不存在');

  const adapter = getAdapter();
  const status = await adapter.status();
  if (status.state !== 'ready') {
    throw new Error(`Telegram 尚未授权（${status.state}），调度跳过`);
  }

  // Package 1 scan model:
  //  1. always read the newest page first, so a newly posted episode is never
  //     missed (this was the `fromLatest` behaviour, now the default);
  //  2. then advance the subscription's *backfill* position towards older
  //     history: one page for a scheduled/manual scan, up to `backfillPages`
  //     for an explicit caller (QQ first catch-up), none for a plain
  //     `fromLatest` scan.
  // The two positions are per subscription, so several subscriptions on the
  // same source can no longer swallow each other's episodes.
  const fromLatest = options.fromLatest === true;
  const cursorRow = ensureSubscriptionCursor(subscription, now);
  // Slice 4 (search-first): the keyword search already located the older
  // episodes, so they seed this scan and the 100-page catch-up is skipped.
  const seedMessages = options.seedMessages ?? [];
  const seedProvided = seedMessages.length > 0;
  const messages: WebMessage[] = [];
  let pages = 0;

  const latestPage = await adapter.scan({
    channelKey: source.channel_key,
    cursor: null,
    limit: DEFAULT_SCAN_LIMIT,
  });
  pages += 1;
  messages.push(...latestPage.messages);
  persistLatestCursor(subscription.id, now, latestPage.nextCursor);

  // The newest page already reaches the end of the channel: there is no older
  // history to sweep, so an initial catch-up is complete as soon as this page
  // was read (and tasks may be queued right away).
  const channelEnd = latestPage.nextCursor === null;

  // First-creation automatic catch-up (plan §3): a brand-new subscription reads
  // up to `INITIAL_CATCHUP_PAGES` older pages in batches and queues no task until
  // the sweep finishes; the finishing tick queues every discovered gap at once.
  // Movies are a single resource, so the sweep never applies to them.
  // A search seed has already located the older episodes: no sweep is needed at
  // all (the cursor row was created by `ensureSubscriptionCursor` above).
  const isMovieDrama = drama.media_type === 'movie';
  const catchUpStart =
    isMovieDrama || seedProvided
      ? 0
      : Math.max(0, Number(cursorRow.initial_catchup_remaining ?? 0));
  const wasBackfillDone = cursorRow.backfill_done === 1;
  const catchUpActive = catchUpStart > 0 && !wasBackfillDone;
  let catchUpFinished = seedProvided;
  let catchUpRemainingAfter = catchUpStart;
  if (seedProvided) persistInitialCatchupRemaining(subscription.id, 0);

  const requestedBackfill = options.backfillPages;
  const backfillBudget = catchUpActive
    ? // A `fromLatest` scan only confirms the head; the batches are read by the
      // scheduler ticks (`INITIAL_CATCHUP_BATCH_PAGES` per tick).
      fromLatest
      ? 0
      : Math.min(initialCatchupBatchPages(), catchUpStart)
    : requestedBackfill === undefined
      ? fromLatest
        ? 0
        : 1
      : Number.isFinite(requestedBackfill)
        ? Math.max(0, Math.trunc(requestedBackfill))
        : 0;

  const backfillPagesBefore = cursorRow.backfill_pages ?? 0;
  let backfillDone = wasBackfillDone;
  let backfillPagesScanned = 0;
  if (backfillBudget > 0 && !backfillDone) {
    // A never-backfilled subscription starts right after the newest page,
    // ignoring any stored seed: migration 010 used to inherit a source-level
    // cursor, which may already point *older* than the latest page and would
    // skip the messages in between forever. Resetting on `backfill_pages === 0`
    // also self-heals subscriptions created with such a stale seed.
    let backfillCursor =
      backfillPagesBefore === 0 ? latestPage.nextCursor : cursorRow.backfill_cursor;
    while (backfillCursor !== null && backfillPagesScanned < backfillBudget) {
      const backfillPage = await adapter.scan({
        channelKey: source.channel_key,
        cursor: backfillCursor,
        limit: DEFAULT_SCAN_LIMIT,
      });
      pages += 1;
      backfillPagesScanned += 1;
      messages.push(...backfillPage.messages);
      const done = backfillPage.end || backfillPage.nextCursor === null;
      backfillDone = done;
      persistBackfillCursor(
        subscription.id,
        now,
        done ? backfillCursor : backfillPage.nextCursor,
        done,
        backfillPagesBefore + backfillPagesScanned,
      );
      backfillCursor = done ? null : backfillPage.nextCursor;
    }
    if (backfillPagesScanned === 0) {
      // The latest page already reached the end of the channel: nothing older
      // to read, so the sweep is complete without re-reading the same page.
      backfillDone = true;
      persistBackfillCursor(subscription.id, now, null, true, backfillPagesBefore);
    }
  }

  if (catchUpActive) {
    if (channelEnd) {
      catchUpFinished = true;
      catchUpRemainingAfter = 0;
    } else {
      catchUpRemainingAfter = Math.max(0, catchUpStart - backfillPagesScanned);
      catchUpFinished = catchUpRemainingAfter === 0 || backfillDone;
      // Reaching the start of the channel ends the sweep even with budget left.
      if (catchUpFinished) catchUpRemainingAfter = 0;
    }
  }
  const catchUpPagesTotal = backfillPagesBefore + backfillPagesScanned;
  // Finished at the configured page cap while older history remains: the normal
  // hourly backfill keeps sweeping from here (backfill_done is still 0).
  const catchUpCapReached = catchUpFinished && !backfillDone;

  const fromLatestNote = fromLatest
    ? backfillPagesScanned === 0
      ? '（fromLatest：最新页扫描，未推进回补位）'
      : `（fromLatest：最新页扫描 + 回补 ${backfillPagesScanned} 页）`
    : '';

  // Seed (search-hit) messages join the scanned pages; `messageKey` dedupes so a
  // hit that is also on the latest page is ingested once.
  const scanMessages = seedProvided ? mergeSeedMessages(seedMessages, messages) : messages;
  const ingested = ingestCandidateMessages(subscription, source, drama, scanMessages, now);
  // Cross-subscription reuse (plan §C): messages another drama already stored
  // may match this subscription. Runs before `syncAiredCompletion` so a reused
  // episode immediately raises the aired boundary and becomes a missing episode.
  const cross = refreshCrossSourceCandidates(drama.id, now);
  const seedPrefix = seedProvided ? `搜索命中 ${seedMessages.length} 条，跳过首建回补；` : '';
  const seedEventData = seedProvided
    ? {
        discovery: 'search' as const,
        seedMessages: seedMessages.length,
        skippedCatchup: true,
        ...(options.seedSearchPages === undefined
          ? {}
          : { seedSearchPages: options.seedSearchPages }),
      }
    : {};

  // task-21 v2: persist the automatic completion decision first (watching →
  // completed / auto revert), then only the aired range is eligible for missing
  // episodes and automatic tasks.
  // variety is episodic (same path as tv); only movie takes the single-resource.
  const mediaType: 'tv' | 'variety' | 'movie' = isMovieDrama
    ? 'movie'
    : drama.media_type === 'variety'
      ? 'variety'
      : 'tv';
  // Date-named variety: 期 counting, no aired boundary, no upcoming/total checks.
  // Read after ingest so this scan's CAS (`variety_format`) is visible.
  const dateMode = mediaType === 'variety' && resolveDramaVarietyFormat(drama.id) === 'date';
  const normalNextRunAt = new Date(
    now.getTime() + Math.max(60, subscription.schedule_interval_seconds) * 1000,
  ).toISOString();
  const catchUpContinues = catchUpActive && !catchUpFinished;
  const nextRunAt = options.manual
    ? (subscription.next_run_at ?? normalNextRunAt)
    : catchUpContinues
      ? new Date(now.getTime() + initialCatchupContinueMs()).toISOString()
      : normalNextRunAt;

  // task-36 movie mode: a movie is a single resource — no aired boundary, no
  // missing/upcoming episodes, exactly one idempotent auto task.
  if (mediaType === 'movie') {
    // The initial catch-up is a TV-history sweep; a movie never needs it.
    persistInitialCatchupRemaining(subscription.id, 0);
    const coverage = computeCoverage({
      dramaId: drama.id,
      totalEpisodes: null,
      startEpisode: null,
      mediaType: 'movie',
    });
    const queued =
      options.queueMissing === false
        ? { created: 0, taskIds: [] }
        : enqueueMovieTask(subscription, drama, options.manual !== true);
    run(
      `UPDATE subscriptions
          SET last_scan_at = ?, next_run_at = ?, updated_at = ?
        WHERE id = ?`,
      now.toISOString(),
      nextRunAt,
      nowIso(),
      subscription.id,
    );
    replaceSubscriptionMissing(subscription.id, []);
    persistSourceScanState(source.id, now);
    const matchedCandidates = countMatchedCandidates(subscription.id);
    recordEvent({
      category: 'scheduler',
      refType: 'subscription',
      refId: subscription.id,
      message: `${seedPrefix}${options.manual ? '手动' : '订阅'} #${subscription.id} 电影扫描完成：${pages} 页 / ${scanMessages.length} 条消息，电影候选 ${matchedCandidates} 个，${options.manual ? '手动' : '自动'}任务 ${queued.created} 个${fromLatestNote}`,
      data: {
        ...seedEventData,
        ingested,
        crossIngested: cross.ingested,
        mediaType: 'movie',
        pages,
        backfillPagesScanned,
        manual: options.manual === true,
        taskIds: queued.taskIds,
        coverage,
        matchedCandidates,
        fromLatest,
      },
    });
    return {
      scanned: scanMessages.length,
      ingested,
      matchedCandidates,
      tasksCreated: queued.created,
      taskIds: queued.taskIds,
      tasksRetried: 0,
      retriedTaskIds: [],
      upcomingCount: 0,
      airedBoundary: 0,
      cancelledUpcoming: 0,
      mediaType: 'movie',
      initialCatchupRemaining: 0,
      initialCatchupFinished: false,
      seedMessages: seedMessages.length,
      skippedCatchup: seedProvided,
      crossIngested: cross.ingested,
    };
  }

  const sync = syncAiredCompletion(drama.id);
  const airedBoundary = sync.boundary.boundary;
  // Date mode has no aired boundary (0); cancelling "upcoming" tasks would kill
  // every date task, so it is skipped entirely.
  const cancelledUpcoming = dateMode ? 0 : cancelUpcomingAutomatedTasks(drama.id, airedBoundary);

  // `subscription_missing` is the *coverage* view, not the task queue:
  // it is the single source of truth shared with VS03's coverage/recompute
  // (aired episodes in [startEpisode..totalEpisodes] without an archived file).
  // Auto tasks are filtered separately below by candidate availability.
  const coverage = computeCoverage({
    dramaId: drama.id,
    totalEpisodes: drama.total_episodes,
    startEpisode: subscription.start_episode,
    airedBoundary,
    airedBoundarySource: sync.boundary.source,
  });
  // Retryable terminal tasks re-queued in place by this scan (manual only).
  const retriedTaskIds: number[] = [];
  const missing = computeMissingEpisodes(subscription, drama, airedBoundary, now, {
    manual: options.manual === true,
    onRetried: (taskId) => retriedTaskIds.push(taskId),
  });
  const tasksRetried = retriedTaskIds.length;
  // While the catch-up is still running nothing may be queued (plan §3); the
  // finishing tick queues every discovered gap in one batch. An explicit
  // `queueMissing:false` keeps suppressing tasks even on that finishing tick.
  const queued =
    (catchUpContinues || options.queueMissing === false)
      ? { created: 0, taskIds: [] }
      : enqueueMissingTasks(subscription, drama, missing, options.manual !== true);
  const tasksCreated = queued.created;
  if (catchUpActive) {
    persistInitialCatchupRemaining(subscription.id, catchUpFinished ? 0 : catchUpRemainingAfter);
  }
  // Size-floor acceptance is temporary: once the initial catch-up has queued its
  // batch (finished / channel end / 100-page cap, or no sweep pending at all),
  // restore the global floor. Tasks and media created by this scan are unaffected.
  if (subscription.allow_small_files === 1 && !catchUpContinues) {
    run(
      'UPDATE subscriptions SET allow_small_files = 0, updated_at = ? WHERE id = ?',
      nowIso(),
      subscription.id,
    );
    recordEvent({
      category: 'scheduler',
      refType: 'subscription',
      refId: subscription.id,
      message: `订阅 #${subscription.id} 小文件临时放行已结束，恢复最小下载体积限制`,
      data: { subscriptionId: subscription.id, tasksCreated },
    });
  }

  // Fallbacks never publish drama coverage: their `subscription_missing` stays
  // empty so the home/list missing totals keep counting the primary only.
  run(
    `UPDATE subscriptions
        SET last_scan_at = ?, next_run_at = ?, updated_at = ?
      WHERE id = ?`,
    now.toISOString(),
    nextRunAt,
    nowIso(),
    subscription.id,
  );
  replaceSubscriptionMissing(
    subscription.id,
    subscription.kind === 'fallback' ? [] : coverage.missing,
  );
  persistSourceScanState(source.id, now);
  // Hand-off to the task queue: the fallback has done its job as soon as every
  // target episode has media or a live task.
  completeFallbackIfSatisfied(subscription, drama, now);

  const matchedCandidates = countMatchedCandidates(subscription.id);
  const scanPrefix = options.manual ? '手动' : '订阅';
  const retriedNote =
    tasksRetried > 0 ? `，重新排队 ${tasksRetried} 个失败任务` : '';
  const catchUpMessage = catchUpActive
    ? catchUpFinished
      ? `${scanPrefix} #${subscription.id} 初始回补完成：累计 ${catchUpPagesTotal} 页，匹配候选 ${matchedCandidates} 个，一次性创建 ${tasksCreated} 个任务${catchUpCapReached ? '（更早历史按小时继续回补）' : ''}${retriedNote}`
      : `${scanPrefix} #${subscription.id} 初始回补中：本轮 ${pages} 页，累计 ${catchUpPagesTotal} 页，剩余 ${catchUpRemainingAfter} 页，暂不建任务${retriedNote}`
    : null;
  const scanMessage = dateMode
    ? `${seedPrefix}${scanPrefix} #${subscription.id} 扫描完成：${pages} 页 / ${scanMessages.length} 条消息，匹配候选 ${matchedCandidates} 个，已知 ${coverage.total} 期，缺 ${coverage.missingTotal} 期，${options.manual ? `手动任务 ${tasksCreated} 个` : `可自动下载 ${tasksCreated} 期`}${retriedNote}${fromLatestNote}`
    : `${seedPrefix}${scanPrefix} #${subscription.id} 扫描完成：${pages} 页 / ${scanMessages.length} 条消息，匹配候选 ${matchedCandidates} 个，已播边界 ${airedBoundary}，覆盖率缺集 ${coverage.missingTotal} 个，未播出 ${coverage.upcomingCount} 个，${options.manual ? `手动任务 ${tasksCreated} 个` : `可自动下载 ${tasksCreated} 个`}${cancelledUpcoming > 0 ? `，取消越界自动任务 ${cancelledUpcoming} 个` : ''}${retriedNote}${fromLatestNote}`;
  recordEvent({
    category: 'scheduler',
    refType: 'subscription',
    refId: subscription.id,
    message: catchUpMessage ?? scanMessage,
    data: {
      ...seedEventData,
      ingested,
      crossIngested: cross.ingested,
      missing: coverage.missing,
      downloadable: missing,
      ...(dateMode
        ? { dateMode: true, observedDates: coverage.observedDates, missingDates: coverage.missingDates }
        : {}),
      pages,
      backfillPagesScanned,
      manual: options.manual === true,
      airedBoundary,
      airedBoundarySource: sync.boundary.source,
      upcoming: coverage.upcoming,
      cancelledUpcoming,
      matchedCandidates,
      tasksRetried,
      retriedTaskIds,
      fromLatest,
      initialCatchupRemaining: catchUpRemainingAfter,
      initialCatchupFinished: catchUpFinished,
      initialCatchupPages: catchUpPagesTotal,
    },
  });

  return {
    scanned: scanMessages.length,
    ingested,
    matchedCandidates,
    tasksCreated,
    taskIds: queued.taskIds,
    tasksRetried,
    retriedTaskIds,
    upcomingCount: coverage.upcomingCount,
    airedBoundary,
    cancelledUpcoming,
    mediaType,
    initialCatchupRemaining: catchUpRemainingAfter,
    initialCatchupFinished: catchUpFinished,
    seedMessages: seedMessages.length,
    skippedCatchup: seedProvided,
    crossIngested: cross.ingested,
  };
}

/** Task states that are still waiting (never archive/publish) and safe to cancel. */
const CANCELLABLE_UPCOMING_TASK_STATES = [
  'queued',
  'retry_scheduled',
  'waiting_network',
  'waiting_storage',
  'waiting_auth',
] as const;

/**
 * task-21 v2: when the aired boundary moves, automated tasks for episodes beyond
 * it can never succeed ("尚未播出"). Cancel those waiting tasks (never `automated=0`
 * manual tasks, never downloading/verifying/archiving ones) and record an explicit
 * event so the task center explains why.
 */
function cancelUpcomingAutomatedTasks(dramaId: number, airedBoundary: number): number {
  const statePlaceholders = CANCELLABLE_UPCOMING_TASK_STATES.map(() => '?').join(', ');
  const rows = all<{ id: number; season_number: number; episode_number: number }>(
    `SELECT t.id, e.season_number, e.episode_number
       FROM download_tasks t
       JOIN episodes e ON e.id = t.episode_id
      WHERE t.drama_id = ? AND t.automated = 1
        AND t.state IN (${statePlaceholders})
        AND e.episode_number > ?
      ORDER BY t.id ASC`,
    dramaId,
    ...CANCELLABLE_UPCOMING_TASK_STATES,
    airedBoundary,
  );
  let cancelled = 0;
  for (const row of rows) {
    const message = `第${row.episode_number}集尚未播出，已跳过（已播边界=${airedBoundary}）`;
    const result = run(
      `UPDATE download_tasks
          SET state = 'cancelled', lease_owner = NULL, lease_expires_at = NULL,
              next_retry_at = NULL, error_code = 'upcoming', error_message = ?, updated_at = ?
        WHERE id = ? AND automated = 1 AND state IN (${statePlaceholders})`,
      message,
      nowIso(),
      row.id,
      ...CANCELLABLE_UPCOMING_TASK_STATES,
    );
    if (result.changes !== 1) continue;
    cancelled += 1;
    recordEvent({
      category: 'scheduler',
      severity: 'warning',
      refType: 'task',
      refId: row.id,
      message,
      data: {
        dramaId,
        season: row.season_number,
        episode: row.episode_number,
        airedBoundary,
        automated: true,
      },
    });
  }
  return cancelled;
}

/**
 * Package 1 (robustness review 风险 2): failed tasks must not permanently block
 * automatic rebuilding. Each rebuild is scheduled with exponential backoff; once
 * the budget is exhausted the task leaves the automatic loop and becomes
 * `awaiting_manual` (distinct from `needs_review`, which stays archive-conflict).
 */
export const SCHEDULER_REBUILD_BACKOFF_MS = [10 * 60_000, 60 * 60_000, 6 * 60 * 60_000] as const;
export const SCHEDULER_REBUILD_HARD_CAP = SCHEDULER_REBUILD_BACKOFF_MS.length;

function taskEpisodeRef(task: TaskRow): { season: number | null; episode: number | null } {
  if (task.episode_id === null) return { season: null, episode: null };
  const row = get<{ season_number: number; episode_number: number }>(
    'SELECT season_number, episode_number FROM episodes WHERE id = ?',
    task.episode_id,
  );
  return { season: row?.season_number ?? null, episode: row?.episode_number ?? null };
}

const FALLBACK_EVENT_CATEGORY = 'episode.fallback';

function fallbackTargetKey(target: FallbackEpisodeTarget): string {
  return `${target.season}x${target.episode}`;
}

function fallbackTargetLabel(target: FallbackEpisodeTarget): string {
  return `S${String(target.season).padStart(2, '0')}E${String(target.episode).padStart(2, '0')}`;
}

/**
 * `true` when this source already failed for the episode: it has no usable
 * candidate and at least one retired (rejected/excluded) candidate. A source
 * with no candidate at all is not written off — it may simply not have been
 * scanned yet or may post the episode later.
 */
function sourceExhaustedForTarget(
  dramaId: number,
  sourceId: number,
  target: FallbackEpisodeTarget,
): boolean {
  const rows = all<{ review_state: string; verdict: string }>(
    `SELECT review_state, verdict FROM candidates
      WHERE drama_id = ? AND source_id = ? AND episode_number = ?
        AND COALESCE(season_number, 1) = ?`,
    dramaId,
    sourceId,
    target.episode,
    target.season,
  );
  if (rows.length === 0) return false;
  const usable = rows.some((row) => row.verdict === 'matched' || row.review_state === 'confirmed');
  if (usable) return false;
  return rows.some((row) => row.review_state === 'rejected' || row.verdict === 'excluded');
}

/**
 * Per-episode automatic source fallback (docs/implementation/episode-fallback-plan.md).
 *
 * Called after an exhausted task was retired. The primary subscription is never
 * touched: up to `FALLBACK_MAX_SOURCES` other configured sources get a short-lived
 * `kind='fallback'` subscription that only tracks the failed episode. A source
 * whose only candidate for this episode was already retired is never revived, so
 * the chain always shrinks and cannot loop.
 */
function ensureFallbackSubscriptions(
  task: TaskRow,
  candidate: CandidateRow | undefined,
  ref: { season: number | null; episode: number | null },
  now: Date,
): void {
  if (task.drama_id === null || ref.season === null || ref.episode === null) return;
  const drama = findDrama(task.drama_id);
  // A movie is a single resource, not an episode gap.
  if (!drama || drama.media_type === 'movie') return;
  // Date-named variety fallbacks are disabled (plan §4): a per-episode fallback
  // target has no meaning for date units, so the task stays on the manual path.
  if (drama.media_type === 'variety' && resolveDramaVarietyFormat(drama.id) === 'date') return;
  const primary = get<SubscriptionRow>(
    "SELECT * FROM subscriptions WHERE drama_id = ? AND kind = 'primary' ORDER BY id ASC LIMIT 1",
    drama.id,
  );
  if (!primary) return;

  const target: FallbackEpisodeTarget = { season: ref.season, episode: ref.episode };
  const targetLabel = fallbackTargetLabel(target);
  const failedSourceId = candidate?.source_id ?? null;

  // The failing source must stop scanning: a retired fallback is disabled and
  // loses its targets so the next retirement can never re-enable it.
  if (candidate) {
    const failed = get<SubscriptionRow>(
      'SELECT * FROM subscriptions WHERE id = ?',
      candidate.subscription_id,
    );
    if (failed && failed.kind === 'fallback' && failed.enabled === 1) {
      run(
        `UPDATE subscriptions
            SET enabled = 0, updated_at = ?
          WHERE id = ? AND kind = 'fallback'`,
        nowIso(),
        failed.id,
      );
      replaceSubscriptionFallbackEpisodes(failed.id, []);
      recordEvent({
        category: FALLBACK_EVENT_CATEGORY,
        severity: 'warning',
        refType: 'subscription',
        refId: failed.id,
        message: `备用订阅 #${failed.id} 补集失败，已停用（来源 #${failed.source_id}）`,
        data: { subscriptionId: failed.id, dramaId: drama.id, ...target },
      });
    }
  }

  // The episode may have been filled by another source (or a manual task) while
  // this task was retrying: no fallback is needed then.
  if (
    hasMedia(drama.id, target.season, target.episode) ||
    hasLiveTask(drama.id, target.season, target.episode)
  ) {
    return;
  }

  const sources = all<{ id: number; title: string }>(
    'SELECT id, title FROM sources WHERE id != ? AND id != ? ORDER BY id ASC',
    primary.source_id,
    failedSourceId ?? -1,
  ).slice(0, fallbackMaxSources());

  const enabledSources: { id: number; title: string }[] = [];
  const primaryInclude = subscriptionKeywords(primary.id, 'include');
  const primaryExclude = subscriptionKeywords(primary.id, 'exclude');
  for (const source of sources) {
    const existing = get<SubscriptionRow>(
      'SELECT * FROM subscriptions WHERE drama_id = ? AND source_id = ?',
      drama.id,
      source.id,
    );
    if (existing) {
      const targets = parseFallbackEpisodes(existing.id);
      // A source whose only candidate for this episode was rejected by an
      // earlier retirement has already failed: reviving it would recreate the
      // loop the disable prevents. A source that merely stopped scanning
      // (another subscription held a live task, or it finished) stays eligible.
      if (sourceExhaustedForTarget(drama.id, source.id, target)) continue;
      if (!targets.some((item) => fallbackTargetKey(item) === fallbackTargetKey(target))) {
        targets.push(target);
      }
      run(
        `UPDATE subscriptions
            SET kind = 'fallback', enabled = 1,
                quality_pref = ?, start_episode = ?,
                schedule_interval_seconds = ?, timezone = ?, next_run_at = NULL, updated_at = ?
          WHERE id = ?`,
        primary.quality_pref,
        primary.start_episode,
        primary.schedule_interval_seconds,
        primary.timezone,
        nowIso(),
        existing.id,
      );
      replaceSubscriptionKeywords(existing.id, 'include', primaryInclude);
      replaceSubscriptionKeywords(existing.id, 'exclude', primaryExclude);
      replaceSubscriptionFallbackEpisodes(existing.id, targets);
    } else {
      const inserted = run(
        `INSERT INTO subscriptions
           (drama_id, source_id, quality_pref, start_episode,
            schedule_interval_seconds, timezone, enabled, rule_version, last_scan_at,
            next_run_at, kind, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, 1, NULL, NULL, 'fallback', ?, ?)`,
        drama.id,
        source.id,
        primary.quality_pref,
        primary.start_episode,
        primary.schedule_interval_seconds,
        primary.timezone,
        nowIso(),
        nowIso(),
      );
      replaceSubscriptionKeywords(inserted.lastInsertRowid, 'include', primaryInclude);
      replaceSubscriptionKeywords(inserted.lastInsertRowid, 'exclude', primaryExclude);
      replaceSubscriptionFallbackEpisodes(inserted.lastInsertRowid, [target]);
    }
    enabledSources.push(source);
  }

  if (enabledSources.length === 0) {
    recordEvent({
      category: FALLBACK_EVENT_CATEGORY,
      severity: 'warning',
      refType: 'task',
      refId: task.id,
      message: `任务 #${task.id} 退休（${targetLabel}）无可用的备用源`,
      data: { taskId: task.id, dramaId: drama.id, ...target, failedSourceId },
    });
    return;
  }
  recordEvent({
    category: FALLBACK_EVENT_CATEGORY,
    severity: 'warning',
    refType: 'task',
    refId: task.id,
    message: `任务 #${task.id} 退休，已自动开启备用源补集：来源 ${enabledSources.map((source) => source.title).join('/')}，目标 ${targetLabel}`,
    data: {
      taskId: task.id,
      dramaId: drama.id,
      ...target,
      primarySourceId: primary.source_id,
      failedSourceId,
      fallbackSourceIds: enabledSources.map((source) => source.id),
      fallbackSourceNames: enabledSources.map((source) => source.title),
    },
  });
}

/**
 * Disable a fallback subscription once every target episode has media or a live
 * task. Tasks download independently, so a live task is a complete hand-off.
 */
function completeFallbackIfSatisfied(
  subscription: SubscriptionRow,
  drama: DramaRow,
  now: Date,
): void {
  if (subscription.kind !== 'fallback') return;
  const targets = parseFallbackEpisodes(subscription.id);
  if (targets.length === 0) return;
  const satisfied = targets.every(
    (target) =>
      hasMedia(drama.id, target.season, target.episode) ||
      hasLiveTask(drama.id, target.season, target.episode),
  );
  if (!satisfied) return;
  const result = run(
    `UPDATE subscriptions
        SET enabled = 0, updated_at = ?
      WHERE id = ? AND kind = 'fallback'`,
    nowIso(),
    subscription.id,
  );
  if (result.changes !== 1) return;
  replaceSubscriptionFallbackEpisodes(subscription.id, []);
  recordEvent({
    category: FALLBACK_EVENT_CATEGORY,
    severity: 'info',
    refType: 'subscription',
    refId: subscription.id,
    message: `备用订阅 #${subscription.id} 目标集已全部有任务/媒体，已自动停用`,
    data: { subscriptionId: subscription.id, dramaId: drama.id, targets },
  });
}

/**
 * A fallback stops scanning as soon as its target has a live task, but that
 * task can still fail. Subscription-driven retirement only runs while a
 * subscription scans, so disabled fallbacks get a small sweep here: their failed
 * tasks follow the same backoff → retire loop, and an exhausted one advances the
 * episode to the next source (`ensureFallbackSubscriptions`).
 */
function sweepDisabledFallbackTasks(now: Date): void {
  const rows = all<TaskRow>(
    `SELECT t.* FROM download_tasks t
       JOIN candidates c ON c.id = t.candidate_id
       JOIN subscriptions s ON s.id = c.subscription_id
      WHERE t.state = 'failed' AND s.kind = 'fallback' AND s.enabled = 0
      ORDER BY t.id ASC
      LIMIT 20`,
  );
  for (const task of rows) rebuildFailedTaskOrEscalate(task, now);
}

/** Candidate reason written when an exhausted task's auto candidate is retired. */
export const RETIRED_CANDIDATE_REASON = '自动重试 3 次仍失败，已停用该候选（等待新的候选/来源）';

/**
 * Retire a task whose scheduler rebuild budget is exhausted.
 *
 * User policy (2026-10-29): an automatically-managed task that failed more than
 * `SCHEDULER_REBUILD_HARD_CAP` times is deleted so it can never block the
 * episode forever, and the candidate that fed it is disabled so the next scan
 * does not immediately rebuild the same bad attachment.
 *
 * Human decisions win: a candidate the operator confirmed (`review_state` other
 * than `auto`) is never disabled and the task keeps the `awaiting_manual` path.
 * Returns `true` when the task was retired.
 */
function retireExhaustedTask(task: TaskRow, now: Date): boolean {
  const candidate =
    task.candidate_id === null
      ? undefined
      : get<CandidateRow>('SELECT * FROM candidates WHERE id = ?', task.candidate_id);
  if (candidate && candidate.review_state !== 'auto') return false;
  const ref = taskEpisodeRef(task);
  const rebuilds = task.scheduler_rebuilds ?? 0;
  const deleted = transaction(() => {
    if (candidate) {
      run(
        `UPDATE candidates
            SET verdict = 'excluded', review_state = 'rejected', reason = ?, updated_at = ?
          WHERE id = ? AND review_state = 'auto'`,
        RETIRED_CANDIDATE_REASON,
        now.toISOString(),
        candidate.id,
      );
    }
    return run('DELETE FROM download_tasks WHERE id = ? AND state = ?', task.id, task.state);
  });
  if (deleted.changes !== 1) return false;
  // The staging directory belongs to the task; its removal is best-effort (an
  // operator may have mounted it read-only) and must never fail the scan.
  try {
    rmSync(path.join(getSettings().downloadsDir, `task-${task.id}`), {
      recursive: true,
      force: true,
    });
  } catch {
    /* best effort */
  }
  recordEvent({
    category: 'task.retired',
    severity: 'warning',
    refType: 'task',
    refId: task.id,
    message: candidate
      ? `任务 #${task.id} 自动重试 ${rebuilds} 次仍失败，已自动删除并停用候选（等待新的候选/来源）`
      : `任务 #${task.id} 自动重试 ${rebuilds} 次仍失败，已自动删除（无候选，等待新的候选/来源）`,
    data: {
      taskId: task.id,
      dramaId: task.drama_id,
      season: ref.season,
      episode: ref.episode,
      rebuilds,
      candidateId: candidate?.id ?? null,
      candidateRetired: candidate !== undefined,
    },
  });
  // Per-episode fallback (migration 015): a retired TV episode is retried from
  // other configured sources; the primary subscription stays untouched.
  ensureFallbackSubscriptions(task, candidate, ref, now);
  return true;
}

/**
 * Re-queue one `failed` task with backoff, or escalate it to `awaiting_manual`
 * once the rebuild budget is exhausted. An exhausted task with an auto candidate
 * is retired instead (see `retireExhaustedTask`); one with a human-confirmed
 * candidate is intentionally left in manual handling.
 */
function rebuildFailedTaskOrEscalate(task: TaskRow, now: Date): void {
  // `failed` and `needs_review(media_invalid)` are safe to rebuild: the staged
  // bytes are gone/useless. Other review codes stay out of the automatic loop.
  if (!isScanRetryableTask(task)) return;
  const rebuilds = task.scheduler_rebuilds ?? 0;
  if (rebuilds >= SCHEDULER_REBUILD_HARD_CAP) {
    if (retireExhaustedTask(task, now)) return;
    const ref = taskEpisodeRef(task);
    const row = transitionTask(task, {
      state: 'awaiting_manual',
      nextRetryAt: null,
      leaseOwner: null,
      leaseExpiresAt: null,
    });
    if (!row) return;
    recordEvent({
      category: 'task.awaiting_manual',
      severity: 'warning',
      refType: 'task',
      refId: task.id,
      message: `任务 #${task.id} 自动重建次数用尽（${rebuilds} 次），转人工处理`,
      data: {
        taskId: task.id,
        dramaId: task.drama_id,
        season: ref.season,
        episode: ref.episode,
        attempts: row.attempts,
        rebuilds,
      },
    });
    return;
  }
  const delayMs = SCHEDULER_REBUILD_BACKOFF_MS[rebuilds] as number;
  const nextRetryAt = new Date(now.getTime() + delayMs).toISOString();
  const row = transitionTask(task, {
    state: 'retry_scheduled',
    nextRetryAt,
    // A rebuild gets a fresh per-attempt failure budget; the rebuild counter is
    // the outer hard cap. The previous attempt's error no longer applies.
    errorCode: null,
    errorMessage: null,
    hardFailures: 0,
    networkRetries: 0,
    recoveryRetries: 0,
    schedulerRebuilds: rebuilds + 1,
    leaseOwner: null,
    leaseExpiresAt: null,
  });
  if (!row) return;
  recordEvent({
    category: 'scheduler',
    severity: 'warning',
    refType: 'task',
    refId: task.id,
    message: `任务 #${task.id} 失败后自动重建（第 ${rebuilds + 1}/${SCHEDULER_REBUILD_HARD_CAP} 次），计划于 ${nextRetryAt} 重试`,
    data: { taskId: task.id, rebuilds: rebuilds + 1 },
  });
}

/**
 * Downloadable gaps: episodes that (a) have a matched/confirmed candidate in
 * this subscription, (b) are within the aired boundary, (c) have no archived
 * file, and (d) have no live task yet.
 * This is deliberately different from `subscription_missing` (coverage
 * view, written by `computeCoverage()`): a coverage gap that never appeared in
 * the channel cannot be downloaded, so it must not become a task.
 *
 * Split-期 variety (plan §5.1): a unit is one episode row but may have several
 * observed segments. Expected segments are the distinct `segment_index` values
 * of this subscription's matched/confirmed candidates (no segment marker = 1);
 * one missing item is returned per observed-but-not-archived segment.
 *
 * A `failed` task no longer suppresses the episode: it is re-queued with
 * backoff (or escalated to `awaiting_manual`) instead of being skipped forever.
 */
export interface MissingEpisodeScanOptions {
  /**
   * Explicit user scan: a retryable terminal task is re-queued immediately
   * (no backoff, no new row). Scheduled scans keep the backoff/retirement policy.
   */
  manual?: boolean;
  /** Called with the task id of every retryable task this scan re-queued. */
  onRetried?: (taskId: number) => void;
}

export function computeMissingEpisodes(
  subscription: SubscriptionRow,
  drama: DramaRow,
  airedBoundary: number,
  now: Date = new Date(),
  options: MissingEpisodeScanOptions = {},
): MissingEpisode[] {
  const rows = all<CandidateRow>(
    `SELECT * FROM candidates
     WHERE subscription_id = ?
       AND episode_number IS NOT NULL
       AND (verdict = 'matched' OR review_state = 'confirmed')
     ORDER BY season_number ASC, episode_number ASC`,
    subscription.id,
  );
  // A fallback subscription exists only for the episodes recorded on it: any
  // other candidate it happens to ingest must never become a task.
  const fallbackTargets =
    subscription.kind === 'fallback'
      ? new Set(parseFallbackEpisodes(subscription.id).map(fallbackTargetKey))
      : null;

  // Archived segments of every unit of this drama in one grouped query. Merge
  // products are NOT segment rows (plan §11.3); their coverage is read below.
  const archivedByUnit = new Map<string, Set<number>>();
  for (const row of all<{ season_number: number; episode_number: number; segment: number }>(
    `SELECT e.season_number AS season_number,
            e.episode_number AS episode_number,
            COALESCE(m.segment_index, 1) AS segment
       FROM media_files m
       JOIN episodes e ON e.id = m.episode_id
      WHERE m.drama_id = ? AND m.verify_state <> 'missing'
        AND m.merged_at IS NULL
      GROUP BY e.season_number, e.episode_number, COALESCE(m.segment_index, 1)`,
    drama.id,
  )) {
    const key = `${Number(row.season_number)}x${Number(row.episode_number)}`;
    let bucket = archivedByUnit.get(key);
    if (bucket === undefined) {
      bucket = new Set<number>();
      archivedByUnit.set(key, bucket);
    }
    bucket.add(Number(row.segment));
  }

  // Merged coverage: a usable merge product covers segments `1..mergedCount`.
  const mergedByUnit = new Map<string, number>();
  for (const row of all<{
    season_number: number;
    episode_number: number;
    merged_count: number;
  }>(
    `SELECT e.season_number AS season_number,
            e.episode_number AS episode_number,
            MAX(m.merged_segment_count) AS merged_count
       FROM media_files m
       JOIN episodes e ON e.id = m.episode_id
      WHERE m.drama_id = ? AND m.verify_state <> 'missing'
        AND m.merged_at IS NOT NULL AND m.merged_segment_count IS NOT NULL
      GROUP BY e.season_number, e.episode_number`,
    drama.id,
  )) {
    const count = Number(row.merged_count);
    if (!Number.isFinite(count) || count <= 0) continue;
    mergedByUnit.set(
      `${Number(row.season_number)}x${Number(row.episode_number)}`,
      Math.trunc(count),
    );
  }

  interface CandidateUnit {
    season: number;
    episode: number;
    airDate: string | null;
    part: number | null;
    isDateUnit: boolean;
    segments: Set<number>;
  }
  const units = new Map<string, CandidateUnit>();
  for (const candidate of rows) {
    const season = candidate.season_number ?? 1;
    const episode = candidate.episode_number as number;
    // Date-named variety units (synthetic episode key) are counted by 期: they
    // skip the 集-number window/boundary/total checks entirely (plan §4).
    // Defence in depth: only a variety drama may use date identity, so legacy /
    // externally written `air_date` rows on a tv/movie drama stay normal episodes.
    const isDateUnit = drama.media_type === 'variety' && candidate.air_date !== null;
    const key = `${season}x${episode}`;
    let unit = units.get(key);
    if (unit === undefined) {
      unit = {
        season,
        episode,
        airDate: isDateUnit ? candidate.air_date : null,
        part: isDateUnit ? (candidate.part ?? null) : null,
        isDateUnit,
        segments: new Set<number>(),
      };
      units.set(key, unit);
    }
    // Fallback targets are explicit episodes only; they keep the historical
    // one-task-per-episode behaviour (segment 1, no multi-segment fan-out).
    unit.segments.add(
      fallbackTargets ? 1 : normalizeSegmentIndex(candidate.segment_index),
    );
  }

  const missing: MissingEpisode[] = [];
  for (const [unitKeyValue, unit] of units) {
    // A fallback subscription targets explicit episodes only; date units are not
    // part of that per-episode flow.
    if (fallbackTargets && (unit.isDateUnit || !fallbackTargets.has(unitKeyValue))) continue;
    if (!unit.isDateUnit) {
      if (subscription.start_episode !== null && unit.episode < subscription.start_episode) continue;
      // Unaired episodes must never be queued (task-21 v2).
      if (unit.episode > airedBoundary) continue;
      if (drama.total_episodes !== null && unit.episode > drama.total_episodes) continue;
    }
    const archived = archivedByUnit.get(unitKeyValue) ?? new Set<number>();
    const mergedCount = mergedByUnit.get(unitKeyValue) ?? 0;
    const segments = [...unit.segments].sort((left, right) => left - right);
    for (const segment of segments) {
      if (archived.has(segment) || segment <= mergedCount) continue;
      const idempotencyKey = unitTaskIdempotencyKey(subscription.id, {
        season: unit.season,
        episode: unit.episode,
        airDate: unit.airDate,
        part: unit.part,
        segment,
      });
      const existingTask = get<TaskRow>(
        'SELECT * FROM download_tasks WHERE idempotency_key = ?',
        idempotencyKey,
      );
      // A failed / media-invalid terminal task is not live: the scan may own the
      // episode again. An explicit user scan re-queues it right away; a scheduled
      // scan follows the 10m/1h/6h rebuild backoff (and retirement at the cap).
      if (existingTask && isScanRetryableTask(existingTask)) {
        if (options.manual === true) {
          const retried = retryTask(existingTask.id);
          if (retried.ok) options.onRetried?.(existingTask.id);
        } else {
          rebuildFailedTaskOrEscalate(existingTask, now);
        }
        continue;
      }
      // Legacy cleanup (plan §3.2): `hasLiveTask` counts `awaiting_manual` as live,
      // so an exhausted legacy task would keep the episode tracked forever. Retire
      // it once its rebuild budget is spent; a human-confirmed candidate keeps the
      // task in manual handling.
      if (
        existingTask?.state === 'awaiting_manual' &&
        (existingTask.scheduler_rebuilds ?? 0) >= SCHEDULER_REBUILD_HARD_CAP
      ) {
        retireExhaustedTask(existingTask, now);
        // Never queue in the scan that retired (or preserved) the task.
        continue;
      }
      if (hasLiveTask(drama.id, unit.season, unit.episode, segment)) continue;
      if (existingTask) {
        // `failed` is retryable now; every other state (queued/downloading/...)
        // already represents a tracked episode.
        rebuildFailedTaskOrEscalate(existingTask, now);
        continue;
      }
      // Keep the historical `{season, episode}` shape for 期号/集号 gaps; date
      // units additionally carry their air date and 上/下 part. Segment 1 omits
      // the field so single-file callers keep the old object shape.
      const base: MissingEpisode = unit.isDateUnit
        ? { season: unit.season, episode: unit.episode, airDate: unit.airDate, part: unit.part }
        : { season: unit.season, episode: unit.episode };
      missing.push(segment >= 2 ? { ...base, segment } : base);
    }
  }
  return missing;
}

/**
 * Unit idempotency key shared by the scheduler, manual download and reconcile
 * (plan §5.2). Segment 1 keeps the historical key; segment >= 2 appends
 * `:seg{N}` so every segment of the same 期 gets its own task.
 */
export function unitTaskIdempotencyKey(
  subscriptionId: number,
  item: {
    season: number;
    episode: number;
    airDate?: string | null;
    part?: number | null;
    segment?: number | null;
  },
): string {
  const segment = normalizeSegmentIndex(item.segment);
  const segmentSuffix = segment >= 2 ? `:seg${segment}` : '';
  if (item.airDate !== null && item.airDate !== undefined) {
    return `subscription:${subscriptionId}:date:${item.airDate}:${item.part ?? 0}${segmentSuffix}`;
  }
  return `subscription:${subscriptionId}:episode:${item.season}x${item.episode}${segmentSuffix}`;
}

function hasMedia(
  dramaId: number,
  season: number,
  episode: number,
  segment = 1,
): boolean {
  const normalized = normalizeSegmentIndex(segment);
  const row = get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM media_files m
     JOIN episodes e ON e.id = m.episode_id
     WHERE m.drama_id = ? AND e.season_number = ? AND e.episode_number = ?
       AND m.verify_state <> 'missing'
       AND (COALESCE(m.segment_index, 1) = ?
            OR (? = 1 AND m.merged_at IS NOT NULL))`,
    dramaId,
    season,
    episode,
    normalized,
    normalized,
  );
  return Number(row?.n ?? 0) > 0;
}

function hasLiveTask(
  dramaId: number,
  season: number,
  episode: number,
  segment = 1,
): boolean {
  // A local terminal state (`failed`, `needs_review(media_invalid)`) does not own
  // the episode: the scan re-queues it with backoff (`isScanRetryableTask`).
  // `cancelled` and the other review codes stay exactly as before.
  const rows = all<Pick<TaskRow, 'id' | 'state' | 'error_code'>>(
    `SELECT t.id, t.state, t.error_code FROM download_tasks t
     JOIN episodes e ON e.id = t.episode_id
     WHERE t.drama_id = ? AND e.season_number = ? AND e.episode_number = ?
       AND COALESCE(t.segment_index, 1) = ?
     ORDER BY t.id ASC
     LIMIT 20`,
    dramaId,
    season,
    episode,
    normalizeSegmentIndex(segment),
  );
  return rows.some((row) => row.state !== 'cancelled' && !isScanRetryableTask(row));
}

function enqueueMissingTasks(
  subscription: SubscriptionRow,
  drama: DramaRow,
  missing: MissingEpisode[],
  automated = true,
): { created: number; taskIds: number[] } {
  let created = 0;
  const taskIds: number[] = [];
  for (const item of missing) {
    const candidate = pickBestCandidate(subscription.id, item);
    if (!candidate) continue;
    const airDate = item.airDate ?? null;
    const part = item.part ?? null;
    const segment = item.segment ?? 1;
    // Date units keep the synthetic season/episode as the task anchor; the date
    // itself is written onto the episode row and drives the media name.
    const episode = ensureEpisode(drama.id, item.season, item.episode, airDate, part);
    const targetPath = candidateRelativeTargetPath(candidate, drama, item.season, item.episode, {
      airDate,
      part,
      segment,
    });
    const result = createTask({
      idempotencyKey: unitTaskIdempotencyKey(subscription.id, {
        season: item.season,
        episode: item.episode,
        airDate,
        part,
        segment,
      }),
      candidateId: candidate.id,
      episodeId: episode.id,
      dramaId: drama.id,
      targetPath,
      targetQuality: candidate.quality,
      // TV/movie rows stay segment-free (no multi-file semantics); variety
      // persists the segment (1 for single-file units too).
      segmentIndex: drama.media_type === 'variety' ? segment : null,
      automated,
    });
    if (!result.duplicate) {
      created += 1;
      taskIds.push(result.task.id);
    }
  }
  return { created, taskIds };
}

/** Quality preference of a subscription (`null` = no preference at all). */
function subscriptionQualityPref(subscriptionId: number): Quality | null {
  const row = get<{ quality_pref: string | null }>(
    'SELECT quality_pref FROM subscriptions WHERE id = ?',
    subscriptionId,
  );
  const raw = row?.quality_pref ?? null;
  return raw === null ? null : (normalizeQuality(raw) ?? null);
}

/** True while the subscription temporarily bypasses the global size floor. */
function subscriptionAllowsSmallFiles(subscriptionId: number): boolean {
  const row = get<{ allow_small_files: number }>(
    'SELECT allow_small_files FROM subscriptions WHERE id = ?',
    subscriptionId,
  );
  return Number(row?.allow_small_files ?? 0) === 1;
}

/**
 * Best candidate for one episode. Ordering (see `compareCandidatesByPreference`):
 * preferred quality → downgrade chain (2160p → 1080p → 720p → 480p) → upgrades →
 * unlabelled; ties go to the **largest file**, then the newest post.
 *
 * The window is deliberately wide (100 rows): ranking happens in JS because the
 * preference order is not expressible as a simple SQL sort, and a small LIMIT
 * would silently hide the 4K post behind newer 1080p ones.
 */
export function pickBestCandidate(
  subscriptionId: number,
  item: MissingEpisode,
): CandidateRow | null {
  const segment = normalizeSegmentIndex(item.segment);
  const rows = all<CandidateRow>(
    `SELECT * FROM candidates
     WHERE subscription_id = ? AND season_number = ? AND episode_number = ?
       AND COALESCE(segment_index, 1) = ?
       AND (verdict = 'matched' OR review_state = 'confirmed')
     ORDER BY updated_at DESC
     LIMIT 100`,
    subscriptionId,
    item.season,
    item.episode,
    segment,
  );
  if (rows.length === 0) return null;
  const pref = subscriptionQualityPref(subscriptionId);
  const minBytes = subscriptionAllowsSmallFiles(subscriptionId) ? 0 : minDownloadSizeBytes();
  const eligible = rows.filter(
    (row) => minBytes <= 0 || row.size_bytes === null || row.size_bytes >= minBytes,
  );
  if (eligible.length === 0) return null;
  return eligible.sort((a, b) =>
    compareCandidatesByPreference(
      { quality: a.quality, sizeBytes: a.size_bytes, updatedAt: a.updated_at },
      { quality: b.quality, sizeBytes: b.size_bytes, updatedAt: b.updated_at },
      pref,
    ),
  )[0] as CandidateRow;
}

/* ---------------------------------------------------------------- movie mode */

/** Best matched/confirmed movie candidate of a subscription (no episode number). */
export function pickMovieCandidate(subscriptionId: number): CandidateRow | null {
  const rows = all<CandidateRow>(
    `SELECT * FROM candidates
     WHERE subscription_id = ? AND (verdict = 'matched' OR review_state = 'confirmed')
     ORDER BY updated_at DESC
     LIMIT 100`,
    subscriptionId,
  );
  if (rows.length === 0) return null;
  const pref = subscriptionQualityPref(subscriptionId);
  const minBytes = subscriptionAllowsSmallFiles(subscriptionId) ? 0 : minDownloadSizeBytes();
  const eligible = rows.filter(
    (row) => minBytes <= 0 || row.size_bytes === null || row.size_bytes >= minBytes,
  );
  if (eligible.length === 0) return null;
  return eligible.sort((left, right) =>
    compareCandidatesByPreference(
      { quality: left.quality, sizeBytes: left.size_bytes, updatedAt: left.updated_at },
      { quality: right.quality, sizeBytes: right.size_bytes, updatedAt: right.updated_at },
      pref,
    ),
  )[0] as CandidateRow;
}

/** Best movie candidate for a drama (manual download endpoint support). */
export function findMovieCandidateForDrama(dramaId: number): CandidateRow | null {
  const subscription = get<{ id: number }>(
    'SELECT id FROM subscriptions WHERE drama_id = ? ORDER BY id ASC LIMIT 1',
    dramaId,
  );
  return subscription ? pickMovieCandidate(subscription.id) : null;
}

function hasMovieMedia(dramaId: number): boolean {
  const row = get<{ n: number }>('SELECT COUNT(*) AS n FROM media_files WHERE drama_id = ?', dramaId);
  return Number(row?.n ?? 0) > 0;
}

function hasLiveMovieTask(dramaId: number): boolean {
  // Same rule as `hasLiveTask`: a media-invalid/failed movie task may be revived
  // by the manual movie endpoint, so it must not look "live" forever.
  const rows = all<Pick<TaskRow, 'id' | 'state' | 'error_code'>>(
    `SELECT id, state, error_code FROM download_tasks
      WHERE drama_id = ? ORDER BY id ASC LIMIT 20`,
    dramaId,
  );
  return rows.some((row) => row.state !== 'cancelled' && !isScanRetryableTask(row));
}

/**
 * task-36: exactly one idempotent task per subscription (`subscription:{id}:movie`).
 * Skipped when the movie is already archived or a live task exists.
 */
function enqueueMovieTask(
  subscription: SubscriptionRow,
  drama: DramaRow,
  automated: boolean,
): { created: number; taskIds: number[] } {
  if (hasMovieMedia(drama.id) || hasLiveMovieTask(drama.id)) return { created: 0, taskIds: [] };
  const candidate = pickMovieCandidate(subscription.id);
  if (!candidate) return { created: 0, taskIds: [] };
  const anchor = ensureEpisode(drama.id, 1, 1);
  const targetPath = candidateRelativeTargetPath(candidate, drama, 1, 1);
  const result = createTask({
    idempotencyKey: `subscription:${subscription.id}:movie`,
    candidateId: candidate.id,
    episodeId: anchor.id,
    dramaId: drama.id,
    targetPath,
    targetQuality: candidate.quality,
    automated,
  });
  return result.duplicate ? { created: 0, taskIds: [] } : { created: 1, taskIds: [result.task.id] };
}

export type MovieDownloadErrorCode =
  | 'not_movie'
  | 'no_subscription'
  | 'no_candidate'
  | 'already_have'
  | 'active_task';

export interface MovieDownloadResult {
  ok: boolean;
  code?: MovieDownloadErrorCode;
  message: string;
  taskId?: number;
  created?: boolean;
  targetPath?: string;
  task?: TaskDTO;
}

/**
 * task-36 manual movie download: one-click create (or reuse) the single resource
 * task. The movie file is anchored to the internal S01E01 episode row because
 * `media_files.episode_id` is NOT NULL (UI hides episode semantics for movies).
 */
export function startMovieDownload(
  dramaId: number,
  options: { automated?: boolean } = {},
): MovieDownloadResult {
  const drama = findDrama(dramaId);
  if (!drama) return { ok: false, code: 'not_movie', message: '剧集不存在' };
  if (drama.media_type !== 'movie') {
    return {
      ok: false,
      code: 'not_movie',
      message: '该剧不是电影类型（mediaType=movie），请使用剧集下载接口',
    };
  }
  const subscription = findSubscriptionByDrama(dramaId);
  if (!subscription) {
    return { ok: false, code: 'no_subscription', message: '请先保存该剧的订阅规则（来源与匹配规则）' };
  }
  if (hasMovieMedia(dramaId)) {
    return { ok: false, code: 'already_have', message: '该电影已入库，无需重复下载' };
  }
  if (hasLiveMovieTask(dramaId)) {
    const existing = get<{ id: number }>(
      `SELECT id FROM download_tasks WHERE drama_id = ? AND state NOT IN ('failed', 'cancelled') ORDER BY id ASC LIMIT 1`,
      dramaId,
    );
    return {
      ok: false,
      code: 'active_task',
      message: '该电影已有进行中的下载任务',
      ...(existing ? { taskId: existing.id } : {}),
    };
  }
  const candidate = pickMovieCandidate(subscription.id);
  if (!candidate) {
    return {
      ok: false,
      code: 'no_candidate',
      message: '未找到可下载的电影资源：请先在详情页「扫描电影资源」或稍后重试',
    };
  }
  const anchor = ensureEpisode(drama.id, 1, 1);
  const targetPath = candidateRelativeTargetPath(candidate, drama, 1, 1);
  const result = createTask({
    idempotencyKey: options.automated === true
      ? `subscription:${subscription.id}:movie`
      : `movie:${dramaId}:${candidate.id}`,
    candidateId: candidate.id,
    episodeId: anchor.id,
    dramaId,
    targetPath,
    targetQuality: candidate.quality,
    automated: options.automated === true,
    // A manual click may revive a media-invalid/failed/cancelled movie task.
    reviveTerminal: options.automated !== true,
  });
  return {
    ok: true,
    message: result.duplicate ? '该电影已有下载任务' : '已创建电影下载任务，开始下载',
    taskId: result.task.id,
    created: !result.duplicate,
    targetPath,
    task: result.task,
  };
}

/* --------------------------------------- automatic source switch (023) */

/** Why the bound source looked lagging. */
export type AutoSwitchMode = 'target_ahead' | 'stalled';

/**
 * Outcome code of one lag check. Exported for tests/diagnostics; only
 * `'switched'` changes the subscription (the switch writes its own event).
 */
export type AutoSwitchReason =
  | 'switched'
  | 'disabled'
  | 'already_running'
  | 'not_eligible'
  | 'nothing_covered'
  | 'not_lagging'
  | 'cooldown'
  | 'no_candidate_source'
  | 'no_better_source'
  | 'lost_race'
  | 'flood_wait'
  | 'error';

/** One probed source, as recorded in the switch event / result. */
export interface AutoSwitchProbeSource {
  sourceId: number;
  sourceTitle: string;
  /** Highest matched episode above the baseline. */
  maxEpisode: number;
  /** Accepted episode numbers above the baseline, ascending. */
  episodes: number[];
  /** Best quality rank among the accepted hits (0 = unlabelled). */
  qualityRank: number;
}

export interface AutoSwitchResult {
  switched: boolean;
  reason: AutoSwitchReason;
  mode: AutoSwitchMode | null;
  fromSourceId: number | null;
  toSourceId: number | null;
  /** Highest episode of the *current* source (matched/confirmed candidates). */
  fromMax: number;
  /** Highest episode found on the winning source. */
  toMax: number;
  /** Only hits above this episode may win (`max(coveredMax, currentMax)`). */
  baseline: number;
  /** Episodes the new source adds (ascending). */
  episodes: number[];
  /** Every probed source (source id order). */
  probe: AutoSwitchProbeSource[];
  /** Statistics of the immediate re-scan on the new source (merged into the tick). */
  rescan: { scanned: number; ingested: number; tasksCreated: number };
}

/** Source row shape the probe needs (`channel_key` for the search call). */
interface AutoSwitchSource {
  id: number;
  title: string;
  channel_key: string;
}

/** One accepted search hit: the message plus its episode/quality. */
interface AutoSwitchHit {
  message: WebMessage;
  episode: number;
  quality: number;
}

interface AutoSwitchSourceHit extends AutoSwitchProbeSource {
  /** Seed messages of this source (`matched` hits above the baseline). */
  messages: WebMessage[];
}

interface AutoSwitchProbeOutcome {
  hits: AutoSwitchSourceHit[];
  /** Telegram told us to back off: stop probing immediately. */
  floodWait: boolean;
}

/**
 * Re-entrancy guard: the automatic switch kicks off an immediate re-scan of the
 * new source, and that re-scan must never probe again (one switch per tick).
 */
const autoSwitchInFlight = new Set<number>();

function emptyAutoSwitchResult(reason: AutoSwitchReason): AutoSwitchResult {
  return {
    switched: false,
    reason,
    mode: null,
    fromSourceId: null,
    toSourceId: null,
    fromMax: 0,
    toMax: 0,
    baseline: 0,
    episodes: [],
    probe: [],
    rescan: { scanned: 0, ingested: 0, tasksCreated: 0 },
  };
}

/**
 * Automatic primary-source switch (plan §2–§4).
 *
 * Called after a scheduled scan succeeded. If the bound source lags behind the
 * aired boundary (`target_ahead`) or stopped growing (`stalled`), the other
 * configured sources are searched once; the source that is furthest ahead is
 * persisted on the subscription ("fixed") and re-scanned immediately so the new
 * episodes are queued in the same tick.
 *
 * Never throws: probe/rescan problems are recorded as warning events so a
 * Telegram hiccup cannot fail the whole scheduler tick.
 */
export async function autoSwitchLaggingSource(
  subscriptionId: number,
  now: Date = new Date(),
): Promise<AutoSwitchResult> {
  if (!autoSwitchSourceEnabled()) return emptyAutoSwitchResult('disabled');
  if (autoSwitchInFlight.has(subscriptionId)) return emptyAutoSwitchResult('already_running');
  autoSwitchInFlight.add(subscriptionId);
  try {
    return await checkAndSwitchLaggingSource(subscriptionId, now);
  } catch (error) {
    const message = (error as Error)?.message ?? String(error);
    recordEvent({
      category: 'scheduler',
      severity: 'warning',
      refType: 'subscription',
      refId: subscriptionId,
      message: `订阅 #${subscriptionId} 自动换源检查失败：${message}`,
    });
    return emptyAutoSwitchResult('error');
  } finally {
    autoSwitchInFlight.delete(subscriptionId);
  }
}

/** Highest episode of one source for this subscription (matched/confirmed only). */
function maxMatchedEpisodeOfSource(subscriptionId: number, sourceId: number): number {
  const row = get<{ ep: number | null }>(
    `SELECT MAX(episode_number) AS ep FROM candidates
      WHERE subscription_id = ? AND source_id = ? AND episode_number IS NOT NULL
        AND (verdict = 'matched' OR review_state = 'confirmed')`,
    subscriptionId,
    sourceId,
  );
  const value = row?.ep ?? null;
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0;
}

/**
 * Highest archived episode of a drama (any source).
 *
 * "Archived" follows the coverage/reconcile rule (`verify_state <> 'missing'`):
 * a row whose file disappeared is not a usable episode, so it must not raise the
 * baseline and hide a genuine source lag.
 */
function maxArchivedEpisode(dramaId: number): number {
  const row = get<{ ep: number | null }>(
    `SELECT MAX(e.episode_number) AS ep
       FROM media_files m JOIN episodes e ON e.id = m.episode_id
      WHERE m.drama_id = ? AND m.verify_state <> 'missing'`,
    dramaId,
  );
  const value = row?.ep ?? null;
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0;
}

/** Highest episode of a non-retired task of a drama (any source). */
function maxActiveTaskEpisode(dramaId: number): number {
  const row = get<{ ep: number | null }>(
    `SELECT MAX(e.episode_number) AS ep
       FROM download_tasks t JOIN episodes e ON e.id = t.episode_id
      WHERE t.drama_id = ? AND t.state NOT IN ('failed', 'cancelled')`,
    dramaId,
  );
  const value = row?.ep ?? null;
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0;
}

/**
 * Aired target of the drama (`null` = unknown, the only case where `stalled`
 * applies): a manual `aired_episodes` always wins; a completed drama knows its
 * total; anything else cannot say what "latest" means.
 */
function autoSwitchTarget(airedEpisodes: number | null, drama: DramaRow): number | null {
  const aired = Number(airedEpisodes ?? 0);
  if (Number.isFinite(aired) && aired > 0) return Math.trunc(aired);
  if (
    drama.status === 'completed' &&
    drama.total_episodes !== null &&
    Number(drama.total_episodes) > 0
  ) {
    return Math.trunc(Number(drama.total_episodes));
  }
  return null;
}

/**
 * `target_ahead`: we know what has aired and the current source is behind it.
 * `stalled`: nothing tells us the latest episode, so a source that has not grown
 * since the last scan (`seenMax`) is suspected of lagging — the cooldown check
 * keeps this from probing every tick.
 */
function resolveAutoSwitchMode(input: {
  target: number | null;
  coveredMax: number;
  currentMax: number;
  seenMax: number;
  totalEpisodes: number | null;
}): AutoSwitchMode | null {
  if (input.target !== null) {
    return input.target > input.coveredMax ? 'target_ahead' : null;
  }
  if (input.currentMax <= 0) return null;
  const total = input.totalEpisodes === null ? null : Number(input.totalEpisodes);
  if (total !== null && input.currentMax >= total) return null;
  // Growth on the current source means it is alive: no reason to probe yet.
  if (input.currentMax > input.seenMax) return null;
  return 'stalled';
}

/**
 * `true` when enough time passed since the last probe (or there was none).
 * The interval depends on the trigger mode and on how the last probe ended.
 */
function autoSwitchCooldownElapsed(
  probeAt: string | null,
  now: Date,
  mode: AutoSwitchMode,
  lastOutcome: string | null,
): boolean {
  if (probeAt === null || probeAt.trim() === '') return true;
  const last = Date.parse(probeAt);
  if (!Number.isFinite(last)) return true;
  return now.getTime() - last >= autoSwitchCooldownFor(mode, lastOutcome) * 1000;
}

/**
 * Sources eligible for a switch: not the current one, healthy, and without any
 * subscription row of this drama (`UNIQUE(drama_id, source_id)` would otherwise
 * collide; a per-episode fallback row counts too).
 */
function autoSwitchCandidateSources(dramaId: number, currentSourceId: number): AutoSwitchSource[] {
  return all<AutoSwitchSource>(
    `SELECT s.id, s.title, s.channel_key
       FROM sources s
      WHERE s.id <> ?
        AND COALESCE(s.health, '') <> 'reauth_required'
        AND NOT EXISTS (
          SELECT 1 FROM subscriptions sub WHERE sub.drama_id = ? AND sub.source_id = s.id
        )
      ORDER BY s.id ASC
      LIMIT ?`,
    currentSourceId,
    dramaId,
    autoSwitchMaxSources(),
  );
}

/** Search plan: title + aliases, de-duplicated, at most two queries (plan §3). */
function autoSwitchQueries(drama: DramaRow): string[] {
  const queries: string[] = [];
  const seen = new Set<string>();
  for (const candidate of [drama.title, ...dramaAliases(drama.id)]) {
    const value = String(candidate ?? '').trim();
    const key = value.toLowerCase();
    if (value === '' || seen.has(key)) continue;
    seen.add(key);
    queries.push(value);
    if (queries.length >= 2) break;
  }
  return queries;
}

/**
 * One search page per query on one source. The matcher context (keywords,
 * quality, size, season/episode rules) is the same one the normal scan uses, so
 * a probe can never accept something the scan itself would reject.
 */
async function searchSourceForAutoSwitch(
  adapter: WebAdapter,
  context: MatchContext,
  source: AutoSwitchSource,
  queries: string[],
  baseline: number,
): Promise<AutoSwitchHit[]> {
  const hits = new Map<string, AutoSwitchHit>();
  for (const query of queries) {
    const page = await adapter.search({
      channelKey: source.channel_key,
      query,
      cursor: null,
      limit: AUTO_SWITCH_SEARCH_LIMIT,
    });
    for (const message of page.messages) {
      for (const attachment of message.attachments) {
        const decision = matchMessage(context, message, {
          attachmentKey: attachment.attachmentKey,
          fileName: attachment.fileName ?? '',
          sizeBytes: attachment.sizeBytes ?? null,
        });
        const episode = decision.episodeNumber;
        if (decision.verdict !== 'matched' || episode === null || episode <= baseline) continue;
        const quality = qualityRank(decision.quality);
        const existing = hits.get(message.messageKey);
        // The same message can show up for both queries (title + alias): keep
        // the best rated attachment instead of counting it twice.
        if (!existing || quality > existing.quality) {
          hits.set(message.messageKey, { message, episode, quality });
        }
      }
    }
  }
  return [...hits.values()];
}

/**
 * Aggregate the accepted hits of one source into the comparable probe shape.
 * Returns `null` when the source had no accepted hit (it is still reported as a
 * probed source with `maxEpisode: 0`, so the audit shows what was searched).
 */
function rankAutoSwitchHits(
  source: AutoSwitchSource,
  hits: AutoSwitchHit[],
): AutoSwitchSourceHit | null {
  if (hits.length === 0) return null;
  const episodes = [...new Set(hits.map((hit) => hit.episode))].sort((left, right) => left - right);
  return {
    sourceId: source.id,
    sourceTitle: source.title,
    maxEpisode: episodes[episodes.length - 1] as number,
    episodes,
    qualityRank: hits.reduce((best, hit) => Math.max(best, hit.quality), 0),
    messages: hits.map((hit) => hit.message),
  };
}

/**
 * Probe every candidate source. A failing source is skipped (warning event);
 * `flood_wait` aborts the whole probe because the next calls would only make
 * Telegram angrier.
 */
async function probeAutoSwitchSources(
  subscription: SubscriptionRow,
  drama: DramaRow,
  sources: AutoSwitchSource[],
  baseline: number,
): Promise<AutoSwitchProbeOutcome> {
  const adapter = getAdapter();
  const context = buildMatchContext(subscription, drama);
  const queries = autoSwitchQueries(drama);
  const hits: AutoSwitchSourceHit[] = [];
  for (const source of sources) {
    try {
      const matches = await searchSourceForAutoSwitch(adapter, context, source, queries, baseline);
      // Every probed source is reported (zero matches included): the event then
      // proves which sources were searched, not only which ones had hits.
      hits.push(
        rankAutoSwitchHits(source, matches) ?? {
          sourceId: source.id,
          sourceTitle: source.title,
          maxEpisode: 0,
          episodes: [],
          qualityRank: 0,
          messages: [],
        },
      );
    } catch (error) {
      const message = (error as Error)?.message ?? String(error);
      if (isAdapterError(error) && error.code === 'flood_wait') {
        recordEvent({
          category: 'scheduler',
          severity: 'warning',
          refType: 'subscription',
          refId: subscription.id,
          message: `订阅 #${subscription.id} 自动换源探测被限流中止（来源「${source.title}」）：${message}`,
          data: { subscriptionId: subscription.id, dramaId: drama.id, sourceId: source.id },
        });
        return { hits, floodWait: true };
      }
      recordEvent({
        category: 'scheduler',
        severity: 'warning',
        refType: 'subscription',
        refId: subscription.id,
        message: `订阅 #${subscription.id} 自动换源探测来源「${source.title}」失败：${message}`,
        data: { subscriptionId: subscription.id, dramaId: drama.id, sourceId: source.id },
      });
    }
  }
  return { hits, floodWait: false };
}

/** Negative when `left` is the better source (see the comment for the order). */
function compareAutoSwitchHits(left: AutoSwitchSourceHit, right: AutoSwitchSourceHit): number {
  // Furthest ahead → more new episodes → better quality → smaller source id.
  if (left.maxEpisode !== right.maxEpisode) return right.maxEpisode - left.maxEpisode;
  if (left.episodes.length !== right.episodes.length) {
    return right.episodes.length - left.episodes.length;
  }
  if (left.qualityRank !== right.qualityRank) return right.qualityRank - left.qualityRank;
  return left.sourceId - right.sourceId;
}

function pickAutoSwitchWinner(hits: AutoSwitchSourceHit[]): AutoSwitchSourceHit | null {
  let winner: AutoSwitchSourceHit | null = null;
  for (const hit of hits) {
    if (winner === null || compareAutoSwitchHits(hit, winner) < 0) winner = hit;
  }
  return winner;
}

/** Strip the seed messages from the probe entry recorded in the event/result. */
function toProbeSummary(hit: AutoSwitchSourceHit): AutoSwitchProbeSource {
  return {
    sourceId: hit.sourceId,
    sourceTitle: hit.sourceTitle,
    maxEpisode: hit.maxEpisode,
    episodes: [...hit.episodes],
    qualityRank: hit.qualityRank,
  };
}

/**
 * Oldest hit as a numeric Telegram message id: the hourly backfill continues
 * towards older history from there instead of re-sweeping the channel head.
 * Non-numeric (fixture) keys are ignored — a bogus position would skip messages.
 */
function oldestNumericMid(messages: WebMessage[]): string | null {
  let oldest: number | null = null;
  for (const message of messages) {
    const key = String(message.messageKey ?? '').trim();
    if (!/^\d+$/.test(key)) continue;
    const value = Number(key);
    if (oldest === null || value < oldest) oldest = value;
  }
  return oldest === null ? null : String(oldest);
}

/** `9–10` for a contiguous span, `9、11` otherwise. */
function episodeSpanLabel(episodes: number[]): string {
  if (episodes.length === 0) return '无';
  if (episodes.length === 1) return String(episodes[0]);
  const contiguous = episodes.every(
    (episode, index) => index === 0 || episode === (episodes[index - 1] as number) + 1,
  );
  return contiguous
    ? `${episodes[0]}–${episodes[episodes.length - 1]}`
    : episodes.join('、');
}

async function checkAndSwitchLaggingSource(
  subscriptionId: number,
  now: Date,
): Promise<AutoSwitchResult> {
  const subscription = get<SubscriptionRow>(
    'SELECT * FROM subscriptions WHERE id = ?',
    subscriptionId,
  );
  if (!subscription) return emptyAutoSwitchResult('not_eligible');
  const drama = findDrama(subscription.drama_id);
  if (!drama) return emptyAutoSwitchResult('not_eligible');
  // Date-named variety has no comparable episode ladder → no automatic switch.
  if (drama.media_type === 'variety' && resolveDramaVarietyFormat(drama.id) === 'date') {
    return emptyAutoSwitchResult('not_eligible');
  }
  // variety is episodic like tv; only a movie is a single resource.
  const isMovie = drama.media_type === 'movie';
  // Only a live episodic tracking rule takes part: a movie is one resource, a
  // paused (or dropped) drama needs no new episodes, and fallbacks are
  // per-episode.
  if (
    subscription.kind !== 'primary' ||
    subscription.enabled !== 1 ||
    isMovie ||
    drama.status !== 'watching'
  ) {
    return emptyAutoSwitchResult('not_eligible');
  }

  const currentMax = maxMatchedEpisodeOfSource(subscription.id, subscription.source_id);
  // Monotonic history (plan §2). Written on every scan so `stalled` compares
  // against the last observation, not against whatever is currently stored.
  const seenMax = Number(subscription.auto_switch_seen_max ?? 0);
  run(
    'UPDATE subscriptions SET auto_switch_seen_max = MAX(auto_switch_seen_max, ?) WHERE id = ?',
    currentMax,
    subscriptionId,
  );

  const coveredMax = Math.max(
    currentMax,
    maxArchivedEpisode(drama.id),
    maxActiveTaskEpisode(drama.id),
  );
  const result: AutoSwitchResult = {
    ...emptyAutoSwitchResult('not_lagging'),
    fromSourceId: subscription.source_id,
    fromMax: currentMax,
    toMax: currentMax,
    baseline: coveredMax,
  };
  // Nothing in the library at all: a brand-new subscription must not fan out a
  // probe on its first scan (plan §2 gate 3).
  if (coveredMax <= 0) return { ...result, reason: 'nothing_covered' };

  const airedRow = get<{ aired_episodes: number | null }>(
    'SELECT aired_episodes FROM dramas WHERE id = ?',
    drama.id,
  );
  const target = autoSwitchTarget(airedRow?.aired_episodes ?? null, drama);
  const mode = resolveAutoSwitchMode({
    target,
    coveredMax,
    currentMax,
    seenMax,
    totalEpisodes: drama.total_episodes,
  });
  if (mode === null) return result;
  const withMode: AutoSwitchResult = { ...result, mode };
  if (
    !autoSwitchCooldownElapsed(
      subscription.auto_switch_probe_at,
      now,
      mode,
      subscription.auto_switch_probe_outcome,
    )
  ) {
    return { ...withMode, reason: 'cooldown' };
  }

  const sources = autoSwitchCandidateSources(drama.id, subscription.source_id);
  if (sources.length === 0) return { ...withMode, reason: 'no_candidate_source' };

  const baseline = Math.max(coveredMax, currentMax);
  const probe = await probeAutoSwitchSources(subscription, drama, sources, baseline);
  const probed: AutoSwitchResult = {
    ...withMode,
    baseline,
    probe: probe.hits.map(toProbeSummary),
  };
  if (probe.floodWait) {
    // The cooldown must also cover an aborted probe: otherwise every tick would
    // immediately hit the same flood wait again while Telegram is still angry.
    recordAutoSwitchProbeOutcome(subscriptionId, now.toISOString(), 'flood_wait');
    return { ...probed, reason: 'flood_wait' };
  }

  const winner = pickAutoSwitchWinner(probe.hits);
  if (!winner || winner.maxEpisode <= baseline) {
    // No better source: only remember the probe. An info event every cooldown
    // would be pure noise; probe failures already wrote their own warning.
    recordAutoSwitchProbeOutcome(subscriptionId, now.toISOString(), 'no_better_source');
    return { ...probed, reason: 'no_better_source' };
  }

  const fromSourceTitle = findSource(subscription.source_id)?.title ?? `#${subscription.source_id}`;
  const stamp = now.toISOString();
  // Optimistic lock on `source_id`: a concurrent manual switch wins (we give up
  // instead of overwriting the operator's choice).
  const switched = transaction(() => {
    const updated = run(
      `UPDATE subscriptions
          SET source_id = ?, auto_switch_at = ?, auto_switch_probe_at = ?,
              auto_switch_probe_outcome = 'switched',
              auto_switch_seen_max = ?, auto_switch_count = auto_switch_count + 1,
              updated_at = ?
        WHERE id = ? AND source_id = ?`,
      winner.sourceId,
      stamp,
      stamp,
      Math.max(seenMax, winner.maxEpisode),
      nowIso(),
      subscriptionId,
      subscription.source_id,
    );
    if (updated.changes !== 1) return false;
    // Message ids belong to the channel: a position produced by channel A would
    // make the next sweep of channel B skip everything.
    run('DELETE FROM subscription_cursors WHERE subscription_id = ?', subscriptionId);
    seedSubscriptionBackfill(subscriptionId, oldestNumericMid(winner.messages));
    return true;
  });
  if (!switched) return { ...probed, reason: 'lost_race' };

  const switchedResult: AutoSwitchResult = {
    ...probed,
    switched: true,
    reason: 'switched',
    toSourceId: winner.sourceId,
    toMax: winner.maxEpisode,
    episodes: [...winner.episodes],
  };
  recordEvent({
    category: 'scheduler',
    refType: 'subscription',
    refId: subscriptionId,
    message: `订阅 #${subscriptionId} 来源「${fromSourceTitle}」落后（最高 E${currentMax}），已自动切换并固定到「${winner.sourceTitle}」（最高 E${winner.maxEpisode}，命中第 ${episodeSpanLabel(winner.episodes)} 集）`,
    data: {
      subscriptionId,
      dramaId: drama.id,
      fromSourceId: subscription.source_id,
      fromSourceTitle,
      fromMax: currentMax,
      toSourceId: winner.sourceId,
      toSourceTitle: winner.sourceTitle,
      toMax: winner.maxEpisode,
      episodes: winner.episodes,
      baseline,
      mode,
      probe: switchedResult.probe,
    },
  });

  // Same tick hand-off: the new channel is searched-seeded, so its episodes get
  // candidates and tasks now instead of on the next tick. A failure here must
  // not undo the switch (the next tick simply scans the new source).
  const refreshed = get<SubscriptionRow>(
    'SELECT * FROM subscriptions WHERE id = ?',
    subscriptionId,
  );
  if (!refreshed) return switchedResult;
  try {
    const outcome = await runSubscription(refreshed, now, {
      seedMessages: winner.messages,
      queueMissing: true,
    });
    switchedResult.rescan = {
      scanned: outcome.scanned,
      ingested: outcome.ingested,
      tasksCreated: outcome.tasksCreated,
    };
  } catch (error) {
    recordEvent({
      category: 'scheduler',
      severity: 'warning',
      refType: 'subscription',
      refId: subscriptionId,
      message: `订阅 #${subscriptionId} 自动切换来源后重扫失败（来源已切换为「${winner.sourceTitle}」，下一轮继续）：${(error as Error)?.message ?? String(error)}`,
      data: { subscriptionId, dramaId: drama.id, toSourceId: winner.sourceId },
    });
  }
  return switchedResult;
}

/**
 * One scheduler tick: every due enabled subscription is scanned once.
 * A missed run is naturally caught up exactly once because `next_run_at` is
 * advanced after the first successful scan (VS05 scenario 3).
 */
export async function tickScheduler(
  options: { now?: () => Date; maxSubscriptions?: number } = {},
): Promise<SchedulerTickResult> {
  // VS09 backup/restore maintenance: skip scanning/scheduling entirely.
  if (isMaintenanceActive()) {
    return { due: 0, scanned: 0, ingested: 0, tasksCreated: 0, errors: 0 };
  }
  const now = options.now?.() ?? new Date();
  const result: SchedulerTickResult = { due: 0, scanned: 0, ingested: 0, tasksCreated: 0, errors: 0 };
  const due = all<SubscriptionRow>(
    `SELECT * FROM subscriptions
     WHERE enabled = 1 AND (next_run_at IS NULL OR next_run_at <= ?)
     ORDER BY next_run_at IS NULL DESC, next_run_at ASC
     LIMIT ?`,
    now.toISOString(),
    options.maxSubscriptions ?? MAX_SUBSCRIPTIONS_PER_TICK,
  );
  result.due = due.length;
  for (const subscription of due) {
    try {
      const outcome = await runSubscription(subscription, now);
      result.scanned += outcome.scanned;
      result.ingested += outcome.ingested;
      result.tasksCreated += outcome.tasksCreated;
      // Lag check after a *successful* scan (plan §2). It has its own catch: a
      // probe/limit problem must never turn the tick into an error.
      try {
        const auto = await autoSwitchLaggingSource(subscription.id, now);
        if (auto.switched) {
          result.scanned += auto.rescan.scanned;
          result.ingested += auto.rescan.ingested;
          result.tasksCreated += auto.rescan.tasksCreated;
        }
      } catch (error) {
        recordEvent({
          category: 'scheduler',
          severity: 'warning',
          refType: 'subscription',
          refId: subscription.id,
          message: `订阅 #${subscription.id} 自动换源检查异常（本轮跳过）：${(error as Error)?.message ?? String(error)}`,
        });
      }
    } catch (error) {
      result.errors += 1;
      const message = (error as Error).message;
      const retryAt = new Date(
        now.getTime() + Math.min(ERROR_RECHECK_SECONDS, subscription.schedule_interval_seconds) * 1000,
      ).toISOString();
      run(
        'UPDATE subscriptions SET next_run_at = ?, updated_at = ? WHERE id = ?',
        retryAt,
        nowIso(),
        subscription.id,
      );
      recordEvent({
        category: 'scheduler',
        severity: 'warning',
        refType: 'subscription',
        refId: subscription.id,
        message: `订阅 #${subscription.id} 调度失败（将在 ${retryAt} 重试）：${message}`,
      });
    }
  }
  // Disabled fallbacks no longer scan, so their failed tasks are advanced here.
  sweepDisabledFallbackTasks(now);
  return result;
}

/* ------------------------------------------------------------------ manual */

export interface ManualScanResult {
  scanned: number;
  ingested: number;
  /**
   * Matched candidates this subscription already holds (new + existing rows).
   * `ingested` only counts new/changed rows, so a repeat scan of an already
   * matched channel reports `0` there while this stays non-zero.
   */
  matchedCandidates: number;
  tasksCreated: number;
  taskIds: number[];
  /** Retryable terminal tasks re-queued in place (manual scan; never new rows). */
  tasksRetried: number;
  retriedTaskIds: number[];
  /** Episodes beyond the aired boundary (unaired); never queued as tasks. */
  upcomingCount: number;
  /** Aired boundary used by this scan (`0` = nothing aired yet). */
  airedBoundary: number;
  /** Automated tasks auto-cancelled because they were beyond the boundary. */
  cancelledUpcoming: number;
  /** task-36: tv/variety vs movie mode of this scan. */
  mediaType: 'tv' | 'variety' | 'movie';
  /** Older pages the initial catch-up still has to read (`0` = none pending). */
  initialCatchupRemaining: number;
  /** This scan finished an active initial catch-up and queued its tasks. */
  initialCatchupFinished: boolean;
  /** Search-hit seed messages ingested by this scan (`0` = no seed provided). */
  seedMessages: number;
  /** True when a search seed skipped the first-creation catch-up. */
  skippedCatchup: boolean;
  /** Candidates reused from messages another drama's scan already stored. */
  crossIngested: number;
}

export function findSubscriptionByDrama(dramaId: number): SubscriptionRow | undefined {
  return get<SubscriptionRow>(
    "SELECT * FROM subscriptions WHERE drama_id = ? AND kind = 'primary' ORDER BY id ASC LIMIT 1",
    dramaId,
  );
}

/**
 * Make a subscription due on the next scheduler tick. The QQ watch flow uses
 * this after its immediate scan so catch-up (bounded backfill) continues right
 * away instead of waiting a full `schedule_interval_seconds`.
 */
export function requestImmediateScan(subscriptionId: number, now: Date = new Date()): void {
  run(
    'UPDATE subscriptions SET next_run_at = ?, updated_at = ? WHERE id = ?',
    now.toISOString(),
    nowIso(),
    subscriptionId,
  );
}

/**
 * Expected/archived/missing segments of one 期 unit for a subscription, used by
 * the manual download route. Expected segments come from this subscription's
 * matched/confirmed candidates (no marker = 1); archived from usable media rows
 * of the drama (shared across subscriptions).
 */
export interface UnitSegmentDemand {
  expected: number[];
  archived: number[];
  missing: number[];
}

export function unitSegmentDemand(
  subscriptionId: number,
  dramaId: number,
  season: number,
  episode: number,
): UnitSegmentDemand {
  const expectedSet = new Set<number>();
  for (const row of all<{ segment: number }>(
    `SELECT DISTINCT COALESCE(segment_index, 1) AS segment
       FROM candidates
      WHERE subscription_id = ? AND COALESCE(season_number, 1) = ? AND episode_number = ?
        AND (verdict = 'matched' OR review_state = 'confirmed')`,
    subscriptionId,
    Math.trunc(season),
    Math.trunc(episode),
  )) {
    expectedSet.add(normalizeSegmentIndex(Number(row.segment)));
  }
  if (expectedSet.size === 0) expectedSet.add(1);
  const archivedSet = new Set<number>();
  for (const row of all<{ segment: number }>(
    `SELECT DISTINCT COALESCE(m.segment_index, 1) AS segment
       FROM media_files m
       JOIN episodes e ON e.id = m.episode_id
      WHERE m.drama_id = ? AND e.season_number = ? AND e.episode_number = ?
        AND m.verify_state <> 'missing'
        AND m.merged_at IS NULL`,
    dramaId,
    Math.trunc(season),
    Math.trunc(episode),
  )) {
    archivedSet.add(normalizeSegmentIndex(Number(row.segment)));
  }
  // A merge product covers segments 1..MAX(merged_segment_count): those are
  // archived even though their segment rows were deleted (plan §11.3).
  const mergedRow = get<{ merged_count: number | null }>(
    `SELECT MAX(m.merged_segment_count) AS merged_count
       FROM media_files m
       JOIN episodes e ON e.id = m.episode_id
      WHERE m.drama_id = ? AND e.season_number = ? AND e.episode_number = ?
        AND m.verify_state <> 'missing'
        AND m.merged_at IS NOT NULL`,
    dramaId,
    Math.trunc(season),
    Math.trunc(episode),
  );
  const mergedCountRaw = Number(mergedRow?.merged_count ?? 0);
  const mergedCount =
    Number.isFinite(mergedCountRaw) && mergedCountRaw > 0 ? Math.trunc(mergedCountRaw) : 0;
  for (let segment = 1; segment <= mergedCount; segment += 1) archivedSet.add(segment);
  const expected = [...expectedSet].sort((left, right) => left - right);
  const archived = [...archivedSet].sort((left, right) => left - right);
  return {
    expected,
    archived,
    missing: expected.filter((segment) => !archivedSet.has(segment)),
  };
}

/** Complete-unit "已入库": every expected segment has a usable media row. */
export function hasArchivedEpisode(dramaId: number, season: number, episode: number): boolean {
  return isUnitArchived(dramaId, season, episode);
}

/** Best matched/confirmed candidate for one episode segment (manual support). */
export function pickCandidateForEpisode(
  subscriptionId: number,
  season: number,
  episode: number,
  segment = 1,
): CandidateRow | null {
  return pickBestCandidate(subscriptionId, { season, episode, segment });
}

/**
 * Manual scan: same pipeline as a scheduled tick (cursor, candidates, coverage),
 * but triggered by the user and able to skip task creation. Used by the
 * "立即扫描" and per-episode manual download actions, so tracking never has to
 * wait for the next timer tick.
 */
export async function scanSubscriptionNow(
  subscriptionId: number,
  options: {
    queueMissing?: boolean;
    fromLatest?: boolean;
    backfillPages?: number;
    seedMessages?: WebMessage[];
  } = {},
): Promise<ManualScanResult> {
  if (isMaintenanceActive()) {
    throw new Error('备份维护中，暂不能手动扫描');
  }
  const subscription = get<SubscriptionRow>(
    'SELECT * FROM subscriptions WHERE id = ?',
    subscriptionId,
  );
  if (!subscription) throw new Error('订阅规则不存在');
  const seedMessages = options.seedMessages ?? [];
  const outcome = await runSubscription(subscription, new Date(), {
    queueMissing: options.queueMissing ?? true,
    manual: true,
    fromLatest: options.fromLatest === true,
    ...(options.backfillPages === undefined ? {} : { backfillPages: options.backfillPages }),
    ...(seedMessages.length > 0 ? { seedMessages } : {}),
  });
  return {
    scanned: outcome.scanned,
    ingested: outcome.ingested,
    matchedCandidates: outcome.matchedCandidates,
    tasksCreated: outcome.tasksCreated,
    taskIds: outcome.taskIds,
    tasksRetried: outcome.tasksRetried,
    retriedTaskIds: outcome.retriedTaskIds,
    upcomingCount: outcome.upcomingCount,
    airedBoundary: outcome.airedBoundary,
    cancelledUpcoming: outcome.cancelledUpcoming,
    mediaType: outcome.mediaType,
    initialCatchupRemaining: outcome.initialCatchupRemaining,
    initialCatchupFinished: outcome.initialCatchupFinished,
    seedMessages: outcome.seedMessages,
    skippedCatchup: outcome.skippedCatchup,
    crossIngested: outcome.crossIngested,
  };
}
