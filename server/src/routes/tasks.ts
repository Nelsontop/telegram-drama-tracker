import type { FastifyInstance } from 'fastify';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { get, run, transaction } from '../db/index.ts';
import { recordEvent } from '../events.ts';
import { errors } from '../lib/errors.ts';
import { bodyObject, idParam, optionalInt, optionalString } from '../lib/validate.ts';
import {
  candidateEpisodeNumbers,
  candidateRelativeTargetPath,
  ensureEpisode,
  findCandidate,
  findDrama,
  findEpisode,
} from '../services/download.ts';
import * as queue from '../services/task-queue.ts';
import type { TaskRow } from '../services/task-queue.ts';
import { getSettings, minDownloadSizeBytes } from '../services/settings.ts';
import { formatBytes } from '../services/matcher.ts';
import { mediaFileDto, type MediaFileRow } from './library.ts';

/**
 * VS04–VS07 task routes (contract §5 "路由").
 * Mutation and state semantics live in services/task-queue.ts; the routes only
 * validate input and translate queue results into HTTP status codes.
 */

/**
 * States from which a task row may be deleted. Anything else is still owned by a
 * worker (or waiting for one), so deleting it would orphan the download run and
 * its staging files — callers must cancel first.
 */
const DELETABLE_TASK_STATES: readonly queue.TaskState[] = [
  'completed',
  'failed',
  'cancelled',
  'needs_review',
  'awaiting_manual',
];

function candidateDto(candidate: {
  id: number;
  subscription_id: number;
  source_id: number;
  drama_id: number;
  message_key: string;
  message_link: string | null;
  raw_text: string;
  parsed_json: string;
  quality: string | null;
  size_bytes: number | null;
  attachment_key: string;
  attachment_name: string | null;
  verdict: string;
  reason: string;
  review_state: string;
  season_number: number | null;
  episode_number: number | null;
  first_seen_at: string;
  updated_at: string;
}): Record<string, unknown> {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(candidate.parsed_json);
  } catch {
    parsed = null;
  }
  return {
    id: candidate.id,
    subscriptionId: candidate.subscription_id,
    sourceId: candidate.source_id,
    dramaId: candidate.drama_id,
    messageKey: candidate.message_key,
    messageLink: candidate.message_link,
    rawText: candidate.raw_text,
    parsed,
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

/** Task DTOs are enriched with the drama title for the task list UI. */
function taskWithDramaTitle(row: TaskRow): Record<string, unknown> {
  const dto = queue.taskToDto(row);
  const drama =
    row.drama_id === null
      ? null
      : get<{ title: string }>('SELECT title FROM dramas WHERE id = ?', row.drama_id);
  return { ...dto, dramaTitle: drama?.title ?? null };
}

function taskDetail(task: TaskRow): Record<string, unknown> {
  const episode = task.episode_id ? findEpisode(task.episode_id) : null;
  const candidate = task.candidate_id ? findCandidate(task.candidate_id) : null;
  const mediaFile = get<MediaFileRow>('SELECT * FROM media_files WHERE task_id = ?', task.id);
  return {
    task: taskWithDramaTitle(task),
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
  /** Manual download of one confirmed/matched candidate (idempotent). */
  app.post('/api/candidates/:id/download', async (request, reply) => {
    const candidateId = idParam((request.params as { id?: string }).id);
    const body = bodyObject(request.body ?? {});
    const candidate = findCandidate(candidateId);
    if (!candidate) throw errors.notFound('候选资源不存在');
    if (candidate.verdict === 'excluded') {
      throw errors.conflict('候选资源已被排除，不能下载', { verdict: candidate.verdict });
    }
    if (candidate.verdict === 'needs_review' && candidate.review_state !== 'confirmed') {
      throw errors.conflict('候选资源需要人工确认季集映射后才能下载', {
        verdict: candidate.verdict,
        reviewState: candidate.review_state,
      });
    }
    // Same floor the matcher/auto path uses (settings: minDownloadSizeMb).
    const minBytes = minDownloadSizeBytes();
    if (
      minBytes > 0 &&
      typeof candidate.size_bytes === 'number' &&
      candidate.size_bytes > 0 &&
      candidate.size_bytes < minBytes
    ) {
      throw errors.conflict(
        `文件仅 ${formatBytes(candidate.size_bytes)}，小于最小下载限制 ${formatBytes(minBytes)}，已跳过`,
        { sizeBytes: candidate.size_bytes, minSizeBytes: minBytes },
      );
    }
    const numbers = candidateEpisodeNumbers(candidate, {
      season: optionalInt(body, 'season', { min: 1, max: 99 }),
      episode: optionalInt(body, 'episode', { min: 1, max: 9999 }),
    });
    if (!numbers) {
      throw errors.conflict('候选资源缺少可用的季集号，请先确认候选', {
        seasonNumber: candidate.season_number,
        episodeNumber: candidate.episode_number,
      });
    }
    const drama = findDrama(candidate.drama_id);
    if (!drama) throw errors.notFound('候选资源关联的剧集不存在');
    const episode = ensureEpisode(drama.id, numbers.season, numbers.episode);
    const quality = optionalString(body, 'quality', { max: 32 });
    const targetPath = candidateRelativeTargetPath(candidate, drama, numbers.season, numbers.episode);
    const idempotencyKey = `candidate:${candidate.id}:${targetPath}`;
    const result = queue.createTask({
      idempotencyKey,
      candidateId: candidate.id,
      episodeId: episode.id,
      dramaId: drama.id,
      targetPath,
      targetQuality: quality ?? candidate.quality,
      automated: false,
    });
    void reply.code(result.duplicate ? 200 : 201);
    return result.duplicate ? { task: result.task, duplicate: true } : { task: result.task };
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
    return {
      tasks: rows.map(taskWithDramaTitle),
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
      if (!DELETABLE_TASK_STATES.includes(current.state)) {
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
