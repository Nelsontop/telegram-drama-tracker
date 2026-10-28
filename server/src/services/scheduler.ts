import { all, get, run } from '../db/index.ts';
import { recordEvent } from '../events.ts';
import { nowIso, safeJsonParse } from '../lib/util.ts';
import { getAdapter } from '../runtime.ts';
import type { WebMessage } from '../adapters/types.ts';
import { createTask, isMaintenanceActive, transitionTask, type TaskDTO, type TaskRow } from './task-queue.ts';
import { computeCoverage, syncAiredCompletion } from './coverage.ts';
import {
  compareCandidatesByPreference,
  matchMessage,
  normalizeQuality,
  type MatchContext,
  type MatchRules,
  type Quality,
} from './matcher.ts';
import { minDownloadSizeBytes } from './settings.ts';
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
  include_json: string;
  exclude_json: string;
  quality_pref: string | null;
  start_episode: number | null;
  schedule_interval_seconds: number;
  timezone: string;
  enabled: number;
  rule_version: number;
  last_scan_at: string | null;
  next_run_at: string | null;
  missing_json: string;
  created_at: string;
  updated_at: string;
}

export interface MissingEpisode {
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
 * Read the per-subscription cursor row, creating it on first use. A brand new
 * subscription (created after migration 010) starts its backfill at the legacy
 * `sources.cursor_json` position when present: that keeps continuity with the
 * old scheduler without ever writing the shared column again.
 */
function ensureSubscriptionCursor(
  subscription: SubscriptionRow,
  source: SourceRow,
  now: Date,
): SubscriptionCursorRow {
  const existing = getSubscriptionCursor(subscription.id);
  if (existing) return existing;
  const legacy = readSourceCursor(source.cursor_json);
  const stamp = now.toISOString();
  run(
    `INSERT INTO subscription_cursors
       (subscription_id, latest_cursor, latest_scanned_at, backfill_cursor,
        backfill_scanned_at, backfill_done, backfill_pages, created_at, updated_at)
     VALUES (?, NULL, NULL, ?, NULL, 0, 0, ?, ?)
     ON CONFLICT(subscription_id) DO NOTHING`,
    subscription.id,
    legacy,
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

/**
 * Persist per-source scan bookkeeping. `sources.cursor_json` is deliberately
 * NOT written any more (migration 010): the shared column only remains readable
 * for backward compatibility with `services/sources.ts` and old rows.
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
 * `sources.cursor_json` is owned together with the VS02 sources service, whose
 * canonical format is a JSON scalar string (`"12"` / `"null"`). Older rows and
 * this scheduler used to store `{"cursor": ...}` objects, so reads accept both
 * shapes while writes always use the canonical scalar string.
 */
function readSourceCursor(rawJson: string | null): string | null {
  if (rawJson === null) return null;
  const raw = safeJsonParse<unknown>(rawJson, null);
  if (typeof raw === 'string') return raw;
  if (raw !== null && typeof raw === 'object') {
    const value = (raw as { cursor?: unknown }).cursor;
    if (typeof value === 'string') return value;
  }
  return null;
}

/**
 * Build the VS03 matcher context for one subscription. Candidate parsing is
 * reused from `services/matcher.ts` (owner: catalog) instead of duplicating
 * rule semantics here — the scheduler is only responsible for *when* to scan.
 */
export function buildMatchContext(subscription: SubscriptionRow, drama: DramaRow): MatchContext {
  const include = safeJsonParse<string[]>(subscription.include_json, []);
  const exclude = safeJsonParse<string[]>(subscription.exclude_json, []);
  const aliases = safeJsonParse<string[]>(drama.aliases_json, []);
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
    mediaType: drama.media_type === 'movie' ? 'movie' : 'tv',
    // Global size floor: tiny attachments are skipped for tv and movie alike.
    minFileSizeBytes: minDownloadSizeBytes(),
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
  let ingested = 0;
  for (const message of messages) {
    for (const attachment of message.attachments) {
      const decision = matchMessage(matchContext, message, {
        attachmentKey: attachment.attachmentKey,
        fileName: attachment.fileName,
        sizeBytes: attachment.sizeBytes ?? null,
      });
      const reviewState = decision.verdict === 'needs_review' ? 'needs_review' : 'auto';
      const inserted = run(
        `INSERT INTO candidates
           (subscription_id, source_id, drama_id, message_key, message_link, raw_text, parsed_json,
            quality, size_bytes, attachment_key, attachment_name, verdict, reason, review_state,
            season_number, episode_number, first_seen_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(subscription_id, message_key, attachment_key) DO UPDATE SET
           verdict = excluded.verdict,
           reason = excluded.reason,
           quality = excluded.quality,
           parsed_json = excluded.parsed_json,
           season_number = excluded.season_number,
           episode_number = excluded.episode_number,
           updated_at = excluded.updated_at
         WHERE candidates.review_state = 'auto'
           AND (candidates.verdict <> excluded.verdict
                OR candidates.quality IS NOT excluded.quality
                OR candidates.season_number IS NOT excluded.season_number
                OR candidates.episode_number IS NOT excluded.episode_number)`,
        subscription.id,
        source.id,
        drama.id,
        message.messageKey,
        message.link ?? null,
        message.text,
        JSON.stringify(decision.parsed),
        decision.quality,
        attachment.sizeBytes ?? null,
        attachment.attachmentKey,
        attachment.fileName,
        decision.verdict,
        decision.reason,
        reviewState,
        decision.seasonNumber,
        decision.episodeNumber,
        now.toISOString(),
        now.toISOString(),
      );
      if (inserted.changes > 0) ingested += 1;
    }
  }
  return ingested;
}

/** Scan one subscription, persist candidates, create idempotent auto tasks. */
async function runSubscription(
  subscription: SubscriptionRow,
  now: Date,
  options: { queueMissing?: boolean; manual?: boolean; fromLatest?: boolean } = {},
): Promise<{
  scanned: number;
  ingested: number;
  tasksCreated: number;
  taskIds: number[];
  upcomingCount: number;
  airedBoundary: number;
  cancelledUpcoming: number;
  mediaType: 'tv' | 'movie';
}> {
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
  //  2. then advance the subscription's *backfill* position by exactly one page
  //     towards older history (unless this is a `fromLatest` scan).
  // The two positions are per subscription, so several subscriptions on the
  // same source can no longer swallow each other's episodes.
  const fromLatest = options.fromLatest === true;
  const cursorRow = ensureSubscriptionCursor(subscription, source, now);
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

  if (!fromLatest && cursorRow.backfill_done !== 1) {
    let backfillCursor = cursorRow.backfill_cursor;
    const backfillPages = cursorRow.backfill_pages ?? 0;
    // First-ever sweep on a source without a legacy cursor starts right after
    // the newest page instead of re-reading it as the first backfill page.
    if (backfillPages === 0 && backfillCursor === null) {
      backfillCursor = latestPage.nextCursor;
    }
    if (backfillCursor === null) {
      persistBackfillCursor(subscription.id, now, cursorRow.backfill_cursor, true, backfillPages);
    } else {
      const backfillPage = await adapter.scan({
        channelKey: source.channel_key,
        cursor: backfillCursor,
        limit: DEFAULT_SCAN_LIMIT,
      });
      pages += 1;
      messages.push(...backfillPage.messages);
      const done = backfillPage.end || backfillPage.nextCursor === null;
      persistBackfillCursor(
        subscription.id,
        now,
        done ? backfillCursor : backfillPage.nextCursor,
        done,
        backfillPages + 1,
      );
    }
  }

  const ingested = ingestCandidateMessages(subscription, source, drama, messages, now);

  // task-21 v2: persist the automatic completion decision first (watching →
  // completed / auto revert), then only the aired range is eligible for missing
  // episodes and automatic tasks.
  const mediaType: 'tv' | 'movie' = drama.media_type === 'movie' ? 'movie' : 'tv';
  const nextRunAt = options.manual
    ? (subscription.next_run_at ??
      new Date(now.getTime() + Math.max(60, subscription.schedule_interval_seconds) * 1000).toISOString())
    : new Date(now.getTime() + Math.max(60, subscription.schedule_interval_seconds) * 1000).toISOString();

  // task-36 movie mode: a movie is a single resource — no aired boundary, no
  // missing/upcoming episodes, exactly one idempotent auto task.
  if (mediaType === 'movie') {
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
          SET last_scan_at = ?, next_run_at = ?, missing_json = '[]', updated_at = ?
        WHERE id = ?`,
      now.toISOString(),
      nextRunAt,
      nowIso(),
      subscription.id,
    );
    persistSourceScanState(source.id, now);
    const matchedCandidates = countMatchedCandidates(subscription.id);
    recordEvent({
      category: 'scheduler',
      refType: 'subscription',
      refId: subscription.id,
      message: `${options.manual ? '手动' : '订阅'} #${subscription.id} 电影扫描完成：${pages} 页 / ${messages.length} 条消息，电影候选 ${matchedCandidates} 个，${options.manual ? '手动' : '自动'}任务 ${queued.created} 个${fromLatest ? '（fromLatest：最新页扫描，未推进回补位）' : ''}`,
      data: {
        ingested,
        mediaType: 'movie',
        pages,
        manual: options.manual === true,
        taskIds: queued.taskIds,
        coverage,
        matchedCandidates,
        fromLatest,
      },
    });
    return {
      scanned: messages.length,
      ingested,
      tasksCreated: queued.created,
      taskIds: queued.taskIds,
      upcomingCount: 0,
      airedBoundary: 0,
      cancelledUpcoming: 0,
      mediaType: 'movie',
    };
  }

  const sync = syncAiredCompletion(drama.id);
  const airedBoundary = sync.boundary.boundary;
  const cancelledUpcoming = cancelUpcomingAutomatedTasks(drama.id, airedBoundary);

  // `subscriptions.missing_json` is the *coverage* view, not the task queue:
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
  const missing = computeMissingEpisodes(subscription, drama, airedBoundary, now);
  const queued =
    options.queueMissing === false
      ? { created: 0, taskIds: [] }
      : enqueueMissingTasks(subscription, drama, missing, options.manual !== true);
  const tasksCreated = queued.created;

  run(
    `UPDATE subscriptions
        SET last_scan_at = ?, next_run_at = ?, missing_json = ?, updated_at = ?
      WHERE id = ?`,
    now.toISOString(),
    nextRunAt,
    JSON.stringify(coverage.missing),
    nowIso(),
    subscription.id,
  );
  persistSourceScanState(source.id, now);

  const matchedCandidates = countMatchedCandidates(subscription.id);
  recordEvent({
    category: 'scheduler',
    refType: 'subscription',
    refId: subscription.id,
    message: `${options.manual ? '手动' : '订阅'} #${subscription.id} 扫描完成：${pages} 页 / ${messages.length} 条消息，匹配候选 ${matchedCandidates} 个，已播边界 ${airedBoundary}，覆盖率缺集 ${coverage.missingTotal} 个，未播出 ${coverage.upcomingCount} 个，${options.manual ? `手动任务 ${tasksCreated} 个` : `可自动下载 ${tasksCreated} 个`}${cancelledUpcoming > 0 ? `，取消越界自动任务 ${cancelledUpcoming} 个` : ''}${fromLatest ? '（fromLatest：最新页扫描，未推进回补位）' : ''}`,
    data: {
      ingested,
      missing: coverage.missing,
      downloadable: missing,
      pages,
      manual: options.manual === true,
      airedBoundary,
      airedBoundarySource: sync.boundary.source,
      upcoming: coverage.upcoming,
      cancelledUpcoming,
      matchedCandidates,
      fromLatest,
    },
  });

  return {
    scanned: messages.length,
    ingested,
    tasksCreated,
    taskIds: queued.taskIds,
    upcomingCount: coverage.upcomingCount,
    airedBoundary,
    cancelledUpcoming,
    mediaType: 'tv',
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

/**
 * Re-queue one `failed` task with backoff, or escalate it to `awaiting_manual`
 * once the rebuild budget is exhausted. Awaiting-manual tasks are intentionally
 * left alone afterwards (they are not "live" for the download worker, but they
 * are also not rebuilt automatically).
 */
function rebuildFailedTaskOrEscalate(task: TaskRow, now: Date): void {
  if (task.state !== 'failed') return;
  const rebuilds = task.scheduler_rebuilds ?? 0;
  if (rebuilds >= SCHEDULER_REBUILD_HARD_CAP) {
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
    // the outer hard cap.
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
 * This is deliberately different from `subscriptions.missing_json` (coverage
 * view, written by `computeCoverage()`): a coverage gap that never appeared in
 * the channel cannot be downloaded, so it must not become a task.
 *
 * A `failed` task no longer suppresses the episode: it is re-queued with
 * backoff (or escalated to `awaiting_manual`) instead of being skipped forever.
 */
export function computeMissingEpisodes(
  subscription: SubscriptionRow,
  drama: DramaRow,
  airedBoundary: number,
  now: Date = new Date(),
): MissingEpisode[] {
  const rows = all<CandidateRow>(
    `SELECT * FROM candidates
     WHERE subscription_id = ?
       AND episode_number IS NOT NULL
       AND (verdict = 'matched' OR review_state = 'confirmed')
     ORDER BY season_number ASC, episode_number ASC`,
    subscription.id,
  );
  const seen = new Set<string>();
  const missing: MissingEpisode[] = [];
  for (const candidate of rows) {
    const season = candidate.season_number ?? 1;
    const episode = candidate.episode_number as number;
    const key = `${season}x${episode}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (subscription.start_episode !== null && episode < subscription.start_episode) continue;
    // Unaired episodes must never be queued (task-21 v2).
    if (episode > airedBoundary) continue;
    if (drama.total_episodes !== null && episode > drama.total_episodes) continue;
    if (hasMedia(drama.id, season, episode)) continue;
    if (hasLiveTask(drama.id, season, episode)) continue;
    const idempotencyKey = `subscription:${subscription.id}:episode:${season}x${episode}`;
    const existingTask = get<TaskRow>(
      'SELECT * FROM download_tasks WHERE idempotency_key = ?',
      idempotencyKey,
    );
    if (existingTask) {
      // `failed` is retryable now; every other state (queued/downloading/.../
      // awaiting_manual) already represents a tracked episode.
      rebuildFailedTaskOrEscalate(existingTask, now);
      continue;
    }
    missing.push({ season, episode });
  }
  return missing;
}

function hasMedia(dramaId: number, season: number, episode: number): boolean {
  const row = get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM media_files m
     JOIN episodes e ON e.id = m.episode_id
     WHERE m.drama_id = ? AND e.season_number = ? AND e.episode_number = ?`,
    dramaId,
    season,
    episode,
  );
  return Number(row?.n ?? 0) > 0;
}

function hasLiveTask(dramaId: number, season: number, episode: number): boolean {
  const row = get<{ id: number }>(
    `SELECT t.id FROM download_tasks t
     JOIN episodes e ON e.id = t.episode_id
     WHERE t.drama_id = ? AND e.season_number = ? AND e.episode_number = ?
       AND t.state NOT IN ('failed', 'cancelled')
     LIMIT 1`,
    dramaId,
    season,
    episode,
  );
  return row !== undefined;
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
    const episode = ensureEpisode(drama.id, item.season, item.episode);
    const targetPath = candidateRelativeTargetPath(candidate, drama, item.season, item.episode);
    const result = createTask({
      idempotencyKey: `subscription:${subscription.id}:episode:${item.season}x${item.episode}`,
      candidateId: candidate.id,
      episodeId: episode.id,
      dramaId: drama.id,
      targetPath,
      targetQuality: candidate.quality,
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
  const rows = all<CandidateRow>(
    `SELECT * FROM candidates
     WHERE subscription_id = ? AND season_number = ? AND episode_number = ?
       AND (verdict = 'matched' OR review_state = 'confirmed')
     ORDER BY updated_at DESC
     LIMIT 100`,
    subscriptionId,
    item.season,
    item.episode,
  );
  if (rows.length === 0) return null;
  const pref = subscriptionQualityPref(subscriptionId);
  const minBytes = minDownloadSizeBytes();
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
  const minBytes = minDownloadSizeBytes();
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
  const row = get<{ id: number }>(
    `SELECT id FROM download_tasks
     WHERE drama_id = ? AND state NOT IN ('failed', 'cancelled')
     LIMIT 1`,
    dramaId,
  );
  return row !== undefined;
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
      message: '未找到可下载的电影资源：请先在详情页「扫描电影资源」或确认候选',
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
  return result;
}

/* ------------------------------------------------------------------ manual */

export interface ManualScanResult {
  scanned: number;
  ingested: number;
  tasksCreated: number;
  taskIds: number[];
  /** Episodes beyond the aired boundary (unaired); never queued as tasks. */
  upcomingCount: number;
  /** Aired boundary used by this scan (`0` = nothing aired yet). */
  airedBoundary: number;
  /** Automated tasks auto-cancelled because they were beyond the boundary. */
  cancelledUpcoming: number;
  /** task-36: tv vs movie mode of this scan. */
  mediaType: 'tv' | 'movie';
}

export function findSubscriptionByDrama(dramaId: number): SubscriptionRow | undefined {
  return get<SubscriptionRow>(
    'SELECT * FROM subscriptions WHERE drama_id = ? ORDER BY id ASC LIMIT 1',
    dramaId,
  );
}

export function hasArchivedEpisode(dramaId: number, season: number, episode: number): boolean {
  return hasMedia(dramaId, season, episode);
}

/** Best matched/confirmed candidate for one episode (manual download support). */
export function pickCandidateForEpisode(
  subscriptionId: number,
  season: number,
  episode: number,
): CandidateRow | null {
  return pickBestCandidate(subscriptionId, { season, episode });
}

/**
 * Manual scan: same pipeline as a scheduled tick (cursor, candidates, coverage),
 * but triggered by the user and able to skip task creation. Used by the
 * "立即扫描" and per-episode manual download actions, so tracking never has to
 * wait for the next timer tick.
 */
export async function scanSubscriptionNow(
  subscriptionId: number,
  options: { queueMissing?: boolean; fromLatest?: boolean } = {},
): Promise<ManualScanResult> {
  if (isMaintenanceActive()) {
    throw new Error('备份维护中，暂不能手动扫描');
  }
  const subscription = get<SubscriptionRow>(
    'SELECT * FROM subscriptions WHERE id = ?',
    subscriptionId,
  );
  if (!subscription) throw new Error('订阅规则不存在');
  const outcome = await runSubscription(subscription, new Date(), {
    queueMissing: options.queueMissing ?? true,
    manual: true,
    fromLatest: options.fromLatest === true,
  });
  return {
    scanned: outcome.scanned,
    ingested: outcome.ingested,
    tasksCreated: outcome.tasksCreated,
    taskIds: outcome.taskIds,
    upcomingCount: outcome.upcomingCount,
    airedBoundary: outcome.airedBoundary,
    cancelledUpcoming: outcome.cancelledUpcoming,
    mediaType: outcome.mediaType,
  };
}
