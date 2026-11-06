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
 *  - active-message permission/quota errors (40034105 / 40034100) put that group
 *    into a 30-minute backoff: audited once, never retried in a loop, and the
 *    passive command flow keeps working normally;
 *  - duplicate milestone per task+state is sent at most once (memory + DB check);
 *  - sending failures are recorded in `qq_replies.error` and never break the
 *    download pipeline or the event bus.
 */

import { all, get, run } from '../../db/index.ts';
import { recordEvent, subscribeEvents, type AppEvent } from '../../events.ts';
import { formatEpisodeRanges } from '../../lib/episodes.ts';
import { nowIso } from '../../lib/util.ts';
import { ALERT_TARGET_GROUP_WINDOW_MS } from '../alerts.ts';
import { computeDramaCoverage } from '../catalog.ts';
import { queryArchivedEpisodeNumbers, type CoverageDTO } from '../coverage.ts';
import { getSettings } from '../settings.ts';
import { truncateReplyText, sanitizeReplyText } from './commands.ts';
import { isActiveBackoffResult, qqErrorCodeFromMessage } from './official.ts';
import { getQqTransport } from './transport.ts';

/** Default "no throttle": consecutive episodes each get their own message. */
const DEFAULT_THROTTLE_MS = 0;
/** 40034105 (no active-message permission) / 40034100 (active quota) cooldown. */
const DEFAULT_ACTIVE_BACKOFF_MS = 30 * 60 * 1000;
const DAILY_ACTIVE_LIMIT = 1000;
const LIVE_TASK_STATES = [
  'queued',
  'downloading',
  'verifying',
  'archiving',
  'waiting_network',
  'waiting_storage',
  'waiting_auth',
  'retry_scheduled',
];

type Milestone = 'completed' | 'failed' | 'needs_review';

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
let activeBackoffMs = DEFAULT_ACTIVE_BACKOFF_MS;
const lastActiveAt = new Map<string, number>();
const sentMilestones = new Set<string>();
/** group_openid → epoch ms until active pushes are suppressed. */
const activeBackoffUntil = new Map<string, number>();

export interface ProgressNotifierOptions {
  /**
   * Minimum gap between active messages for the same (group, drama).
   * Defaults to 0 (no throttle: every milestone is sent). A positive value is
   * kept for tests only and restores the old "drop the message" semantics.
   */
  throttleMs?: number;
  /** Cooldown after 40034105/40034100 (default 30 minutes, tests use small values). */
  permissionBackoffMs?: number;
}

/** Subscribe to the app event stream; returns a stop function (idempotent). */
export function startProgressNotifier(options: ProgressNotifierOptions = {}): () => void {
  // Options are applied even on a repeated call so a leaked/kept subscription
  // never keeps stale throttles (defensive; runtime stops this module on disable).
  activeWindowMs = Math.max(0, options.throttleMs ?? DEFAULT_THROTTLE_MS);
  activeBackoffMs = Math.max(
    0,
    options.permissionBackoffMs ?? DEFAULT_ACTIVE_BACKOFF_MS,
  );
  if (unsubscribe) return stopProgressNotifier;
  unsubscribe = subscribeEvents((event) => {
    void handleAppEvent(event).catch(() => undefined);
  });
  return stopProgressNotifier;
}

export function stopProgressNotifier(): void {
  if (unsubscribe) unsubscribe();
  unsubscribe = null;
  activeWindowMs = DEFAULT_THROTTLE_MS;
  activeBackoffMs = DEFAULT_ACTIVE_BACKOFF_MS;
  lastActiveAt.clear();
  sentMilestones.clear();
  activeBackoffUntil.clear();
}

export function resetProgressNotifierForTests(): void {
  stopProgressNotifier();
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
  const episode = get<{ season_number: number; episode_number: number }>(
    'SELECT season_number, episode_number FROM episodes WHERE id = ?',
    task.episode_id,
  );
  if (!episode) return '该集';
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
  // Primary season only (see buildCompletionCard's multi-season note).
  return queryArchivedEpisodeNumbers(dramaId, coverage.season).filter(
    (episode) => episode >= start && episode <= end,
  );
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
       WHERE drama_id = ? AND state IN (${LIVE_TASK_STATES.map(() => '?').join(',')})`,
      task.drama_id,
      ...LIVE_TASK_STATES,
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

  const since = new Date(Date.now() - ALERT_TARGET_GROUP_WINDOW_MS).toISOString();
  return latestCommandPerGroup(
    all<TrackedCommand>(
      `SELECT id, group_openid FROM qq_commands
       WHERE created_at >= ? AND group_openid <> ''
       ORDER BY id DESC`,
      since,
    ),
  );
}

function activeSentToday(groupOpenId: string): number {
  const dayStart = new Date();
  dayStart.setUTCHours(0, 0, 0, 0);
  const row = get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM qq_replies r
     JOIN qq_commands c ON c.id = r.command_id
     WHERE r.kind = 'active' AND c.group_openid = ? AND r.sent_at >= ?`,
    groupOpenId,
    dayStart.toISOString(),
  );
  return Number(row?.n ?? 0);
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
    const transport = getQqTransport();
    for (const target of targets) {
      const throttleKey = `${target.group_openid}:${task.drama_id}`;
      const now = Date.now();
      // 40034105/40034100 cooldown: do not hammer the platform or flood audit rows.
      if (now < (activeBackoffUntil.get(target.group_openid) ?? 0)) continue;
      const last = lastActiveAt.get(throttleKey) ?? 0;
      if (now - last < activeWindowMs) continue;
      if (activeSentToday(target.group_openid) >= DAILY_ACTIVE_LIMIT) continue;
      // Cross-process/restart dedupe: same audit row means it was already sent.
      const already = get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM qq_replies WHERE command_id = ? AND kind = 'active' AND text = ? AND ok = 1",
        target.id,
        clean,
      );
      if (Number(already?.n ?? 0) > 0) continue;
      const result = await transport
        .sendActive(target.group_openid, clean)
        .catch((error: unknown) => ({ ok: false, error: (error as Error)?.message ?? 'send failed' }));
      const error = result.ok ? null : sanitizeReplyText(result.error ?? '发送失败', 200);
      try {
        const seqRow = get<{ seq: number }>(
          'SELECT COALESCE(MAX(msg_seq), 0) + 1 AS seq FROM qq_replies WHERE command_id = ?',
          target.id,
        );
        run(
          `INSERT INTO qq_replies (command_id, msg_seq, kind, text, ok, error, sent_at)
           VALUES (?, ?, 'active', ?, ?, ?, ?)`,
          target.id,
          Number(seqRow?.seq ?? 1),
          clean,
          result.ok ? 1 : 0,
          error,
          nowIso(),
        );
      } catch {
        /* audit failures must not break the event bus */
      }
      if (result.ok) {
        lastActiveAt.set(throttleKey, now);
      } else if (isActiveBackoffResult(result)) {
        // Active-message permission/quota failure: back off this group and audit
        // the degradation exactly once instead of retrying at every milestone.
        const code =
          (result as { errorCode?: string }).errorCode !== undefined
            ? Number.parseInt((result as { errorCode?: string }).errorCode ?? '', 10)
            : qqErrorCodeFromMessage(result.error);
        const wasActive = (activeBackoffUntil.get(target.group_openid) ?? 0) > now;
        activeBackoffUntil.set(target.group_openid, now + activeBackoffMs);
        if (!wasActive) {
          try {
            recordEvent({
              severity: 'warning',
              category: 'qq',
              message: `QQ 主动消息受限${Number.isFinite(code) ? `（code ${code}）` : ''}，该群暂停主动推送 ${Math.max(
                1,
                Math.round(activeBackoffMs / 60_000),
              )} 分钟；被动回复不受影响`,
              data: {
                code: Number.isFinite(code) ? code : null,
                groupOpenId: target.group_openid,
                backoffMs: activeBackoffMs,
              },
            });
          } catch {
            /* audit failures must not break the event bus */
          }
        }
      }
    }
    sentMilestones.add(dedupeKey);
  } catch {
    /* progress reporting is best-effort */
  }
}
