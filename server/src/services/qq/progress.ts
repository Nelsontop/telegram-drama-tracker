/**
 * QQ progress notifier (QQ02, research §3.5): turns download/archive task events
 * into active group messages as soon as a task reaches its final state, so a
 * continuing series is never silent until the daily summary.
 *
 * Rules:
 *  - only `completed` / `failed` / `needs_review` task transitions are reported;
 *  - targets: any group that ever commanded this drama (no time/state window);
 *    when the drama was created on the web UI (no command references it) fall
 *    back to groups with any command in the last 7 days (same window as alerts);
 *  - no per-(group, drama) throttle by default: every episode milestone is sent
 *    (`throttleMs` is kept for tests only; > 0 restores the old drop semantics);
 *  - sending (quota, cooldown, dedupe, audit row, `msg_seq`) belongs to
 *    `active-message.ts`: this module only picks text and targets;
 *  - duplicate milestone per task+state is sent at most once (memory + DB check);
 *  - sending failures are recorded in `qq_replies.error` and never break the
 *    download pipeline or the event bus.
 */

import { TASK_MILESTONE_STATES } from '../../../../shared/taxonomy.ts';
import { all, get } from '../../db/index.ts';
import { subscribeEvents, type AppEvent } from '../../events.ts';
import { formatAirDateUnitLabel } from '../../lib/dates.ts';
import { formatEpisodeRanges } from '../../lib/episodes.ts';
import { computeDramaCoverage } from '../catalog.ts';
import { type CoverageDTO } from '../coverage.ts';
import { completeEpisodes } from '../units.ts';
import { getSettings } from '../settings.ts';
import { IN_FLIGHT_TASK_STATES } from '../task-queue.ts';
import { recentGroupCommands } from './audience.ts';
import { truncateReplyText, sanitizeReplyText } from './commands.ts';
import {
  resetActiveMessageStateForTests,
  sendActiveOnce,
} from './active-message.ts';

/** Default "no throttle": consecutive episodes each get their own message. */
const DEFAULT_THROTTLE_MS = 0;

/**
 * Milestone pushed to QQ = the three task states a user is told about, declared
 * once in `TASK_MILESTONE_STATES` (`shared/taxonomy.ts`).
 */
type Milestone = (typeof TASK_MILESTONE_STATES)[number];

interface TaskInfo {
  id: number;
  drama_id: number | null;
  episode_id: number | null;
  state: string;
  error_code: string | null;
}

interface TrackedCommand {
  id: number;
  group_openid: string;
}

let unsubscribe: (() => void) | null = null;
let activeWindowMs = DEFAULT_THROTTLE_MS;
/** Test-only override; `undefined` lets the platform per-code values win. */
let activeBackoffOverrideMs: number | undefined;
const sentMilestones = new Set<string>();

export interface ProgressNotifierOptions {
  /**
   * Minimum gap between active messages for the same group.
   * Defaults to 0 (no throttle: every milestone is sent). A positive value is
   * kept for tests only and restores the old "drop the message" semantics.
   */
  throttleMs?: number;
  /**
   * Test-only override for the 40034105/40034100 cooldown. Production leaves it
   * unset so `official.ts`'s per-code `retryActiveAfterMs` decides.
   */
  permissionBackoffMs?: number;
}

/** Subscribe to the app event stream; returns a stop function (idempotent). */
export function startProgressNotifier(options: ProgressNotifierOptions = {}): () => void {
  // Options are applied even on a repeated call so a leaked/kept subscription
  // never keeps stale throttles (defensive; runtime stops this module on disable).
  activeWindowMs = Math.max(0, options.throttleMs ?? DEFAULT_THROTTLE_MS);
  activeBackoffOverrideMs =
    options.permissionBackoffMs === undefined
      ? undefined
      : Math.max(0, options.permissionBackoffMs);
  if (unsubscribe) return stopProgressNotifier;
  unsubscribe = subscribeEvents((event) => {
    void handleAppEvent(event).catch(() => undefined);
  });
  return stopProgressNotifier;
}

/**
 * Production stop path (called by `runtime.ts` and by the function returned from
 * `startProgressNotifier`): clears only this notifier's own subscription and
 * in-memory milestone dedupe. The shared active-message policy state (cooldown,
 * throttle, daily counters) belongs to every sender and must survive a
 * notification toggle, so it is only cleared by the test reset below.
 */
export function stopProgressNotifier(): void {
  if (unsubscribe) unsubscribe();
  unsubscribe = null;
  activeWindowMs = DEFAULT_THROTTLE_MS;
  activeBackoffOverrideMs = undefined;
  sentMilestones.clear();
}

/** Test-only: stop the notifier *and* wipe the shared policy state. */
export function resetProgressNotifierForTests(): void {
  stopProgressNotifier();
  resetActiveMessageStateForTests();
}

function milestoneFromEvent(event: AppEvent): { taskId: number; milestone: Milestone } | null {
  if (event.category !== 'task' || event.refType !== 'task' || event.refId === null) return null;
  const taskId = Number(event.refId);
  if (!Number.isInteger(taskId) || taskId <= 0) return null;
  const data = event.data as { to?: unknown; from?: unknown } | null;
  const to = typeof data?.to === 'string' ? data.to : null;
  if (to !== 'completed' && to !== 'failed' && to !== 'needs_review') return null;
  if (data?.from === to) return null;
  return { taskId, milestone: to };
}

function episodeLabel(task: TaskInfo): string {
  if (task.episode_id === null) return '该集';
  const episode = get<{
    season_number: number;
    episode_number: number;
    air_date: string | null;
    part: number | null;
    media_type: string | null;
    variety_format: string | null;
  }>(
    `SELECT e.season_number, e.episode_number, e.air_date, e.part,
            d.media_type, d.variety_format
       FROM episodes e
       LEFT JOIN dramas d ON d.id = e.drama_id
      WHERE e.id = ?`,
    task.episode_id,
  );
  if (!episode) return '该集';
  // Date-named variety: `episode_number` is the synthetic key (`202612032`), an
  // internal id that QQ even linkifies — never user text. Name the 期 by date,
  // and keep a generic word rather than leak the key when the row has no date.
  //
  // The gate is the *value*, not `dramas.variety_format`: a web-confirmed date
  // candidate writes its key into `episodes` while `variety_format` can still be
  // NULL (`confirmCandidate` only checks `media_type`), and a real 集号 never
  // exceeds 9999 (`catalog.confirmCandidate` rejects `episode > 9999`).
  const syntheticDateKey = episode.episode_number > 9999; // date key min: 202601010
  const dateUnit =
    syntheticDateKey ||
    (episode.media_type === 'variety' &&
      (episode.variety_format === 'date' || episode.air_date !== null));
  if (dateUnit) return formatAirDateUnitLabel(episode.air_date, episode.part) ?? '该期';
  // task-26: user-facing label, no SxxEyy technical form.
  return `第 ${episode.episode_number} 集`;
}

export interface CompletionCardInput {
  dramaTitle: string;
  coverage: Pick<
    CoverageDTO,
    'have' | 'total' | 'totalKnown' | 'missingTotal' | 'knownAiredEpisode' | 'season'
  > & {
    /** Date-named variety counts 期 instead of 集 (additive; absent = episode mode). */
    mode?: CoverageDTO['mode'];
    /** Date-unit labels for the card body (`2026-11-05 上`). */
    archivedDates?: string[];
  };
  /** Season-scoped archived episode numbers already filtered to [start..aired]. */
  archivedEpisodes: number[];
  liveTasks: number;
}

/**
 * Pure completion-card decision. Returns `null` when this task did not finish a
 * coverage milestone (gaps remain, total unknown, or other tasks are still live),
 * so the caller falls back to the single-episode message.
 *
 * Distinguishes "caught up to the observed aired boundary" (`已追平更新`, e.g. a
 * 33-episode series still airing with 20-23 archived) from "whole series done"
 * (`已全部完成`, have >= total). The card names the actual archived episodes
 * instead of only counting them; when no episode number resolves it keeps the
 * old count fallback.
 *
 * Multi-season limitation: the caller only passes the primary season's episodes
 * (coverage is primary-season based), so numbers are never summed across seasons.
 */
export function buildCompletionCard(input: CompletionCardInput): string | null {
  const { coverage, liveTasks } = input;
  if (liveTasks > 0) return null;
  if (!coverage.totalKnown || coverage.missingTotal > 0) return null;

  const wholeSeries = coverage.have >= coverage.total;
  // task-26: plain-text card, no error codes / technical terms.
  const headline = wholeSeries
    ? `✅ 《${input.dramaTitle}》已全部完成`
    : `✅ 《${input.dramaTitle}》已追平更新`;

  // Date-named variety: list 期 labels, never 集 numbers or 8-digit synthetic keys.
  if (coverage.mode === 'date') {
    const dates = [...new Set(coverage.archivedDates ?? [])].sort();
    if (dates.length === 0) return `${headline}\n\n📺 共 ${coverage.have} 期已入库`;
    return `${headline}\n\n📺 已入库 ${dates.join('、')}（共 ${dates.length} 期）`;
  }

  const episodes = [
    ...new Set(
      input.archivedEpisodes.filter((episode) => Number.isFinite(episode) && episode > 0),
    ),
  ].sort((left, right) => left - right);
  if (episodes.length === 0) {
    return `${headline}\n\n📺 共 ${coverage.have} 集已入库`;
  }
  return `${headline}\n\n📺 第 ${formatEpisodeRanges(episodes)} 集已入库（共 ${episodes.length} 集）`;
}

/**
 * Archived episodes of the primary season limited to the tracked window
 * `[start_episode .. min(total, knownAiredEpisode)]`, so the card only names
 * episodes that count as "已入库" for this coverage.
 */
function completionCardEpisodes(dramaId: number, coverage: CoverageDTO): number[] {
  const subscription = get<{ start_episode: number | null }>(
    `SELECT start_episode FROM subscriptions
      WHERE drama_id = ? AND kind = 'primary' ORDER BY id ASC LIMIT 1`,
    dramaId,
  );
  const start = Math.max(1, Math.trunc(subscription?.start_episode ?? 1));
  const aired = Math.max(0, Math.trunc(coverage.knownAiredEpisode));
  const end = coverage.totalKnown && coverage.total > 0 ? Math.min(coverage.total, aired) : aired;
  // Primary season only (see buildCompletionCard's multi-season note); the
  // ordering the card needs (`formatEpisodeRanges`) is decided here, not in the
  // projection. `coverage.season` is always resolved by `coverageFor`, so no
  // fallback is needed at this call site.
  return [...completeEpisodes(dramaId, coverage.season)]
    .sort((left, right) => left - right)
    .filter((episode) => episode >= start && episode <= end);
}

function milestoneText(
  task: TaskInfo,
  milestone: Milestone,
  dramaTitle: string,
): string | null {
  const label = episodeLabel(task);
  if (milestone === 'completed') {
    const live = get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM download_tasks
       WHERE drama_id = ? AND state IN (${IN_FLIGHT_TASK_STATES.map(() => '?').join(',')})`,
      task.drama_id,
      ...IN_FLIGHT_TASK_STATES,
    );
    const remaining = Number(live?.n ?? 0);
    const coverage = task.drama_id === null ? null : computeDramaCoverage(task.drama_id);
    if (coverage) {
      const card = buildCompletionCard({
        dramaTitle,
        coverage,
        archivedEpisodes:
          task.drama_id === null ? [] : completionCardEpisodes(task.drama_id, coverage),
        liveTasks: remaining,
      });
      if (card) return card;
    }
    return `✅ 《${dramaTitle}》${label}已入库`;
  }
  if (milestone === 'failed') {
    return `❌ 《${dramaTitle}》${label}下载失败\n\n可在网页任务中心重试`;
  }
  return `⚠️ 《${dramaTitle}》${label}需要人工处理\n\n请在网页任务中心处理`;
}

/** Keep the newest command row per group (the audit row milestone replies attach to). */
function latestCommandPerGroup(rows: TrackedCommand[]): TrackedCommand[] {
  const byGroup = new Map<string, TrackedCommand>();
  for (const row of rows) {
    if (!row.group_openid) continue;
    if (!byGroup.has(row.group_openid)) byGroup.set(row.group_openid, row);
  }
  return [...byGroup.values()];
}

/**
 * Groups that should receive this drama's milestones.
 *
 * 1. Every group that ever commanded this drama (`drama_id` match, any state,
 *    no time window) — a continuing series keeps pushing after the command is
 *    days old instead of going silent until the daily summary.
 * 2. Fallback for dramas created on the web UI (no command references it):
 *    groups with any command in the last 7 days, mirroring alert delivery.
 *
 * Rows are ordered newest-first, so the returned command id is the newest one
 * per group and `qq_replies` audit rows stay attached to a real command.
 */
function resolveTargetGroups(dramaId: number): TrackedCommand[] {
  const tracked = latestCommandPerGroup(
    all<TrackedCommand>(
      `SELECT id, group_openid FROM qq_commands
       WHERE drama_id = ? AND group_openid <> ''
       ORDER BY id DESC`,
      dramaId,
    ),
  );
  if (tracked.length > 0) return tracked;

  // Same 7-day audience the alerts deliver to (`qq/audience.ts`): one query,
  // newest command per group, so audit rows still attach to a real command.
  return recentGroupCommands().map((row) => ({
    id: row.id,
    group_openid: row.groupOpenId,
  }));
}

export async function processProgressEventForTests(event: AppEvent): Promise<void> {
  await handleAppEvent(event);
}

async function handleAppEvent(event: AppEvent): Promise<void> {
  try {
    const settings = getSettings();
    if (!settings.qqNotifyEnabled) return;
    const milestoneInfo = milestoneFromEvent(event);
    if (!milestoneInfo) return;
    const dedupeKey = `${milestoneInfo.taskId}:${milestoneInfo.milestone}`;
    if (sentMilestones.has(dedupeKey)) return;

    const task = get<TaskInfo>(
      'SELECT id, drama_id, episode_id, state, error_code FROM download_tasks WHERE id = ?',
      milestoneInfo.taskId,
    );
    if (!task || task.drama_id === null) return;
    const drama = get<{ title: string }>('SELECT title FROM dramas WHERE id = ?', task.drama_id);
    if (!drama) return;
    const text = milestoneText(task, milestoneInfo.milestone, drama.title);
    if (!text) return;
    const clean = sanitizeReplyText(truncateReplyText(text), 900);
    if (clean === '') return;

    const targets = resolveTargetGroups(task.drama_id);
    if (targets.length === 0) {
      sentMilestones.add(dedupeKey);
      return;
    }
    for (const target of targets) {
      // Cooldown, throttle, daily cap, text dedupe, the audit row and `msg_seq`
      // all belong to the shared active-message policy layer.
      await sendActiveOnce({
        groupOpenId: target.group_openid,
        text: clean,
        commandId: target.id,
        policy: {
          throttleMs: activeWindowMs,
          dedupeText: true,
          quotaCooldownMs: activeBackoffOverrideMs,
        },
      });
    }
    sentMilestones.add(dedupeKey);
  } catch {
    /* progress reporting is best-effort */
  }
}
