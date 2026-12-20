/**
 * scan-run — one subscription scan, end to end.
 *
 * Before this module a scan was a private `runSubscription()` inside
 * `scheduler.ts`, and its failures were plain `throw`s: the caller could not
 * tell "the source row is gone" from "the Telegram adapter is not authorised",
 * so both collapsed into one `errors += 1`. This module owns the scan itself —
 * cursor materialisation/advance/settle, ingest, cross-source reuse, coverage,
 * `missingUnits` → `requestUnits`, and the movie branch — and answers with one
 * typed `ScanOutcome`. The scheduler keeps the *when* (tick, cooldown, 120s
 * retry, automatic source switch); this module owns the *how*.
 *
 * The cursor positions themselves stay owned by `./scan-plan.ts`; nothing here
 * writes `subscription_cursors` directly. The retirement/fallback side effect
 * needs subscription bookkeeping that belongs to the scheduler, so it is
 * injected through `ScanHooks` instead of importing the scheduler back (which
 * would make the module graph circular).
 *
 * Since arch-S3 the scan is three layers, because its *order* is its correctness
 * and used to be reachable only through an app + adapter stub:
 *
 *  1. `collectScanFacts` — read-only: pages, messages, the catch-up settlement,
 *     and the cursor advances it journals instead of writing;
 *  2. `decideScan` — pure: `ScanDecisions` names the exact write order
 *     (`ScanStep[]`), the task policy, `next_run_at`, and the event to record;
 *  3. `applyScanDecisions` — the only writer: runs the decisions in order, calls
 *     the owners, and refuses to deviate from the list.
 *
 * The post-write reads (`coverage`, `missing-units`) are steps of the writer, not
 * facts: they only exist after the ingest/completion writes landed in this very
 * scan.
 */
import { all, get, getDb, run, transaction } from '../db/index.ts';
import { recordEvent, recordEvents, type RecordEventInput } from '../events.ts';
import { nowIso } from '../lib/util.ts';
import { getAdapter } from '../runtime.ts';
import { adapterRetryDelayMs, type WebMessage } from '../adapters/types.ts';
import { UNSTARTED_TASK_STATES, type RetirementInfo } from './task-queue.ts';
import {
  coverageFor,
  formatAirDateLabel,
  resolveDramaVarietyFormat,
  syncAiredCompletion,
  type AiredBoundarySource,
  type CoverageDTO,
} from './coverage.ts';
import { dramaAliases } from './catalog.ts';
import { refreshProgress } from './drama-progress.ts';
import {
  backfillCandidateSegmentMetadata,
  countMatchedCandidates,
  insertReusedCandidate,
  isExcludedAutoCandidate,
  isUsable,
  relinkExcludedContinuation,
  upsertIngestedCandidate,
} from './candidates.ts';
import { findDrama, findSource, type DramaRow, type SourceRow } from './download.ts';
import { matchMessage, parseSegment, segmentGroupKey, type MatchDecision, type Quality } from './matcher.ts';
import { matchContextFor } from './match-context.ts';
import {
  missingUnits,
  requestMovie,
  requestUnits,
  type MissingEpisode,
  type QueueOutcome,
} from './queueing.ts';
import {
  CursorRecoverySignal,
  cursorDialectOf,
  cursorState,
  planScan,
  recordScan,
  recoverCursorDialect,
  settleScan,
  type ScanMode,
  type ScanPlan,
  type ScanRecord,
  type ScanSettlement,
} from './scan-plan.ts';
import { mediaMetaOf, type MediaMeta } from './resolution.ts';
import { recordScanResult } from './subscriptions.ts';
import { identify } from './units.ts';
import type { SubscriptionRow } from './subscriptions.ts';

/* --------------------------------------------------------------- interface */

/** Post-scan side effects the scheduler owns (fallback subscriptions). */
export interface ScanHooks {
  /**
   * A retryable terminal task was retired by this scan: the scheduler decides
   * whether another source gets a per-episode fallback subscription.
   */
  onRetiredTask?: (info: RetirementInfo) => void;
  /**
   * The queueing step of this scan is done: the scheduler checks whether a
   * fallback subscription has handed its targets off and can stop scanning.
   */
  onQueueSettled?: (context: ScanSettledContext) => void;
}

export interface ScanSettledContext {
  subscription: SubscriptionRow;
  drama: DramaRow;
  now: Date;
}

/** One scan request. `subscriptionId` is the only required field. */
export interface ScanIntent {
  subscriptionId: number;
  /** Scan clock (the scheduler tick reuses one timestamp for all subscriptions). */
  now?: Date;
  /** `false` suppresses task creation (the manual "scan only" button). */
  queueMissing?: boolean;
  /** Explicit user-triggered scan: immediate retries, never a `not_due` skip. */
  manual?: boolean;
  /** Head-only scan (`fromLatest`); a scheduled/manual scan reads one backfill page. */
  fromLatest?: boolean;
  /** Explicit backfill budget; `undefined` keeps the scan-plan default policy. */
  backfillPages?: number;
  /** Search-hit messages already located by keyword search (slice 4). */
  seedMessages?: WebMessage[];
  /** Audit only: search pages the caller read to collect the seed messages. */
  seedSearchPages?: number;
  /**
   * Answer `not_due` instead of scanning when `next_run_at` is still in the
   * future. The scheduled tick already selects due rows, so it leaves this off;
   * an explicit manual scan ignores it by definition.
   */
  onlyIfDue?: boolean;
  /** Scheduler-owned side effects (fallback subscriptions). */
  hooks: ScanHooks;
}

/**
 * What one scan produced. `scanned` carries the contract counters
 * (`matched`/`ingested`/`queued`/`coverage`) plus the facts the manual scan and
 * the automatic switch already reported — those DTOs are frozen, so the outcome
 * has to carry them instead of the callers re-deriving them from a second
 * private result type.
 */
export type ScanOutcome =
  | {
      status: 'scanned';
      /** Matched candidates this subscription holds after the scan. */
      matched: number;
      /** New/changed candidate rows written by this scan. */
      ingested: number;
      /** Tasks created by this scan. */
      queued: number;
      coverage: CoverageDTO;
      /** Messages ingested by this scan (scanned pages + seed hits). */
      messages: number;
      taskIds: number[];
      /** Retryable terminal tasks re-queued in place (`manual` only). */
      tasksRetried: number;
      retriedTaskIds: number[];
      /** Episodes beyond the aired boundary (unaired); never queued as tasks. */
      upcomingCount: number;
      /** Aired boundary used by this scan (`0` = nothing aired yet). */
      airedBoundary: number;
      /** Automated tasks auto-cancelled because they were beyond the boundary. */
      cancelledUpcoming: number;
      mediaType: 'tv' | 'variety' | 'movie';
      /** Older pages the initial catch-up still has to read (`0` = none pending). */
      initialCatchupRemaining: number;
      /** This scan finished an active initial catch-up and queued its tasks. */
      initialCatchupFinished: boolean;
      /** Search-hit seed messages ingested by this scan (`0` = no seed). */
      seedMessages: number;
      /** True when a search seed skipped the first-creation catch-up. */
      skippedCatchup: boolean;
      /** Candidates reused from messages another drama's scan already stored. */
      crossIngested: number;
    }
  | {
      status: 'skipped';
      reason: 'no_source' | 'no_drama' | 'adapter_offline' | 'not_due' | 'retry_later';
      /** Human-readable reason (the pre-seam exception message). */
      detail?: string;
    }
  | {
      status: 'failed';
      reason: string;
      error: string;
      /**
       * 适配器要求的等待（毫秒）：`stale_history` 的 `retryAfterSeconds` 是契约
       * 的一部分。窗口内的调度扫描会被 `retry_later` 跳过（S5/E4）。
       */
      retryAfterMs?: number;
    };

/* ---------------------------------------------------------------- env knobs */

/**
 * Local copy of the scheduler's `clampEnvInt`: these knobs are read at call
 * time so tests and an operator can tune behaviour without a redeploy. Kept
 * local for the same reason `scan-plan.ts` keeps its own copy — importing the
 * scheduler back would make the module graph circular.
 */
function clampEnvInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** Extra pages read per head-only scan when the catch-up is still running. */
const DEFAULT_SCAN_LIMIT = 50;

/**
 * Delay before the next catch-up tick (keeps the sweep moving without hammering).
 */
function initialCatchupContinueMs(): number {
  return clampEnvInt('INITIAL_CATCHUP_CONTINUE_MS', 2000, 500, 60_000);
}

/* -------------------------------------------------------------- transactions */

/**
 * Join the caller's transaction, or open exactly one for this unit of work.
 *
 * The same one-liner the other write owners in this tree use (`subscriptions`,
 * `catalog`, `task-queue`, `drama-progress`): `node:sqlite` has one connection
 * and refuses a nested `BEGIN`, so the connection itself is asked whether a
 * transaction is already open. Without this pattern, `ingestCandidateMessages`
 * would throw the moment a caller (e.g. a route that already opened one) wraps
 * it. The body must be synchronous: no `await`, no network IO.
 */
function atomically<T>(fn: () => T): T {
  return getDb().isTransaction ? fn() : transaction(fn);
}

/* ------------------------------------------------------------------- ingest */

/** One matched message/attachment pair, before anything is persisted. */
interface PreparedCandidate {
  message: WebMessage;
  attachment: WebMessage['attachments'][number];
  decision: MatchDecision;
  /** Segment group key for variety rows; `null` for non-segment files. */
  segmentBase: string | null;
  /** 实测媒体元数据（migration 032）；适配器没给就是四个 `null`。 */
  media: MediaMeta;
}

/** Identity tuple a segment continuation inherits from its seg1 anchor. */
interface SegmentIdentity {
  seasonNumber: number | null;
  episodeNumber: number | null;
  airDate: string | null;
  part: 1 | 2 | null;
}

function segmentIdentityKey(identity: SegmentIdentity): string {
  return JSON.stringify([identity.seasonNumber, identity.episodeNumber, identity.airDate, identity.part]);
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
    if (entry.segmentBase === null || entry.decision.segment !== 1 || entry.decision.verdict !== 'matched') {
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
      reason: `分段续传（seg${decision.segment}），随主消息并入 ${segmentIdentityLabel(anchor.identity)}`,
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

  // Both repair loops below are one repair, so they share one transaction: a
  // scan's relink used to autocommit once per repaired row (one WAL commit each)
  // on top of the ingest it belongs to. Reuses the ingest's transaction when the
  // scan already opened one; a standalone caller still gets a single commit.
  return atomically(() => {
    // Metadata backfill first, so later grouping can use `segment_base` directly.
    for (const entry of entries) {
      if (entry.segment === null || entry.group === null) continue;
      if (entry.row.segment_index === entry.segment && entry.row.segment_base === entry.group) {
        continue;
      }
      backfillCandidateSegmentMetadata(entry.row.id, entry.segment, entry.group);
    }

    const anchors = new Map<string, Map<string, SegmentIdentity>>();
    for (const entry of entries) {
      if (entry.segment !== 1 || entry.group === null) continue;
      if (!isUsable(entry.row)) continue;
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
      if (!isExcludedAutoCandidate(row)) continue;
      const bucket = anchors.get(entry.group);
      if (bucket === undefined || bucket.size !== 1) continue;
      const anchor = bucket.values().next().value as SegmentIdentity;
      if (
        relinkExcludedContinuation({
          candidateId: row.id,
          seasonNumber: anchor.seasonNumber,
          episodeNumber: anchor.episodeNumber,
          airDate: anchor.airDate,
          part: anchor.part,
          segmentIndex: entry.segment,
          segmentBase: entry.group,
          reason: `分段续传（seg${entry.segment}），随主消息并入 ${segmentIdentityLabel(anchor)}`,
          at: now.toISOString(),
        })
      ) {
        relinked += 1;
      }
    }
    return relinked;
  });
}

/**
 * Match and upsert candidates for a batch of messages. Shared by the scan and
 * the daily reconciliation so both use exactly the same rule semantics.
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
  const matchContext = matchContextFor({ drama, subscription });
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
        // 实测尺寸走可选读取（`AttachmentInfo` 的字段由上游切片补，本切片不改
        // adapters/types.ts）：字段还没合入时四个 null，合入后自动带上真实值。
        media: mediaMetaOf(attachment),
      });
    }
  }
  if (isVariety) associateSegmentContinuations(prepared);

  // First matched candidate decides the drama's naming (CAS: only while NULL).
  let varietyFormat = isVariety ? resolveDramaVarietyFormat(drama.id) : null;
  // One transaction for the whole batch. Every write below used to autocommit on
  // its own, so a 500-attachment page paid 500 implicit transactions — i.e. 500
  // WAL commits and fsyncs — for one page read. The batch *is* one observation of
  // one page, so "all or nothing" is also the better failure mode: a throw used
  // to leave half a page behind, and for variety a committed seg1 anchor whose
  // continuations never landed (a state the historical relink then has to guess
  // at). The three callers — `applyScanDecisions` (`ingest` step),
  // `seedDiscoveredMessages`, and the daily reconcile — all treat a throw as
  // "this ingest did not happen" and retry the batch, so none of them reads a
  // partially-written batch. No `await`/network IO may enter here.
  const ingested = atomically(() => {
    let count = 0;
    for (const entry of prepared) {
      const { message, attachment, decision } = entry;
      // Date identity (variety only): the air date + 上/下 part is the episode
      // identity even when a 期号 is present. `units.identify` is the single owner
      // of "date unit → season 1 + synthetic key"; the guard stays here because the
      // ingest still persists `episode_number = NULL` for a post without a 期号
      // (parsed_* stays an audit trail), which `identify` must not do.
      const dateIdentity = isVariety && decision.airDate !== null && decision.episodeNumber === null;
      const identity = dateIdentity ? identify(decision, { variety: true }) : null;
      const seasonNumber = identity === null ? decision.seasonNumber : identity.season;
      const episodeNumber = identity === null ? decision.episodeNumber : identity.episode;
      const reviewState = decision.verdict === 'needs_review' ? 'needs_review' : 'auto';
      // Split-期 metadata is variety-only; tv/movie keep it NULL so a stray
      // `seg1` in a TV file name never turns into multi-file semantics.
      const segmentIndex = isVariety ? decision.segment : null;
      const segmentBase = isVariety ? entry.segmentBase : null;
      const media = entry.media;
      const inserted = upsertIngestedCandidate({
        subscriptionId: subscription.id,
        sourceId: source.id,
        dramaId: drama.id,
        messageKey: message.messageKey,
        messageLink: message.link ?? null,
        rawText: message.text,
        parsedSeason: decision.parsed.season,
        parsedEpisode: dateIdentity ? null : decision.parsed.episode,
        parsedRangeFrom: decision.parsed.episodeRange?.from ?? null,
        parsedRangeTo: decision.parsed.episodeRange?.to ?? null,
        parsedQuality: decision.parsed.quality,
        parsedCollection: decision.parsed.collection,
        quality: decision.quality,
        sizeBytes: attachment.sizeBytes ?? null,
        media: {
          width: media.width,
          height: media.height,
          durationSeconds: media.durationSeconds,
          videoCodec: media.videoCodec,
        },
        attachmentKey: attachment.attachmentKey,
        attachmentName: attachment.fileName,
        verdict: decision.verdict,
        reason: decision.reason,
        reviewState,
        seasonNumber,
        episodeNumber,
        airDate: isVariety ? decision.airDate : null,
        part: isVariety ? decision.part : null,
        segmentIndex,
        segmentBase,
        at: now.toISOString(),
      });
      if (inserted) count += 1;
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
    // message is no longer on a scanned page) are repaired without re-reading
    // the message, so production seg2/seg3 rows get downloaded after a restart.
    // It writes, so it belongs to this batch's transaction: the repair and the
    // rows it repairs are one observation.
    if (isVariety) relinkSegmentContinuations(subscription.id, drama.id, now);

    return count;
  });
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
  /** 实测元数据（migration 032）：跨来源复用时随行带过去，不然会被写成 NULL。 */
  width: number | null;
  height: number | null;
  duration_seconds: number | null;
  video_codec: string | null;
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

  const titles = [
    ...new Set(
      [drama.title, ...dramaAliases(drama.id)]
        .map((title) => String(title ?? '').trim())
        .filter((title) => title !== ''),
    ),
  ];
  if (titles.length === 0) return { ingested: 0, scrutinized: 0 };

  const lookbackHours = crossSourceLookbackHours();
  const cutoff = new Date(now.getTime() - lookbackHours * 3600_000).toISOString();
  const likeClauses = titles.map(() => "c.raw_text LIKE ? ESCAPE '\\'").join(' OR ');
  const rows = all<CrossSourceCandidateRow>(
    `SELECT c.id, c.source_id, c.message_key, c.message_link, c.raw_text,
            c.parsed_season, c.parsed_episode, c.parsed_range_from, c.parsed_range_to,
            c.parsed_quality, c.parsed_collection, c.size_bytes,
            c.width, c.height, c.duration_seconds, c.video_codec,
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

  const matchContext = matchContextFor({ drama, subscription });
  const stamp = now.toISOString();
  // One reuse pass is one write unit: the loop used to autocommit one INSERT per
  // reused message (up to `CROSS_SOURCE_MAX_ROWS`, i.e. 500 WAL commits) for a
  // single read of foreign rows. The summary event stays outside this
  // transaction: it reports rows that are already committed, and a failing event
  // write must not un-reuse messages the next scan would just find again.
  const reused = atomically(() => {
    let count = 0;
    let highest = 0;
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
      const inserted = insertReusedCandidate({
        subscriptionId: subscription.id,
        // Never the subscription's own source: the download worker resolves the
        // channel from here, and the message lives on the foreign one.
        sourceId: row.source_id,
        dramaId: drama.id,
        messageKey: row.message_key,
        messageLink: row.message_link,
        rawText: row.raw_text,
        parsedSeason: row.parsed_season,
        parsedEpisode: row.parsed_episode,
        parsedRangeFrom: row.parsed_range_from,
        parsedRangeTo: row.parsed_range_to,
        parsedQuality: row.parsed_quality,
        parsedCollection: decision.parsed.collection,
        quality: decision.quality,
        sizeBytes: row.size_bytes,
        // 复用的行带着原扫描时落库的实测元数据：新行没有重读消息，不 copy 就丢了。
        media: {
          width: row.width,
          height: row.height,
          durationSeconds: row.duration_seconds,
          videoCodec: row.video_codec,
        },
        attachmentKey: row.attachment_key,
        attachmentName: row.attachment_name,
        reason: decision.reason,
        seasonNumber: decision.seasonNumber,
        episodeNumber: decision.episodeNumber,
        at: stamp,
      });
      if (!inserted) continue;
      count += 1;
      if (decision.episodeNumber !== null) {
        highest = Math.max(highest, decision.episodeNumber);
      }
    }
    return { ingested: count, maxEpisode: highest };
  });
  const { ingested, maxEpisode } = reused;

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

/* --------------------------------------------------------- search-hit seed */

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
  const subscription = get<SubscriptionRow>('SELECT * FROM subscriptions WHERE id = ?', subscriptionId);
  if (!subscription) throw new Error('订阅规则不存在');
  const source = findSource(subscription.source_id);
  if (!source) throw new Error('订阅来源不存在');
  const drama = findDrama(subscription.drama_id);
  if (!drama) throw new Error('订阅剧集不存在');

  const now = new Date();
  const ingested = ingestCandidateMessages(subscription, source, drama, messages, now);
  const matchedCandidates = countMatchedCandidates(subscription.id);
  // The same `queueMissing` default as a scan (`claim: true` unless refused).
  // This path ingests even when the caller only wants the candidates.
  const queueMissing = options.queueMissing ?? true;
  if (!queueMissing || messages.length === 0) {
    return { ingested, matchedCandidates, tasksCreated: 0, taskIds: [] };
  }

  // Seed candidates are authoritative observations of what the source offers;
  // sync first so the aired boundary is derived from them (the messages may be
  // far older than the current head).
  const sync = syncAiredCompletion(drama.id);
  // Size-floor acceptance is an operator action: retryable terminal tasks are
  // re-queued immediately instead of waiting for the hourly backoff.
  const units = missingUnits(subscription, drama, sync.boundary.boundary, now);
  // QQ watch tasks are manual (matches the normal immediate-scan behaviour):
  // `automated=false` tasks, retryable terminal rows re-queued right away.
  const queued = requestUnits(subscription, drama, units, {
    mode: 'scheduled',
    now,
    automated: false,
    airedBoundary: sync.boundary.boundary,
    retry: 'immediate',
  });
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

/* ----------------------------------------------------------------- one scan */

/**
 * Persist per-source scan bookkeeping. There is no shared source-level cursor
 * any more (migration 017 dropped `sources.cursor_json`); scan positions are
 * owned by `./scan-plan.ts`.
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

/** Merge seed (search-hit) messages with the scanned pages. */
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

/**
 * Task states that are still waiting (never archive/publish) and safe to cancel:
 * the in-flight states that have not started (`task-queue.UNSTARTED_TASK_STATES`).
 * A running download/verify/archive is never cancelled by an aired-boundary move.
 */
const CANCELLABLE_UPCOMING_TASK_STATES = UNSTARTED_TASK_STATES;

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
  // The air boundary moved once, so every cancellation it causes is one fact:
  // one transaction instead of two autocommits (UPDATE + event) per task, so
  // the cancellations and the events explaining them always commit together.
  //
  // Known window, documented rather than fixed: `recordEvents` broadcasts to the
  // SSE subscribers from *inside* the caller's transaction — `events.atomically`
  // sees `db.isTransaction` and does not open a nested BEGIN, and its `emit`
  // loop runs before it returns, i.e. before the COMMIT that closes this
  // callback. If that COMMIT fails (IO error, or SQLITE_BUSY past
  // `busy_timeout`), the task rows and their event rows roll back while live
  // subscribers have already received the "已跳过" notices. The persisted log
  // stays consistent (`/api/events/recent` reads the rolled-back table), and the
  // next scan cancels the same still-waiting tasks and re-emits, so the stream
  // converges on the truth; only that one broadcast is ahead of it. Anything
  // appended after `recordEvents(...)` inside this callback would widen the
  // window by its own failure modes, so it stays the last statement.
  //
  // Closing the window for good needs a commit hook (emit only after COMMIT),
  // which `db/index.ts` does not offer; not worth it for one stale warning.
  return atomically(() => {
    let cancelled = 0;
    const notices: RecordEventInput[] = [];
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
      notices.push({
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
    // One batch for every warning of this boundary move: `recordEvents` joins
    // the transaction this loop already owns (it never opens a nested BEGIN), so
    // the cancellations and the events that explain them commit together.
    recordEvents(notices);
    return cancelled;
  });
}

/** `true` when the subscription's schedule has not reached this scan clock. */
function notDue(subscription: SubscriptionRow, now: Date): boolean {
  const stamp = subscription.next_run_at;
  if (stamp === null || stamp.trim() === '') return false;
  const at = Date.parse(stamp);
  return Number.isFinite(at) && at > now.getTime();
}

/* --------------------------------------------- the scan as facts/decisions/writer */

/**
 * One step of a scan. The *order* of these steps is the scan's correctness: an
 * ingest has to land before the coverage read, the completion sync before the
 * aired boundary, the tasks before the cursor. It used to be implicit in 300
 * interleaved lines; it is now the value `decideScan()` returns and
 * `applyScanDecisions()` refuses to deviate from.
 *
 * Steps named `coverage` / `missing-units` are **reads** — they are steps
 * because their *position* matters, not because they write.
 */
export type ScanStep =
  /** Cursor advances observed while reading the pages (head + backfill). */
  | 'cursor-pages'
  /** Candidate rows of this scan (`ingestCandidateMessages`). */
  | 'ingest'
  /** Foreign messages another drama's scan stored (`refreshCrossSourceCandidates`). */
  | 'cross-refresh'
  /** Automatic completion + aired boundary (`syncAiredCompletion`). */
  | 'sync-aired-completion'
  /** Waiting automated tasks beyond the moved boundary (never date mode). */
  | 'cancel-upcoming'
  /** Read: coverage of the drama *after* the boundary moved. */
  | 'coverage'
  /** Read: downloadable gaps of this subscription after the ingest. */
  | 'missing-units'
  /** Tasks: retry/retire policy plus (policy permitting) create. */
  | 'request-tasks'
  /** `initial_catchup_remaining` of a first-creation sweep. */
  | 'cursor-catchup'
  /** The temporary size-floor bypass ends with this scan. */
  | 'clear-allow-small-files'
  /** `last_scan_at` / `next_run_at` (`subscriptions.recordScanResult`). */
  | 'scan-result'
  /** `subscription_missing` (coverage view; never a fallback's). */
  | 'missing-replace'
  /** `sources.last_scan_at` / health. */
  | 'source-state'
  /** Scheduler hook: a fallback may have handed its targets off. */
  | 'fallback-handoff'
  /** The one scan event. */
  | 'event';

/** Every step name, so a reader (and the tests) can see the closed vocabulary. */
export const SCAN_STEPS: readonly ScanStep[] = [
  'cursor-pages',
  'ingest',
  'cross-refresh',
  'sync-aired-completion',
  'cancel-upcoming',
  'coverage',
  'missing-units',
  'request-tasks',
  'cursor-catchup',
  'clear-allow-small-files',
  'scan-result',
  'missing-replace',
  'source-state',
  'fallback-handoff',
  'event',
];

/**
 * Episode/variety order: ingest → cross-source reuse → completion/boundary →
 * cancel → coverage → gaps → tasks → catch-up cursor → bookkeeping → event.
 * Page cursors are written first because they describe reads that already
 * happened; the catch-up budget lands *after* the tasks, which is the historical
 * order (a tick that queued a batch may not claim the sweep finished before it).
 */
const EPISODE_SCAN_ORDER: readonly ScanStep[] = [
  'cursor-pages',
  'ingest',
  'cross-refresh',
  'sync-aired-completion',
  'cancel-upcoming',
  'coverage',
  'missing-units',
  'request-tasks',
  'cursor-catchup',
  'clear-allow-small-files',
  'scan-result',
  'missing-replace',
  'source-state',
  'fallback-handoff',
  'event',
];

/**
 * Movie order: a movie is one resource, so there is no aired boundary, no
 * upcoming cancellation and **no missing units** — the movie branch never reads
 * the gap list (`missing-replace` always writes an empty view).
 */
const MOVIE_SCAN_ORDER: readonly ScanStep[] = [
  'cursor-pages',
  'ingest',
  'cross-refresh',
  'cursor-catchup',
  'coverage',
  'request-tasks',
  'scan-result',
  'missing-replace',
  'source-state',
  'event',
];

/** What one scan observed. A plain value: the writer's and the tests' input. */
export interface ScanFacts {
  /** Scan clock (one timestamp for the whole scan). */
  now: Date;
  /** The caller's request, normalised once (`queueMissing` is a boolean here). */
  intent: {
    manual: boolean;
    /** `intent.queueMissing ?? true` — the only place that default is applied. */
    queueMissing: boolean;
    fromLatest: boolean;
    /** Search-hit messages were provided (`seedMessages.length > 0`). */
    seeded: boolean;
    seedCount: number;
    seedSearchPages: number | null;
  };
  mediaType: 'tv' | 'variety' | 'movie';
  /** Page budget and cursor facts (`scan-plan.planScan`). */
  plan: ScanPlan;
  /** Catch-up arithmetic after the pages were read (`scan-plan.settleScan`). */
  settlement: ScanSettlement;
  /** Pages read by this scan (head + backfill). */
  pages: number;
  backfillPagesScanned: number;
  /** Messages to ingest (search seed merged with the scanned pages). */
  messageCount: number;
  messages: WebMessage[];
  /**
   * Cursor advances the reads produced, in read order. Facts, not decisions:
   * the page reader produced them; `decideScan` decides to persist them.
   */
  cursorWrites: ScanRecord[];
  /** Delay before the next catch-up tick (`INITIAL_CATCHUP_CONTINUE_MS`). */
  catchUpContinueMs: number;
  /** Subscription columns the decision needs (no row identity beyond `id`). */
  subscription: {
    id: number;
    kind: string;
    allowSmallFiles: boolean;
    nextRunAt: string | null;
    intervalSeconds: number;
  };
}

/** Existing-task policy of the queue step (`queueing.QueueOptions.retry`). */
export type ScanRetryPolicy = 'backoff' | 'immediate';

/** The one task policy the scan can choose between. */
export interface ScanTaskPolicy {
  /** Create tasks for gaps with none (`false` = read half of the queue step). */
  create: boolean;
  /** `automated` flag of created tasks (a manual scan creates manual tasks). */
  automated: boolean;
  /** Existing-task policy; a manual scan retries immediately. */
  retry: ScanRetryPolicy;
}

/**
 * What one scan decided. **Pure value**: no callback, no database handle, no
 * side effect — `applyScanDecisions()` is the only code that acts on it.
 */
export interface ScanDecisions {
  branch: 'movie' | 'episode';
  mediaType: 'tv' | 'variety' | 'movie';
  /** The exact write/read order of this scan (`SCAN_STEPS` subset). */
  order: ScanStep[];
  /** Cursor advances to persist, in the order the pages were read. */
  cursorWrites: ScanRecord[];
  /** `initial_catchup_remaining` to persist (`null` = no write at all). */
  cursorCatchUp: number | null;
  tasks: { kind: 'movie' | 'units'; policy: ScanTaskPolicy };
  /** The temporary size-floor bypass served its purpose. */
  clearAllowSmallFiles: boolean;
  /** `subscriptions.next_run_at` this scan writes. */
  nextRunAt: string;
  /**
   * `subscription_missing` payload: the coverage view, or `[]` (a fallback never
   * publishes coverage; a movie has no episode gaps).
   */
  missingReplace: 'coverage' | 'empty';
  /** Scheduler-owned hand-off after the queue step. */
  handoff: 'fallback-queue-settled' | 'none';
  /** Which scan event the writer records once every write landed. */
  event: 'movie' | 'scan' | 'catch-up-done' | 'catch-up-progress';
}

/** What the writer actually produced (task ids, counts, the post-write reads). */
export interface ScanApplied {
  ingested: number;
  crossIngested: number;
  matchedCandidates: number;
  tasksCreated: number;
  taskIds: number[];
  tasksRetried: number;
  retriedTaskIds: number[];
  cancelledUpcoming: number;
  airedBoundary: number;
  boundarySource: AiredBoundarySource;
  /** `null` until the `coverage` step ran. */
  coverage: CoverageDTO | null;
  /** Gaps offered to the queue step (`[]` before it ran / for a movie). */
  units: MissingEpisode[];
  /** Per-unit outcome of the queue step (`null` before it ran). */
  queued: QueueOutcome | null;
  /** Date-named variety: no aired boundary, nothing to cancel. */
  dateMode: boolean;
}

/** Everything the writer needs. `effects` is its input, never the facts'. */
export interface ScanWriteInput {
  subscription: SubscriptionRow;
  source: SourceRow;
  drama: DramaRow;
  now: Date;
  facts: ScanFacts;
  decisions: ScanDecisions;
  /**
   * Scheduler-owned side effects (fallback subscriptions). They are a *writer*
   * input: `collectScanFacts` / `decideScan` never see or trigger them.
   */
  effects?: ScanHooks;
}

export interface ScanFactsInput {
  intent: ScanIntent;
  subscription: SubscriptionRow;
  source: SourceRow;
  drama: DramaRow;
  adapter: ReturnType<typeof getAdapter>;
  now: Date;
}

/** Input of the pure search-seed gap estimate (`estimateSeedGapPages`). */
export interface SeedGapInput {
  /** Cursor dialect: numeric mid spaces only (`offset`/unknown return 0). */
  dialect: 'message_id' | 'offset' | null;
  /** The scan carried search-hit messages. */
  seeded: boolean;
  /** An explicit first-creation catch-up already owns the sweep budget. */
  catchUpActive: boolean;
  /** The caller wants tasks queued (a read-only scan has no gap to chase). */
  queueMissing: boolean;
  /** The backfill sweep already reached the channel start. */
  backfillDone: boolean;
  /** Backfill pages this scan read. */
  backfillPagesScanned: number;
  /** This subscription has no stored backfill position yet (`backfill_pages=0`). */
  backfillRestartsAtHead: boolean;
  /** Cursor after the newest page (`null` = channel end). */
  latestNextCursor: string | null;
  /** Stored backfill position (bare value, no dialect prefix). */
  backfillCursor: string | null;
  /** `nextCursor` of the last backfill page read by this scan. */
  lastBackfillNextCursor: string | null;
  /** Messages located by keyword search. */
  seedMessages: readonly { messageKey?: string | null }[];
  /** Cap: the plan's first-creation budget (`INITIAL_CATCHUP_PAGES` / override). */
  seedCatchUpPages: number;
}

/** Pure numeric position: pure digits, non-negative safe integer (`null` otherwise). */
function numericCursorPosition(raw: string | null | undefined): number | null {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * Bounded backfill budget for the gap between the next backfill continuation
 * and the oldest search hit (`0` = no budget due).
 *
 * Search hits seed their own episodes/tasks immediately, but semantic hits can
 * sit older than empty-text split segments (e.g. variety seg2/seg3) that keyword
 * search cannot find. Anchoring the cursor at the oldest hit would permanently
 * skip the messages between the newest page and that hit; instead the seeded
 * scan starts a bounded catch-up from the next backfill position. Numeric
 * message-id spaces only: mock offsets (or any non-numeric key) return `0`.
 */
export function estimateSeedGapPages(input: SeedGapInput): number {
  if (input.dialect !== 'message_id') return 0;
  if (!input.seeded || input.catchUpActive || !input.queueMissing) return 0;
  if (input.backfillDone) return 0;
  const frontierRaw =
    input.backfillPagesScanned > 0 && !input.backfillDone
      ? input.lastBackfillNextCursor
      : input.backfillRestartsAtHead
        ? input.latestNextCursor
        : input.backfillCursor;
  const frontier = numericCursorPosition(frontierRaw);
  if (frontier === null) return 0;

  let oldest: number | null = null;
  for (const message of input.seedMessages) {
    const value = numericCursorPosition(message.messageKey);
    if (value === null) continue;
    if (oldest === null || value < oldest) oldest = value;
  }
  if (oldest === null || frontier <= oldest) return 0;

  const cap = Number.isFinite(input.seedCatchUpPages) ? Math.max(0, Math.trunc(input.seedCatchUpPages)) : 0;
  if (cap === 0) return 0;
  const pages = Math.ceil((frontier - oldest) / DEFAULT_SCAN_LIMIT);
  return Math.min(Math.max(1, pages), cap);
}

/**
 * **Facts**: read the pages and settle the catch-up. Read-only towards the
 * database — the cursor advances are *journaled* into `cursorWrites` and the
 * writer applies them, which is why this function contains no `run(`/`get<`/
 * `all<` and calls no write owner (contract O1).
 *
 * Package 1 scan model:
 *  1. always read the newest page first, so a newly posted episode is never
 *     missed (this was the `fromLatest` behaviour, now the default);
 *  2. then advance the subscription's *backfill* position towards older
 *     history: one page for a scheduled/manual scan, up to `backfillPages`
 *     for an explicit caller (QQ first catch-up), none for a plain
 *     `fromLatest` scan.
 * The two positions are per subscription, so several subscriptions on the
 * same source can no longer swallow each other's episodes.
 */
export async function collectScanFacts(input: ScanFactsInput): Promise<ScanFacts> {
  const { intent, subscription, source, drama, adapter, now } = input;
  const fromLatest = intent.fromLatest === true;
  const mode: ScanMode = fromLatest ? 'fromLatest' : intent.manual === true ? 'manual' : 'scheduled';
  // Slice 4 (search-first): the keyword search already located the older
  // episodes, so they seed this scan and the 100-page catch-up is skipped.
  const seedMessages = intent.seedMessages ?? [];
  const seeded = seedMessages.length > 0;
  const plan = planScan(subscription, {
    mode,
    manual: intent.manual === true,
    mediaType: drama.media_type,
    seeded,
    // 游标方言：存的游标属于另一套适配器时显式失败，绝不静默换分页步进（S5/E5）。
    dialect: cursorDialectOf(adapter.mode),
    ...(intent.backfillPages === undefined ? {} : { backfillPages: intent.backfillPages }),
  });
  // 方言不符（值里的前缀写着另一套适配器）：这一拍不能用这条游标分页 ——
  // 清游标后从头部重扫（S5 补丁 2）。重启后 Map 为空也照样判得出来，因为前缀
  // 就是持久化事实；这是生产路径，不是测试专用分支。
  const dialectFacts = plan.cursorDialect;
  if (dialectFacts !== undefined && dialectFacts.state === 'recover') {
    const stored = cursorState(subscription.id);
    throw new CursorRecoverySignal({
      subscriptionId: subscription.id,
      reason: 'dialect_changed',
      stored: dialectFacts.stored,
      requested: dialectFacts.requested,
      cursor: dialectFacts.cursor,
      cleared: { latest: stored.latestCursor, backfill: stored.backfillCursor },
    });
  }

  // Materialise the cursor row: a first scan is seeded with the configured
  // catch-up budget (an existing row is left untouched). Journaled, not written:
  // it is the first cursor record the writer applies.
  const cursorWrites: ScanRecord[] = [{ createCatchUp: plan.seedCatchUpPages, at: now }];
  const messages: WebMessage[] = [];
  let pages = 0;

  const latestPage = await adapter.scan({
    channelKey: source.channel_key,
    cursor: null,
    limit: DEFAULT_SCAN_LIMIT,
  });
  pages += 1;
  messages.push(...latestPage.messages);
  cursorWrites.push({ latestCursor: latestPage.nextCursor, at: now });
  // 最新一页见过的最大位置：判断「旧游标读出的空页」是方言不符还是「真的到头了」。
  const newestObserved = latestPage.messages.reduce(
    (max, message) => Math.max(max, Number.parseInt(message.messageKey, 10) || 0),
    0,
  );

  // The newest page already reaches the end of the channel: there is no older
  // history to sweep, so an initial catch-up is complete as soon as this page
  // was read (and tasks may be queued right away).
  const channelEnd = latestPage.nextCursor === null;

  // First-creation automatic catch-up (plan §3): a brand-new subscription reads
  // up to `INITIAL_CATCHUP_PAGES` older pages in batches and queues no task until
  // the sweep finishes; the finishing tick queues every discovered gap at once.
  // Movies are a single resource, so the sweep never applies to them.
  // A search seed has already located the older episodes: no sweep is needed at
  // all (the plan above already cleared the budget).
  let backfillDone = plan.backfillDone;
  let backfillPagesScanned = 0;
  let lastBackfillNextCursor: string | null = null;
  if (plan.backfillDue) {
    // A never-backfilled subscription starts right after the newest page,
    // ignoring any stored seed (see `plan.backfillRestartsAtHead`).
    let backfillCursor = plan.backfillRestartsAtHead ? latestPage.nextCursor : plan.backfillCursor;
    while (backfillCursor !== null && backfillPagesScanned < plan.backfillPages) {
      const backfillPage = await adapter.scan({
        channelKey: source.channel_key,
        cursor: backfillCursor,
        limit: DEFAULT_SCAN_LIMIT,
      });
      pages += 1;
      backfillPagesScanned += 1;
      lastBackfillNextCursor = backfillPage.nextCursor;
      // 「旧游标 + 空页 + end」= 这条位置指向不存在的消息（把 mid 当 offset，或
      // 反过来），不是「历史扫完了」。把它当终点就是永久漏历史，所以这里改为
      // 清游标重扫（只有第一页有证据：之后的位置来自本次的适配器）。
      if (
        dialectFacts?.state === 'legacy' &&
        dialectFacts.column === 'backfill' &&
        !plan.backfillRestartsAtHead &&
        backfillPagesScanned === 1 &&
        backfillPage.messages.length === 0 &&
        backfillPage.end &&
        // 两个必要条件把「合法的历史终点」挡在外面（否则会清掉一条好位置、白跑
        // 一次全量重扫）：
        //  1. 最新一页并**没有**到头（`channelEnd === false`）：频道里确实还有更老的
        //     历史可丢，才值得判方言不符。最新页已经读完整个频道时，空页不丢任何东西；
        //  2. 旧游标比见过的**最新**位置还新：适配器不可能产出这种「历史终点」
        //     （mid 被当成 offset 的典型形状），而 ≤ 最新消息的位置可能只是刚好走到
        //     频道起点。
        !channelEnd &&
        positionsBeyondNewest(dialectFacts.cursor, newestObserved)
      ) {
        const stored = cursorState(subscription.id);
        throw new CursorRecoverySignal({
          subscriptionId: subscription.id,
          reason: 'legacy_cursor_empty_page',
          stored: null,
          requested: dialectFacts.requested,
          cursor: dialectFacts.cursor,
          cleared: { latest: stored.latestCursor, backfill: stored.backfillCursor },
        });
      }
      messages.push(...backfillPage.messages);
      const done = backfillPage.end || backfillPage.nextCursor === null;
      backfillDone = done;
      cursorWrites.push({
        backfill: done ? backfillCursor : backfillPage.nextCursor,
        backfillDone: done,
        backfillPages: plan.backfillPagesBefore + backfillPagesScanned,
        at: now,
      });
      backfillCursor = done ? null : backfillPage.nextCursor;
    }
    if (backfillPagesScanned === 0) {
      // The latest page already reached the end of the channel: nothing older
      // to read, so the sweep is complete without re-reading the same page.
      backfillDone = true;
      cursorWrites.push({
        backfill: null,
        backfillDone: true,
        backfillPages: plan.backfillPagesBefore,
        at: now,
      });
    }
  }

  const settled = settleScan(plan, { channelEnd, backfillDone, backfillPagesScanned });
  const queueMissing = intent.queueMissing ?? true;
  const seedGapPages = estimateSeedGapPages({
    dialect: cursorDialectOf(adapter.mode),
    seeded,
    catchUpActive: plan.catchUpActive,
    queueMissing,
    backfillDone,
    backfillPagesScanned,
    backfillRestartsAtHead: plan.backfillRestartsAtHead,
    latestNextCursor: latestPage.nextCursor,
    backfillCursor: plan.backfillCursor,
    lastBackfillNextCursor,
    seedMessages,
    seedCatchUpPages: plan.seedCatchUpPages,
  });
  // Keep `catchUpContinues=false`: this seeded scan still queues its search
  // hits now. The budget only schedules the next catch-up ticks to sweep the
  // gap continuously from the newest page's end.
  const settlement =
    seedGapPages > 0
      ? {
          ...settled,
          catchUpRemaining: seedGapPages,
          catchUpFinished: false,
          catchUpToPersist: seedGapPages,
          nextRunHint: 'catchUpContinue' as const,
        }
      : settled;
  // Seed (search-hit) messages join the scanned pages; `messageKey` dedupes so a
  // hit that is also on the latest page is ingested once.
  const scanMessages = seeded ? mergeSeedMessages(seedMessages, messages) : messages;

  return {
    now,
    intent: {
      manual: intent.manual === true,
      queueMissing: intent.queueMissing ?? true,
      fromLatest,
      seeded,
      seedCount: seedMessages.length,
      seedSearchPages: intent.seedSearchPages ?? null,
    },
    // variety is episodic (same path as tv); only movie takes the single-resource.
    mediaType: plan.isMovie ? 'movie' : drama.media_type === 'variety' ? 'variety' : 'tv',
    plan,
    settlement,
    pages,
    backfillPagesScanned,
    messageCount: scanMessages.length,
    messages: scanMessages,
    cursorWrites,
    catchUpContinueMs: initialCatchupContinueMs(),
    subscription: {
      id: subscription.id,
      kind: subscription.kind,
      allowSmallFiles: subscription.allow_small_files === 1,
      nextRunAt: subscription.next_run_at,
      intervalSeconds: subscription.schedule_interval_seconds,
    },
  };
}

/**
 * **Decisions**: pure. Reads nothing, writes nothing, calls no owner — it maps
 * the facts above to the ordered write plan (contract O1/O2/O3).
 *
 * The only default applied here is the intent normalisation performed by
 * `collectScanFacts` (`queueMissing`): every other number either comes from the
 * facts or from the catch-up policy.
 */
export function decideScan(facts: ScanFacts): ScanDecisions {
  const movie = facts.mediaType === 'movie';
  const hint = facts.settlement.nextRunHint;
  const normalNextRunAt = new Date(
    facts.now.getTime() + Math.max(60, facts.subscription.intervalSeconds) * 1000,
  ).toISOString();
  const nextRunAt =
    hint === 'manual'
      ? (facts.subscription.nextRunAt ?? normalNextRunAt)
      : hint === 'catchUpContinue'
        ? new Date(facts.now.getTime() + facts.catchUpContinueMs).toISOString()
        : normalNextRunAt;
  // While the catch-up is still running nothing may be queued (plan §3); the
  // finishing tick queues every discovered gap in one batch. An explicit
  // `queueMissing:false` keeps suppressing tasks even on that finishing tick —
  // the retry/retirement policy still runs (it is not a queue write).
  const policy: ScanTaskPolicy = {
    create: !facts.settlement.catchUpContinues && facts.intent.queueMissing,
    automated: !facts.intent.manual,
    retry: facts.intent.manual ? 'immediate' : 'backoff',
  };
  const event: ScanDecisions['event'] = movie
    ? 'movie'
    : facts.plan.catchUpActive
      ? facts.settlement.catchUpFinished
        ? 'catch-up-done'
        : 'catch-up-progress'
      : 'scan';
  // Size-floor acceptance is temporary: once the initial catch-up has queued its
  // batch and no older sweep remains (finished / channel end / 100-page cap, or
  // no sweep pending at all), restore the global floor. A seeded gap budget
  // keeps it alive until that background catch-up finishes too. Tasks and media
  // created by this scan are unaffected.
  const clearAllowSmallFiles =
    !movie &&
    facts.subscription.allowSmallFiles &&
    !facts.settlement.catchUpContinues &&
    facts.settlement.catchUpRemaining === 0;
  return {
    branch: movie ? 'movie' : 'episode',
    mediaType: facts.mediaType,
    // A step whose precondition never held is *absent*, so the writer's guard
    // accepts exactly this list (no conditional branching off the order).
    order: (movie ? MOVIE_SCAN_ORDER : EPISODE_SCAN_ORDER).filter(
      (step) =>
        (step !== 'cursor-catchup' || facts.settlement.catchUpToPersist !== null) &&
        (step !== 'clear-allow-small-files' || clearAllowSmallFiles),
    ),
    cursorWrites: facts.cursorWrites,
    cursorCatchUp: facts.settlement.catchUpToPersist,
    tasks: { kind: movie ? 'movie' : 'units', policy },
    clearAllowSmallFiles,
    nextRunAt,
    // Fallbacks never publish drama coverage: their `subscription_missing` stays
    // empty so the home/list missing totals keep counting the primary only.
    missingReplace: movie || facts.subscription.kind === 'fallback' ? 'empty' : 'coverage',
    handoff: movie ? 'none' : 'fallback-queue-settled',
    event,
  };
}

/** `搜索命中 3 条，跳过首建回补；` — the seed prefix of both event messages. */
function seedPrefix(facts: ScanFacts): string {
  return facts.intent.seeded ? `搜索命中 ${facts.intent.seedCount} 条，跳过首建回补；` : '';
}

/** `（fromLatest：…）` suffix of both event messages. */
function fromLatestNote(facts: ScanFacts): string {
  if (!facts.intent.fromLatest) return '';
  return facts.backfillPagesScanned === 0
    ? '（fromLatest：最新页扫描，未推进回补位）'
    : `（fromLatest：最新页扫描 + 回补 ${facts.backfillPagesScanned} 页）`;
}

/** `seedEventData` of the scan event (empty unless the scan was search-seeded). */
function seedEventData(facts: ScanFacts): Record<string, unknown> {
  if (!facts.intent.seeded) return {};
  return {
    discovery: 'search',
    seedMessages: facts.intent.seedCount,
    skippedCatchup: true,
    ...(facts.intent.seedSearchPages === null ? {} : { seedSearchPages: facts.intent.seedSearchPages }),
  };
}

/**
 * Units that were gap candidates for this scan (queued or skipped): the
 * retry/retire/duplicate/live rows are excluded, mirroring the historical
 * "downloadable gaps" list the event used to report.
 */
function downloadableUnits(applied: ScanApplied): MissingEpisode[] {
  return applied.units.filter((_unit, index) => {
    const entry = applied.queued?.units[index];
    if (entry === undefined) return true;
    if (entry.status === 'retried' || entry.status === 'retired' || entry.status === 'duplicate') {
      return false;
    }
    return (
      entry.reason !== 'live_task' &&
      entry.reason !== 'already_archived' &&
      entry.reason !== 'rejected_candidate'
    );
  });
}

/** The episode/variety scan event, rendered from facts + decisions + receipts. */
function renderEpisodeScanEvent(
  facts: ScanFacts,
  decisions: ScanDecisions,
  applied: ScanApplied,
  coverage: CoverageDTO,
): { message: string; data: unknown } {
  const scanPrefix = facts.intent.manual ? '手动' : '订阅';
  const retriedNote = applied.tasksRetried > 0 ? `，重新排队 ${applied.tasksRetried} 个失败任务` : '';
  const catchUpMessage =
    decisions.event === 'catch-up-done'
      ? `${scanPrefix} #${facts.subscription.id} 初始回补完成：累计 ${facts.settlement.catchUpPagesTotal} 页，匹配候选 ${applied.matchedCandidates} 个，一次性创建 ${applied.tasksCreated} 个任务${facts.settlement.catchUpCapReached ? '（更早历史按小时继续回补）' : ''}${retriedNote}`
      : decisions.event === 'catch-up-progress'
        ? `${scanPrefix} #${facts.subscription.id} 初始回补中：本轮 ${facts.pages} 页，累计 ${facts.settlement.catchUpPagesTotal} 页，剩余 ${facts.settlement.catchUpRemaining} 页，暂不建任务${retriedNote}`
        : null;
  const scanMessage = applied.dateMode
    ? `${seedPrefix(facts)}${scanPrefix} #${facts.subscription.id} 扫描完成：${facts.pages} 页 / ${facts.messageCount} 条消息，匹配候选 ${applied.matchedCandidates} 个，已知 ${coverage.total} 期，缺 ${coverage.missingTotal} 期，${facts.intent.manual ? `手动任务 ${applied.tasksCreated} 个` : `可自动下载 ${applied.tasksCreated} 期`}${retriedNote}${fromLatestNote(facts)}`
    : `${seedPrefix(facts)}${scanPrefix} #${facts.subscription.id} 扫描完成：${facts.pages} 页 / ${facts.messageCount} 条消息，匹配候选 ${applied.matchedCandidates} 个，已播边界 ${applied.airedBoundary}，覆盖率缺集 ${coverage.missingTotal} 个，未播出 ${coverage.upcomingCount} 个，${facts.intent.manual ? `手动任务 ${applied.tasksCreated} 个` : `可自动下载 ${applied.tasksCreated} 个`}${applied.cancelledUpcoming > 0 ? `，取消越界自动任务 ${applied.cancelledUpcoming} 个` : ''}${retriedNote}${fromLatestNote(facts)}`;
  return {
    message: catchUpMessage ?? scanMessage,
    data: {
      ...seedEventData(facts),
      ingested: applied.ingested,
      crossIngested: applied.crossIngested,
      missing: coverage.missing,
      downloadable: downloadableUnits(applied),
      ...(applied.dateMode
        ? { dateMode: true, observedDates: coverage.observedDates, missingDates: coverage.missingDates }
        : {}),
      pages: facts.pages,
      backfillPagesScanned: facts.backfillPagesScanned,
      manual: facts.intent.manual,
      airedBoundary: applied.airedBoundary,
      airedBoundarySource: applied.boundarySource,
      upcoming: coverage.upcoming,
      cancelledUpcoming: applied.cancelledUpcoming,
      matchedCandidates: applied.matchedCandidates,
      tasksRetried: applied.tasksRetried,
      retriedTaskIds: applied.retriedTaskIds,
      fromLatest: facts.intent.fromLatest,
      initialCatchupRemaining: facts.settlement.catchUpRemaining,
      initialCatchupFinished: facts.settlement.catchUpFinished,
      initialCatchupPages: facts.settlement.catchUpPagesTotal,
    },
  };
}

/** The movie scan event: a movie never reports boundary/upcoming counters. */
function renderMovieScanEvent(
  facts: ScanFacts,
  applied: ScanApplied,
  coverage: CoverageDTO,
): { message: string; data: unknown } {
  return {
    message: `${seedPrefix(facts)}${facts.intent.manual ? '手动' : '订阅'} #${facts.subscription.id} 电影扫描完成：${facts.pages} 页 / ${facts.messageCount} 条消息，电影候选 ${applied.matchedCandidates} 个，${facts.intent.manual ? '手动' : '自动'}任务 ${applied.tasksCreated} 个${fromLatestNote(facts)}`,
    data: {
      ...seedEventData(facts),
      ingested: applied.ingested,
      crossIngested: applied.crossIngested,
      mediaType: 'movie',
      pages: facts.pages,
      backfillPagesScanned: facts.backfillPagesScanned,
      manual: facts.intent.manual,
      taskIds: applied.taskIds,
      coverage,
      matchedCandidates: applied.matchedCandidates,
      fromLatest: facts.intent.fromLatest,
    },
  };
}

/**
 * **The writer** — the only function in this module that mutates a scan's rows.
 * It executes the decisions in `decisions.order` and refuses to run a step out
 * of that order (`at()`), so the value above stays authoritative instead of
 * becoming a comment. Every write goes through the owner module
 * (`scan-plan.recordScan`, `subscriptions.recordScanResult`,
 * `queueing.requestUnits/requestMovie`, `drama-progress.refreshProgress`,
 * `coverage.syncAiredCompletion`).
 *
 * The two scheduler callbacks are a *writer* input (`effects`): facts and
 * decisions never trigger them (S3 contract).
 */
export function applyScanDecisions(input: ScanWriteInput): ScanApplied {
  const { subscription, source, drama, now, facts, decisions, effects } = input;
  const order = decisions.order;
  let stepIndex = 0;
  const at = (step: ScanStep): void => {
    const expected = order[stepIndex];
    if (expected !== step) {
      // A programming error, never user data: the order the decisions name is
      // the order the writer must run (the tests assert the same list).
      throw new Error(`scan 次序漂移：期望执行 ${String(expected)}，实际执行 ${step}`);
    }
    stepIndex += 1;
  };
  /** The plan must be consumed exactly: an unexecuted step is drift too. */
  const finish = (): ScanApplied => {
    if (stepIndex !== order.length) {
      throw new Error(`scan 次序漂移：未执行的步骤 ${order.slice(stepIndex).join(' → ')}`);
    }
    return applied;
  };

  const applied: ScanApplied = {
    ingested: 0,
    crossIngested: 0,
    matchedCandidates: 0,
    tasksCreated: 0,
    taskIds: [],
    tasksRetried: 0,
    retriedTaskIds: [],
    cancelledUpcoming: 0,
    airedBoundary: 0,
    boundarySource: 'observed',
    coverage: null,
    units: [],
    queued: null,
    dateMode: false,
  };

  // Cursor advances describe reads that already happened: persist them first.
  // They are one journal of one read (head + up to `backfillPages` pages), so
  // they land in one transaction: a 50-page catch-up used to pay one WAL commit
  // per page just to record where it had been.
  at('cursor-pages');
  atomically(() => {
    for (const record of decisions.cursorWrites) recordScan(subscription.id, record);
  });

  at('ingest');
  applied.ingested = ingestCandidateMessages(subscription, source, drama, facts.messages, now);

  // Cross-subscription reuse (plan §C): messages another drama already stored
  // may match this subscription. Runs before `syncAiredCompletion` so a reused
  // episode immediately raises the aired boundary and becomes a missing episode.
  at('cross-refresh');
  applied.crossIngested = refreshCrossSourceCandidates(drama.id, now).ingested;

  if (decisions.branch === 'movie') {
    // The initial catch-up is a TV-history sweep; a movie never needs it.
    if (decisions.cursorCatchUp !== null) {
      at('cursor-catchup');
      recordScan(subscription.id, { catchUp: decisions.cursorCatchUp, at: now });
    }
    at('coverage');
    applied.coverage = coverageFor(drama.id);
    // task-36 movie mode: a movie is a single resource — exactly one idempotent
    // auto task. A movie is one unit, so the same seam decides it:
    // `create:false` is the read half ("scan without queueing"), which the movie
    // decision honours like the episode path does.
    at('request-tasks');
    const queued = requestMovie(subscription, drama, {
      // A scan (manual or scheduled) owns the historical
      // `subscription:{id}:movie` key; only the explicit click keys on the
      // candidate.
      mode: 'scheduled',
      automated: decisions.tasks.policy.automated,
      create: decisions.tasks.policy.create,
      now,
    });
    applied.queued = queued;
    applied.tasksCreated = queued.created;
    applied.taskIds = queued.taskIds;
    at('scan-result');
    recordScanResult(subscription.id, {
      lastScanAt: now.toISOString(),
      nextRunAt: decisions.nextRunAt,
    });
    at('missing-replace');
    // A movie carries no episode gaps: `refreshProgress` derives that from
    // coverage (the movie branch returns `missingEpisodes: []`), so the write
    // entry stays the only place that knows the projection.
    refreshProgress(subscription.id);
    at('source-state');
    persistSourceScanState(source.id, now);
    applied.matchedCandidates = countMatchedCandidates(subscription.id);
    at('event');
    recordEvent({
      category: 'scheduler',
      refType: 'subscription',
      refId: subscription.id,
      ...renderMovieScanEvent(facts, applied, requireCoverage(applied)),
    });
    return finish();
  }

  // task-21 v2: persist the automatic completion decision first (watching →
  // completed / auto revert), then only the aired range is eligible for missing
  // episodes and automatic tasks.
  at('sync-aired-completion');
  const sync = syncAiredCompletion(drama.id);
  applied.airedBoundary = sync.boundary.boundary;
  applied.boundarySource = sync.boundary.source;

  // Date mode has no aired boundary (0); cancelling "upcoming" tasks would kill
  // every date task, so it is skipped entirely. Read *here* because the ingest
  // step above may have just written `dramas.variety_format` (CAS).
  at('cancel-upcoming');
  applied.dateMode = facts.mediaType === 'variety' && resolveDramaVarietyFormat(drama.id) === 'date';
  applied.cancelledUpcoming = applied.dateMode
    ? 0
    : cancelUpcomingAutomatedTasks(drama.id, applied.airedBoundary);

  // `subscription_missing` is the *coverage* view, not the task queue: it is the
  // single source of truth shared with VS03's coverage/recompute (aired episodes
  // in [startEpisode..totalEpisodes] without an archived file). Auto tasks are
  // filtered separately by candidate availability in `missingUnits`.
  at('coverage');
  applied.coverage = coverageFor(drama.id);

  at('missing-units');
  applied.units = missingUnits(subscription, drama, applied.airedBoundary, now);

  at('request-tasks');
  const retriedTaskIds: number[] = [];
  const queued = requestUnits(subscription, drama, applied.units, {
    mode: 'scheduled',
    now,
    automated: decisions.tasks.policy.automated,
    airedBoundary: applied.airedBoundary,
    retry: decisions.tasks.policy.retry,
    create: decisions.tasks.policy.create,
    onRetried: (taskId) => retriedTaskIds.push(taskId),
    ...(effects?.onRetiredTask === undefined ? {} : { onRetired: effects.onRetiredTask }),
  });
  applied.queued = queued;
  applied.tasksCreated = queued.created;
  applied.taskIds = queued.taskIds;
  applied.retriedTaskIds = retriedTaskIds;
  applied.tasksRetried = retriedTaskIds.length;

  if (decisions.cursorCatchUp !== null) {
    at('cursor-catchup');
    recordScan(subscription.id, { catchUp: decisions.cursorCatchUp, at: now });
  }

  if (decisions.clearAllowSmallFiles) {
    at('clear-allow-small-files');
    recordScanResult(subscription.id, { clearAllowSmallFiles: true });
    recordEvent({
      category: 'scheduler',
      refType: 'subscription',
      refId: subscription.id,
      message: `订阅 #${subscription.id} 小文件临时放行已结束，恢复最小下载体积限制`,
      data: { subscriptionId: subscription.id, tasksCreated: applied.tasksCreated },
    });
  }

  at('scan-result');
  recordScanResult(subscription.id, {
    lastScanAt: now.toISOString(),
    nextRunAt: decisions.nextRunAt,
  });

  at('missing-replace');
  // The gap projection has one writer (`drama-progress.refreshProgress`): it recomputes
  // coverage and writes, and a non-primary (fallback) subscription persists an
  // empty list — the same reading `decisions.missingReplace` encodes for callers
  // that assert the *decision* (test/123) instead of the write.
  refreshProgress(subscription.id);

  at('source-state');
  persistSourceScanState(source.id, now);

  // Hand-off to the task queue: the fallback has done its job as soon as every
  // target episode has media or a live task.
  at('fallback-handoff');
  if (decisions.handoff === 'fallback-queue-settled') {
    effects?.onQueueSettled?.({ subscription, drama, now });
  }

  applied.matchedCandidates = countMatchedCandidates(subscription.id);
  at('event');
  recordEvent({
    category: 'scheduler',
    refType: 'subscription',
    refId: subscription.id,
    ...renderEpisodeScanEvent(facts, decisions, applied, requireCoverage(applied)),
  });
  return finish();
}

/**
 * 旧游标是不是「比见过的最新位置还新」（= 不可能是合法的历史终点）。
 *
 * 数字游标：`> newestObserved` 才算；非数字游标根本无法是位置，也按不符处理。
 * `newestObserved === 0`（这一页没有消息）时不做判断，避免误清。
 */
function positionsBeyondNewest(rawCursor: string, newestObserved: number): boolean {
  const value = Number.parseInt(rawCursor, 10);
  if (!Number.isFinite(value)) return true;
  if (newestObserved <= 0) return false;
  return value > newestObserved;
}

/** The post-write coverage read of the `coverage` step, or a drift error. */
function requireCoverage(applied: ScanApplied): CoverageDTO {
  if (applied.coverage === null) throw new Error('scan 次序漂移：coverage 未读取');
  return applied.coverage;
}

/** Map facts + receipts back to the frozen `ScanOutcome` (contract O4). */
function scanOutcomeOf(facts: ScanFacts, applied: ScanApplied): ScanOutcome {
  const coverage = requireCoverage(applied);
  const base = {
    status: 'scanned' as const,
    matched: applied.matchedCandidates,
    ingested: applied.ingested,
    queued: applied.tasksCreated,
    coverage,
    messages: facts.messageCount,
    taskIds: applied.taskIds,
    seedMessages: facts.intent.seedCount,
    skippedCatchup: facts.intent.seeded,
    crossIngested: applied.crossIngested,
  };
  if (facts.mediaType === 'movie') {
    return {
      ...base,
      tasksRetried: 0,
      retriedTaskIds: [],
      upcomingCount: 0,
      airedBoundary: 0,
      cancelledUpcoming: 0,
      mediaType: 'movie',
      initialCatchupRemaining: 0,
      initialCatchupFinished: false,
    };
  }
  return {
    ...base,
    tasksRetried: applied.tasksRetried,
    retriedTaskIds: applied.retriedTaskIds,
    upcomingCount: coverage.upcomingCount,
    airedBoundary: applied.airedBoundary,
    cancelledUpcoming: applied.cancelledUpcoming,
    mediaType: facts.mediaType,
    initialCatchupRemaining: facts.settlement.catchUpRemaining,
    initialCatchupFinished: facts.settlement.catchUpFinished,
  };
}

/* ---------------------------------------------------------- retry windows */

/**
 * 「等一下再来」的窗口（S5/E4）：适配器说 `retry.kind === 'after'` 时，这条订阅
 * 在该窗口内不再打适配器——`stale_history`（`retryAfterSeconds` 是契约的一部分）
 * 与 `flood_wait` 都属于这一类。
 *
 * 窗口内到期的**调度**扫描直接答 `skipped / retry_later`：下次扫描时间由适配器给
 * 的时长决定，而不是每一拍都去撞同一面墙（头部守卫在自己的冷却里本来就会立刻
 * 再失败一次）。手动扫描（用户刚点「立即扫描」）不看窗口——那是明确的「现在就
 * 要」，但失败时照样刷新窗口，成功时立刻让窗口失效。
 *
 * 进程内即可：窗口最长几分钟，重启丢掉只是多试一次；落库会动冻结的 schema。
 */
const retryWindows = new Map<number, number>();

/** 测试钩子：清空重试窗口（生产只在进程重启时清空）。 */
export function resetScanRetryWindowsForTests(): void {
  retryWindows.clear();
}

/** 这条订阅在这个时刻（epoch ms）之前不再打适配器（`null` = 没有窗口）。 */
export function scanRetryWindowUntil(subscriptionId: number): number | null {
  return retryWindows.get(subscriptionId) ?? null;
}

/**
 * Run one subscription scan and answer with a typed outcome. Never throws for
 * the three expected refusals (missing source/drama, adapter not ready) or for a
 * failing scan: the caller decides what a refusal means (manual scan → error
 * text, tick → 120s retry). An unexpected exception is reported as `failed` so
 * the reason is never swallowed by a plain `errors += 1`.
 */
export async function runScan(intent: ScanIntent): Promise<ScanOutcome> {
  const now = intent.now ?? new Date();
  const subscription = get<SubscriptionRow>(
    'SELECT * FROM subscriptions WHERE id = ?',
    intent.subscriptionId,
  );
  // A vanished subscription is a caller bug, not a scan result: the manual route
  // turns it into its historical 404-ish message.
  if (!subscription) {
    return { status: 'failed', reason: 'subscription_missing', error: '订阅规则不存在' };
  }
  // Manual scans never respect the schedule (the user asked now); a scheduled
  // caller may ask to be answered with `not_due` instead of scanning.
  if (intent.onlyIfDue === true && intent.manual !== true && notDue(subscription, now)) {
    return {
      status: 'skipped',
      reason: 'not_due',
      ...(subscription.next_run_at === null ? {} : { detail: subscription.next_run_at }),
    };
  }

  // 适配器上一拍说过「等一下」：窗口内的调度扫描不重复撞墙（E4）。窗口是
  // 进程内的，手动扫描不受限（但失败时同样会刷新窗口）。
  const retryUntil = retryWindows.get(subscription.id);
  if (intent.manual !== true && retryUntil !== undefined && now.getTime() < retryUntil) {
    return {
      status: 'skipped',
      reason: 'retry_later',
      detail: `适配器要求稍后再试（${new Date(retryUntil).toISOString()} 之后）`,
    };
  }

  const source = findSource(subscription.source_id);
  if (!source) {
    return { status: 'skipped', reason: 'no_source', detail: '订阅来源不存在' };
  }
  const drama = findDrama(subscription.drama_id);
  if (!drama) {
    return { status: 'skipped', reason: 'no_drama', detail: '订阅剧集不存在' };
  }

  try {
    const adapter = getAdapter();
    const status = await adapter.status();
    if (status.state !== 'ready') {
      return {
        status: 'skipped',
        reason: 'adapter_offline',
        detail: `Telegram 尚未授权（${status.state}），调度跳过`,
      };
    }
    // 方言不符时最多重扫一次：清游标（owner）→ 写事件 → 从头部重扫。
    let recoveryAttempts = 0;
    for (;;) {
      try {
        const outcome = await scanOnce(intent, subscription, source, drama, adapter, now);
        // 扫描成功说明「等一下」已经结束：窗口立刻失效，不让它多挡一拍调度扫描。
        if (outcome.status === 'scanned') retryWindows.delete(subscription.id);
        return outcome;
      } catch (error) {
        if (!(error instanceof CursorRecoverySignal) || recoveryAttempts >= 1) throw error;
        recoveryAttempts += 1;
        recoverCursorDialect(error.request);
      }
    }
  } catch (error) {
    // 可重试性是一等维度（S5/E1）：适配器给的窗口决定下次扫描时间，不是文案。
    const retryAfterMs = adapterRetryDelayMs(error);
    if (retryAfterMs !== null) retryWindows.set(subscription.id, now.getTime() + retryAfterMs);
    return {
      status: 'failed',
      reason: 'scan_error',
      error: (error as Error)?.message ?? String(error),
      ...(retryAfterMs === null ? {} : { retryAfterMs }),
    };
  }
}

/**
 * The scan itself, once the subscription/source/drama/adapter are known good:
 * read (facts) → decide (pure) → write (the one writer) → answer. The order
 * lives in `decideScan`, so this function is only the seam.
 */
async function scanOnce(
  intent: ScanIntent,
  subscription: SubscriptionRow,
  source: SourceRow,
  drama: DramaRow,
  adapter: ReturnType<typeof getAdapter>,
  now: Date,
): Promise<ScanOutcome> {
  const facts = await collectScanFacts({ intent, subscription, source, drama, adapter, now });
  const decisions = decideScan(facts);
  const applied = applyScanDecisions({
    subscription,
    source,
    drama,
    now,
    facts,
    decisions,
    effects: intent.hooks,
  });
  return scanOutcomeOf(facts, applied);
}
