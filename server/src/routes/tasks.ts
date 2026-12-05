import type { FastifyInstance } from 'fastify';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { all, get, run, transaction } from '../db/index.ts';
import { recordEvent } from '../events.ts';
import { errors } from '../lib/errors.ts';
import { bodyObject, idParam, optionalInt, optionalString } from '../lib/validate.ts';
import {
  candidateEpisodeNumbers,
  findCandidate,
  findDrama,
  findEpisode,
  type CandidateRow,
} from '../services/download.ts';
import { queueUnit } from '../services/queueing.ts';
import * as queue from '../services/task-queue.ts';
import type { TaskRow } from '../services/task-queue.ts';
import { getSettings } from '../services/settings.ts';
import { formatBytes } from '../services/matcher.ts';
import { sizeFloorBytesForSubscription } from '../services/size-blocked.ts';
import { candidateParsed, type CandidateParsedColumns } from '../services/catalog.ts';
import { subscriptionForQueue } from '../services/subscriptions.ts';
import { mediaFileDto, type MediaFileRow } from './library.ts';

/**
 * VS04–VS07 task routes (contract §5 "路由").
 * Mutation and state semantics live in services/task-queue.ts; the routes only
 * validate input and translate queue results into HTTP status codes.
 */

/** `SELECT *` row: the download row plus the typed parser columns (migration 018). */
function candidateDto(candidate: CandidateRow & CandidateParsedColumns): Record<string, unknown> {
  return {
    id: candidate.id,
    subscriptionId: candidate.subscription_id,
    sourceId: candidate.source_id,
    dramaId: candidate.drama_id,
    messageKey: candidate.message_key,
    messageLink: candidate.message_link,
    rawText: candidate.raw_text,
    parsed: candidateParsed(candidate),
    quality: candidate.quality,
    sizeBytes: candidate.size_bytes,
    attachmentKey: candidate.attachment_key,
    attachmentName: candidate.attachment_name,
    verdict: candidate.verdict,
    reason: candidate.reason,
    reviewState: candidate.review_state,
    seasonNumber: candidate.season_number,
    episodeNumber: candidate.episode_number,
    firstSeenAt: candidate.first_seen_at,
    updatedAt: candidate.updated_at,
  };
}

interface TaskMetadataRow {
  taskId: number;
  dramaTitle: string | null;
  sourceKind: string | null;
  sourceTitle: string | null;
  sourceUsername: string | null;
}

/** Enrich only the selected page without changing queue ordering or counts. */
function taskMetadataById(taskIds: readonly number[]): Map<number, TaskMetadataRow> {
  if (taskIds.length === 0) return new Map();
  const ids = taskIds.map(() => '?').join(', ');
  const metadata = all<TaskMetadataRow>(
    `SELECT task.id AS taskId, drama.title AS dramaTitle,
            source.kind AS sourceKind, source.title AS sourceTitle, source.username AS sourceUsername
       FROM download_tasks AS task
       LEFT JOIN dramas AS drama ON drama.id = task.drama_id
       LEFT JOIN candidates AS candidate ON candidate.id = task.candidate_id
       LEFT JOIN sources AS source ON source.id = candidate.source_id
      WHERE task.id IN (${ids})`,
    ...taskIds,
  );
  return new Map(metadata.map((entry) => [entry.taskId, entry]));
}

function taskWithMetadata(row: TaskRow, metadata: TaskMetadataRow | undefined): Record<string, unknown> {
  const source = metadata?.sourceKind
    ? { kind: metadata.sourceKind, title: metadata.sourceTitle, username: metadata.sourceUsername }
    : null;
  return { ...queue.taskToDto(row), dramaTitle: metadata?.dramaTitle ?? null, source };
}

function taskDetail(task: TaskRow): Record<string, unknown> {
  const episode = task.episode_id ? findEpisode(task.episode_id) : null;
  const candidate = task.candidate_id ? findCandidate(task.candidate_id) : null;
  const mediaFile = get<MediaFileRow>('SELECT * FROM media_files WHERE task_id = ?', task.id);
  return {
    task: taskWithMetadata(task, taskMetadataById([task.id]).get(task.id)),
    attempts: queue.listAttempts(task.id).map(queue.attemptToDto),
    candidate: candidate ? candidateDto(candidate) : null,
    episode: episode
      ? {
          id: episode.id,
          dramaId: episode.drama_id,
          seasonNumber: episode.season_number,
          episodeNumber: episode.episode_number,
          title: episode.title,
        }
      : null,
    mediaFile: mediaFile ? mediaFileDto(mediaFile) : null,
  };
}

function parseTaskStateQuery(raw: unknown): queue.TaskState | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const value = String(raw);
  if (!queue.isTaskState(value)) {
    throw errors.badRequest(`state 必须是合法任务状态（${queue.TASK_STATES.join(' / ')}）`);
  }
  return value;
}

export function register(app: FastifyInstance): void {
  /**
   * Manual download of one confirmed/matched candidate (idempotent).
   *
   * The route only validates its arguments and renders the answer; every gate
   * (availability, verdict, subscription size floor, liveness, idempotency key)
   * is `queueUnit(mode:'manual')`.
   */
  app.post('/api/candidates/:id/download', async (request, reply) => {
    const candidateId = idParam((request.params as { id?: string }).id);
    const body = bodyObject(request.body ?? {});
    const candidate = findCandidate(candidateId);
    if (!candidate) throw errors.notFound('候选资源不存在');
    // Body `season`/`episode` are an explicit identity override for this click:
    // the planned episode wins over the candidate's parsed number (historic
    // behaviour of this endpoint — validated by `candidateEpisodeNumbers`).
    const seasonParam = optionalInt(body, 'season', { min: 1, max: 99 });
    const episodeParam = optionalInt(body, 'episode', { min: 1, max: 9999 });
    const numbers = candidateEpisodeNumbers(candidate, {
      season: seasonParam,
      episode: episodeParam,
    });
    if (!numbers) {
      throw errors.conflict('候选资源缺少可用的季集号，请先确认候选', {
        seasonNumber: candidate.season_number,
        episodeNumber: candidate.episode_number,
      });
    }
    const drama = findDrama(candidate.drama_id);
    if (!drama) throw errors.notFound('候选资源关联的剧集不存在');
    // A candidate always belongs to its own subscription (FK); the floor and the
    // idempotency key are that subscription's, never the global default. The row
    // comes from its owner (`services/subscriptions.ts`) as a projection, so the
    // route never sees the column list.
    const subscription = subscriptionForQueue(candidate.subscription_id);
    if (!subscription) throw errors.notFound('候选资源关联的订阅不存在');

    const entry = queueUnit(
      subscription,
      drama,
      {
        season: numbers.season,
        episode: numbers.episode,
        segment: candidate.segment_index ?? 1,
        candidateId: candidate.id,
      },
      {
        mode: 'manual',
        candidateId: candidate.id,
        quality: optionalString(body, 'quality', { max: 32 }),
        // Only an explicit body field is an override; otherwise the candidate
        // must match the unit it is requested for.
        ...(seasonParam === undefined && episodeParam === undefined
          ? {}
          : { episodeOverride: { season: numbers.season, episode: numbers.episode } }),
      },
    );

    if (entry.task !== null && (entry.status === 'created' || entry.status === 'duplicate')) {
      void reply.code(entry.status === 'duplicate' ? 200 : 201);
      return entry.status === 'duplicate'
        ? { task: entry.task, duplicate: true }
        : { task: entry.task };
    }

    // Blocked: each reason keeps the message/details this endpoint always sent.
    if (entry.reason === 'candidate_excluded') {
      throw errors.conflict('候选资源已被排除，不能下载', { verdict: candidate.verdict });
    }
    if (entry.reason === 'candidate_needs_confirmation') {
      throw errors.conflict('候选资源需要人工确认季集映射后才能下载', {
        verdict: candidate.verdict,
        reviewState: candidate.review_state,
      });
    }
    if (entry.reason === 'size_floor') {
      const minSizeBytes = sizeFloorBytesForSubscription(subscription.id);
      const sizeBytes = Number(candidate.size_bytes ?? 0);
      throw errors.conflict(
        `文件仅 ${formatBytes(sizeBytes)}，小于最小下载限制 ${formatBytes(minSizeBytes)}，已跳过`,
        { sizeBytes: candidate.size_bytes, minSizeBytes },
      );
    }
    if (entry.reason === 'already_archived') {
      throw errors.conflict('该集已入库，无需重复下载');
    }
    throw errors.conflict('候选资源暂时无法下载');
  });

  app.get('/api/tasks', async (request) => {
    const query = request.query as {
      state?: unknown;
      kind?: unknown;
      limit?: unknown;
      offset?: unknown;
    };
    const state = parseTaskStateQuery(query.state);
    const kind = typeof query.kind === 'string' && query.kind.trim() !== '' ? query.kind.trim() : null;
    const limitRaw = Number(query.limit ?? 50);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), 1000) : 50;
    const offsetRaw = Number(query.offset ?? 0);
    const offset = Number.isFinite(offsetRaw)
      ? Math.min(Math.max(Math.trunc(offsetRaw), 0), 100000)
      : 0;
    const rows = queue.listTaskRows({ state, kind, limit, offset });
    const metadata = taskMetadataById(rows.map((row) => row.id));
    return {
      tasks: rows.map((row) => taskWithMetadata(row, metadata.get(row.id))),
      total: queue.countTaskRows({ state, kind }),
      counts: queue.taskStateCounts(kind),
    };
  });

  app.get('/api/tasks/:id', async (request) => {
    const taskId = idParam((request.params as { id?: string }).id);
    const row = queue.getTaskRow(taskId);
    if (!row) throw errors.notFound('任务不存在');
    return taskDetail(row);
  });

  app.post('/api/tasks/:id/cancel', async (request, reply) => {
    const taskId = idParam((request.params as { id?: string }).id);
    const result = queue.cancelTask(taskId);
    if (result.reason === 'not_found' || !result.task) throw errors.notFound('任务不存在');
    if (!result.ok) {
      throw errors.conflict(`任务处于 ${result.task.state} 状态，不能取消`, {
        state: result.task.state,
      });
    }
    void reply.code(202);
    return { task: queue.taskToDto(result.task) };
  });

  app.post('/api/tasks/:id/retry', async (request) => {
    const taskId = idParam((request.params as { id?: string }).id);
    const result = queue.retryTask(taskId);
    if (result.reason === 'not_found' || !result.task) throw errors.notFound('任务不存在');
    if (!result.ok) {
      throw errors.conflict(`任务处于 ${result.task.state} 状态，不能重试`, {
        state: result.task.state,
      });
    }
    return { task: queue.taskToDto(result.task) };
  });

  /**
   * DELETE /api/tasks/:id — remove one finished task record.
   *
   * Only terminal states are deletable: a queued/running/waiting task may still
   * be written by a worker, and deleting its row would orphan that run. The
   * transaction deletes the `download_tasks` row only; `task_attempts` and
   * `archive_operations` cascade via FK, `media_files.task_id` becomes NULL
   * (ON DELETE SET NULL) so the published file/library entry is kept. The
   * task's staging directory `<downloadsDir>/task-<id>` is cleaned best-effort
   * after the commit; the media directory is never touched.
   */
  app.delete('/api/tasks/:id', async (request) => {
    const taskId = idParam((request.params as { id?: string }).id);
    const task = transaction(() => {
      const current = queue.getTaskRow(taskId);
      if (!current) throw errors.notFound('任务不存在');
      if (!queue.isTaskDeletable(current.state)) {
        throw errors.conflict('任务正在执行或等待中，请先取消后再删除', {
          state: current.state,
        });
      }
      const deleted = run(
        'DELETE FROM download_tasks WHERE id = ? AND state = ?',
        taskId,
        current.state,
      );
      if (deleted.changes !== 1) {
        // Lost a race with a worker/state transition: treat as not deletable.
        throw errors.conflict('任务正在执行或等待中，请先取消后再删除', {
          state: current.state,
        });
      }
      return current;
    });

    const stagingDir = path.join(getSettings().downloadsDir, `task-${taskId}`);
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);

    recordEvent({
      severity: 'info',
      category: 'task',
      refType: 'task',
      refId: taskId,
      message: `任务 #${taskId} 已删除（原状态 ${task.state}）`,
      data: { state: task.state, kind: task.kind, targetPath: task.target_path },
    });
    return { ok: true, id: taskId };
  });
}
