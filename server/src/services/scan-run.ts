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
 */
import { all, get, run } from '../db/index.ts';
import { recordEvent } from '../events.ts';
import { nowIso } from '../lib/util.ts';
import { getAdapter } from '../runtime.ts';
import type { WebMessage } from '../adapters/types.ts';
import { UNSTARTED_TASK_STATES, type RetirementInfo } from './task-queue.ts';
import {
  coverageFor,
  formatAirDateLabel,
  resolveDramaVarietyFormat,
  syncAiredCompletion,
  type CoverageDTO,
} from './coverage.ts';
import { dramaAliases, replaceSubscriptionMissing } from './catalog.ts';
import { isUsable } from './candidates.ts';
import { findDrama, findSource, type DramaRow, type SourceRow } from './download.ts';
import {
  matchMessage,
  parseSegment,
  segmentGroupKey,
  type MatchDecision,
  type Quality,
} from './matcher.ts';
import { matchContextFor } from './match-context.ts';
import { missingUnits, requestMovie, requestUnits } from './queueing.ts';
import { planScan, recordScan, settleScan, type ScanMode } from './scan-plan.ts';
import { mediaMetaOf, type MediaMeta } from './resolution.ts';
import { identify } from './units.ts';
import type { SubscriptionRow } from './scheduler.ts';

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
      reason: 'no_source' | 'no_drama' | 'adapter_offline' | 'not_due';
      /** Human-readable reason (the pre-seam exception message). */
      detail?: string;
    }
  | { status: 'failed'; reason: string; error: string };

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

/**
 * Matched candidate rows for one subscription (event wording, task-12).
 *
 * Counts the matcher's own `matched` verdict only — a human-confirmed
 * `needs_review` row is usable for downloading but was not "matched" by the
 * scan, so it must not change the scan's event wording. The download gate lives
 * in `candidates.isUsable`.
 */
function countMatchedCandidates(subscriptionId: number): number {
  const row = get<{ n: number }>(
    'SELECT COUNT(*) AS n FROM candidates WHERE subscription_id = ? AND verdict = ?',
    subscriptionId,
    'matched',
  );
  return Number(row?.n ?? 0);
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
    if (row.verdict !== 'excluded' || row.review_state !== 'auto') continue;
    const bucket = anchors.get(entry.group);
    if (bucket === undefined || bucket.size !== 1) continue;
    const anchor = bucket.values().next().value as SegmentIdentity;
    const updated = run(
      `UPDATE candidates
          SET verdict = ?, season_number = ?, episode_number = ?, air_date = ?,
              part = ?, segment_index = ?, segment_base = ?, reason = ?, updated_at = ?
        WHERE id = ? AND verdict = 'excluded' AND review_state = 'auto'`,
      'matched',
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
  let ingested = 0;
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
    const inserted = run(
      `INSERT INTO candidates
         (subscription_id, source_id, drama_id, message_key, message_link, raw_text,
          parsed_season, parsed_episode, parsed_range_from, parsed_range_to,
          parsed_quality, parsed_collection,
          quality, size_bytes, width, height, duration_seconds, video_codec,
          attachment_key, attachment_name, verdict, reason, review_state,
          season_number, episode_number, air_date, part, segment_index, segment_base,
          first_seen_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
         -- 实测元数据只在**新值非空**时刷新：重扫一条老消息（这次没读到
         -- document 属性）不该把已有的分辨率擦成 NULL。size_bytes 的刷新语义
         -- 保持不变（历史上它本来就不在这个 DO UPDATE 里）。
         width = COALESCE(excluded.width, candidates.width),
         height = COALESCE(excluded.height, candidates.height),
         duration_seconds = COALESCE(excluded.duration_seconds, candidates.duration_seconds),
         video_codec = COALESCE(excluded.video_codec, candidates.video_codec),
         updated_at = excluded.updated_at
       WHERE candidates.review_state = 'auto'
         AND (candidates.verdict <> excluded.verdict
              OR candidates.quality IS NOT excluded.quality
              OR candidates.season_number IS NOT excluded.season_number
              OR candidates.episode_number IS NOT excluded.episode_number
              OR candidates.air_date IS NOT excluded.air_date
              OR candidates.part IS NOT excluded.part
              OR candidates.segment_index IS NOT excluded.segment_index
              OR candidates.segment_base IS NOT excluded.segment_base
              -- 纯元数据补写也要落库：老行没有分辨率、这次读到了，就该补上
              -- （否则 COALESCE 只对"恰好还改了什么"的行生效）。
              -- 前置 excluded IS NOT NULL 是必须的：只有新值非空才算变化，否则
              -- 「库里有值 + 这次读不到」会变成一次空转 UPDATE（COALESCE 保住旧值，
              -- 但 updated_at 被顶新、ingested 多算一条，而 updated_at 是候选排序的
              -- 最后一级 tie-break）。
              OR (excluded.width IS NOT NULL AND candidates.width IS NOT excluded.width)
              OR (excluded.height IS NOT NULL AND candidates.height IS NOT excluded.height)
              OR (excluded.duration_seconds IS NOT NULL
                  AND candidates.duration_seconds IS NOT excluded.duration_seconds)
              OR (excluded.video_codec IS NOT NULL AND candidates.video_codec IS NOT excluded.video_codec))`,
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
      media.width,
      media.height,
      media.durationSeconds,
      media.videoCodec,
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
          quality, size_bytes, width, height, duration_seconds, video_codec,
          attachment_key, attachment_name, verdict, reason, review_state,
          season_number, episode_number, first_seen_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'matched', ?, 'auto', ?, ?, ?, ?)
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
      // 复用的行带着原扫描时落库的实测元数据：新行没有重读消息，不 copy 就丢了。
      row.width,
      row.height,
      row.duration_seconds,
      row.video_codec,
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

/** `true` when the subscription's schedule has not reached this scan clock. */
function notDue(subscription: SubscriptionRow, now: Date): boolean {
  const stamp = subscription.next_run_at;
  if (stamp === null || stamp.trim() === '') return false;
  const at = Date.parse(stamp);
  return Number.isFinite(at) && at > now.getTime();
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
    return await scanOnce(intent, subscription, source, drama, adapter, now);
  } catch (error) {
    return {
      status: 'failed',
      reason: 'scan_error',
      error: (error as Error)?.message ?? String(error),
    };
  }
}

/** The scan itself, once the subscription/source/drama/adapter are known good. */
async function scanOnce(
  intent: ScanIntent,
  subscription: SubscriptionRow,
  source: SourceRow,
  drama: DramaRow,
  adapter: ReturnType<typeof getAdapter>,
  now: Date,
): Promise<ScanOutcome> {
  // Package 1 scan model:
  //  1. always read the newest page first, so a newly posted episode is never
  //     missed (this was the `fromLatest` behaviour, now the default);
  //  2. then advance the subscription's *backfill* position towards older
  //     history: one page for a scheduled/manual scan, up to `backfillPages`
  //     for an explicit caller (QQ first catch-up), none for a plain
  //     `fromLatest` scan.
  // The two positions are per subscription, so several subscriptions on the
  // same source can no longer swallow each other's episodes.
  const fromLatest = intent.fromLatest === true;
  const mode: ScanMode = fromLatest ? 'fromLatest' : intent.manual === true ? 'manual' : 'scheduled';
  // Slice 4 (search-first): the keyword search already located the older
  // episodes, so they seed this scan and the 100-page catch-up is skipped.
  const seedMessages = intent.seedMessages ?? [];
  const seedProvided = seedMessages.length > 0;
  const plan = planScan(subscription, {
    mode,
    manual: intent.manual === true,
    mediaType: drama.media_type,
    seeded: seedProvided,
    ...(intent.backfillPages === undefined ? {} : { backfillPages: intent.backfillPages }),
  });
  // Materialise the cursor row: a first scan is seeded with the configured
  // catch-up budget (an existing row is left untouched).
  recordScan(subscription.id, { createCatchUp: plan.seedCatchUpPages, at: now });
  const messages: WebMessage[] = [];
  let pages = 0;

  const latestPage = await adapter.scan({
    channelKey: source.channel_key,
    cursor: null,
    limit: DEFAULT_SCAN_LIMIT,
  });
  pages += 1;
  messages.push(...latestPage.messages);
  recordScan(subscription.id, { latestCursor: latestPage.nextCursor, at: now });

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
  if (plan.backfillDue) {
    // A never-backfilled subscription starts right after the newest page,
    // ignoring any stored seed (see `plan.backfillRestartsAtHead`).
    let backfillCursor = plan.backfillRestartsAtHead
      ? latestPage.nextCursor
      : plan.backfillCursor;
    while (backfillCursor !== null && backfillPagesScanned < plan.backfillPages) {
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
      recordScan(subscription.id, {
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
      recordScan(subscription.id, {
        backfill: null,
        backfillDone: true,
        backfillPages: plan.backfillPagesBefore,
        at: now,
      });
    }
  }

  const settlement = settleScan(plan, { channelEnd, backfillDone, backfillPagesScanned });
  const catchUpActive = plan.catchUpActive;
  const catchUpFinished = settlement.catchUpFinished;
  const catchUpRemainingAfter = settlement.catchUpRemaining;
  const catchUpPagesTotal = settlement.catchUpPagesTotal;
  const catchUpCapReached = settlement.catchUpCapReached;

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
        ...(intent.seedSearchPages === undefined
          ? {}
          : { seedSearchPages: intent.seedSearchPages }),
      }
    : {};

  // task-21 v2: persist the automatic completion decision first (watching →
  // completed / auto revert), then only the aired range is eligible for missing
  // episodes and automatic tasks.
  // variety is episodic (same path as tv); only movie takes the single-resource.
  const mediaType: 'tv' | 'variety' | 'movie' = plan.isMovie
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
  const nextRunAt =
    settlement.nextRunHint === 'manual'
      ? (subscription.next_run_at ?? normalNextRunAt)
      : settlement.nextRunHint === 'catchUpContinue'
        ? new Date(now.getTime() + initialCatchupContinueMs()).toISOString()
        : normalNextRunAt;

  // task-36 movie mode: a movie is a single resource — no aired boundary, no
  // missing/upcoming episodes, exactly one idempotent auto task.
  if (mediaType === 'movie') {
    // The initial catch-up is a TV-history sweep; a movie never needs it.
    if (settlement.catchUpToPersist !== null) {
      recordScan(subscription.id, { catchUp: settlement.catchUpToPersist, at: now });
    }
    const coverage = coverageFor(drama.id);
    // A movie is one unit, so the same seam decides it: `create:false` is the
    // read half ("scan without queueing"), which the movie decision honours like
    // the episode path does. No hand-written short-circuit here.
    const queued = requestMovie(subscription, drama, {
      // A scan (manual or scheduled) owns the historical
      // `subscription:{id}:movie` key; only the explicit click keys on
      // the candidate.
      mode: 'scheduled',
      automated: intent.manual !== true,
      create: intent.queueMissing !== false,
      now,
    });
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
      message: `${seedPrefix}${intent.manual ? '手动' : '订阅'} #${subscription.id} 电影扫描完成：${pages} 页 / ${scanMessages.length} 条消息，电影候选 ${matchedCandidates} 个，${intent.manual ? '手动' : '自动'}任务 ${queued.created} 个${fromLatestNote}`,
      data: {
        ...seedEventData,
        ingested,
        crossIngested: cross.ingested,
        mediaType: 'movie',
        pages,
        backfillPagesScanned,
        manual: intent.manual === true,
        taskIds: queued.taskIds,
        coverage,
        matchedCandidates,
        fromLatest,
      },
    });
    return {
      status: 'scanned',
      matched: matchedCandidates,
      ingested,
      queued: queued.created,
      coverage,
      messages: scanMessages.length,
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
  // The `syncAiredCompletion` above already persisted the decision, so
  // `coverageFor` derives the same boundary from the stored row.
  const coverage = coverageFor(drama.id);
  // Retryable terminal tasks re-queued in place by this scan (manual only).
  const retriedTaskIds: number[] = [];
  const units = missingUnits(subscription, drama, airedBoundary, now);
  // While the catch-up is still running nothing may be queued (plan §3); the
  // finishing tick queues every discovered gap in one batch. An explicit
  // `queueMissing:false` keeps suppressing tasks even on that finishing tick —
  // the retry/retirement policy still runs (it is not a queue write).
  const queued = requestUnits(subscription, drama, units, {
    mode: 'scheduled',
    now,
    automated: intent.manual !== true,
    airedBoundary,
    retry: intent.manual === true ? 'immediate' : 'backoff',
    create: !settlement.catchUpContinues && intent.queueMissing !== false,
    onRetried: (taskId) => retriedTaskIds.push(taskId),
    ...(intent.hooks.onRetiredTask === undefined
      ? {}
      : { onRetired: intent.hooks.onRetiredTask }),
  });
  const tasksRetried = retriedTaskIds.length;
  const tasksCreated = queued.created;
  if (settlement.catchUpToPersist !== null) {
    recordScan(subscription.id, { catchUp: settlement.catchUpToPersist, at: now });
  }
  // Size-floor acceptance is temporary: once the initial catch-up has queued its
  // batch (finished / channel end / 100-page cap, or no sweep pending at all),
  // restore the global floor. Tasks and media created by this scan are unaffected.
  if (subscription.allow_small_files === 1 && !settlement.catchUpContinues) {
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
  intent.hooks.onQueueSettled?.({ subscription, drama, now });

  const matchedCandidates = countMatchedCandidates(subscription.id);
  const scanPrefix = intent.manual ? '手动' : '订阅';
  const retriedNote =
    tasksRetried > 0 ? `，重新排队 ${tasksRetried} 个失败任务` : '';
  const catchUpMessage = catchUpActive
    ? catchUpFinished
      ? `${scanPrefix} #${subscription.id} 初始回补完成：累计 ${catchUpPagesTotal} 页，匹配候选 ${matchedCandidates} 个，一次性创建 ${tasksCreated} 个任务${catchUpCapReached ? '（更早历史按小时继续回补）' : ''}${retriedNote}`
      : `${scanPrefix} #${subscription.id} 初始回补中：本轮 ${pages} 页，累计 ${catchUpPagesTotal} 页，剩余 ${catchUpRemainingAfter} 页，暂不建任务${retriedNote}`
    : null;
  const scanMessage = dateMode
    ? `${seedPrefix}${scanPrefix} #${subscription.id} 扫描完成：${pages} 页 / ${scanMessages.length} 条消息，匹配候选 ${matchedCandidates} 个，已知 ${coverage.total} 期，缺 ${coverage.missingTotal} 期，${intent.manual ? `手动任务 ${tasksCreated} 个` : `可自动下载 ${tasksCreated} 期`}${retriedNote}${fromLatestNote}`
    : `${seedPrefix}${scanPrefix} #${subscription.id} 扫描完成：${pages} 页 / ${scanMessages.length} 条消息，匹配候选 ${matchedCandidates} 个，已播边界 ${airedBoundary}，覆盖率缺集 ${coverage.missingTotal} 个，未播出 ${coverage.upcomingCount} 个，${intent.manual ? `手动任务 ${tasksCreated} 个` : `可自动下载 ${tasksCreated} 个`}${cancelledUpcoming > 0 ? `，取消越界自动任务 ${cancelledUpcoming} 个` : ''}${retriedNote}${fromLatestNote}`;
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
      // Units that were gap candidates for this scan (queued or skipped): the
      // retry/retire/duplicate/live rows are excluded, mirroring the historical
      // "downloadable gaps" list the event used to report.
      downloadable: units.filter((_unit, index) => {
        const entry = queued.units[index];
        if (entry === undefined) return true;
        if (entry.status === 'retried' || entry.status === 'retired' || entry.status === 'duplicate') {
          return false;
        }
        return (
          entry.reason !== 'live_task' &&
          entry.reason !== 'already_archived' &&
          entry.reason !== 'rejected_candidate'
        );
      }),
      ...(dateMode
        ? { dateMode: true, observedDates: coverage.observedDates, missingDates: coverage.missingDates }
        : {}),
      pages,
      backfillPagesScanned,
      manual: intent.manual === true,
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
    status: 'scanned',
    matched: matchedCandidates,
    ingested,
    queued: tasksCreated,
    coverage,
    messages: scanMessages.length,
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
