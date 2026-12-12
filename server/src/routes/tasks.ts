import type { FastifyInstance } from 'fastify';
import { all, get } from '../db/index.ts';
import { errors } from '../lib/errors.ts';
import { bodyObject, idParam, optionalInt } from '../lib/validate.ts';
import { findCandidate, findEpisode } from '../services/download.ts';
import { requestDownload, refusalError } from '../services/download-intent.ts';
import * as queue from '../services/task-queue.ts';
import type { TaskRow } from '../services/task-queue.ts';
import { candidateDto } from '../services/catalog.ts';
import { mediaFileDto, type MediaFileDtoRow } from './library.ts';
import type {
  WireTaskDetail,
  WireTaskListItem,
  WireTaskPage,
} from '../../../shared/wire.ts';

/**
 * VS04–VS07 task routes (contract §5 "路由").
 * Mutation and state semantics live in services/task-queue.ts; the routes only
 * validate input and translate queue results into HTTP status codes.
 */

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

function taskWithMetadata(
  row: TaskRow,
  metadata: TaskMetadataRow | undefined,
): WireTaskListItem {
  const source = metadata?.sourceKind
    ? { kind: metadata.sourceKind, title: metadata.sourceTitle, username: metadata.sourceUsername }
    : null;
  return { ...queue.taskToDto(row), dramaTitle: metadata?.dramaTitle ?? null, source };
}

function taskDetail(task: TaskRow): WireTaskDetail {
  const episode = task.episode_id ? findEpisode(task.episode_id) : null;
  const candidate = task.candidate_id ? findCandidate(task.candidate_id) : null;
  // `mediaFileDto` serialises twelve columns; `media_files.segment_index`,
  // `duration_seconds` and `created_at` never reach the wire (EXPLAIN audit: this
  // lookup is a full table scan, so it is also the narrowest projection here).
  const mediaFile = get<MediaFileDtoRow>(
    `SELECT id, drama_id, episode_id, task_id, quality, path, size_bytes, sha256,
            verify_state, merged_at, merged_segment_count, archived_at
       FROM media_files WHERE task_id = ?`,
    task.id,
  );
  return {
    task: taskWithMetadata(task, taskMetadataById([task.id]).get(task.id)),
    attempts: queue.listAttempts(task.id).map(queue.attemptToDto),
    candidate: candidate ? candidateDto(candidate) : null,
    // S6.5: the episode identity is `season`/`episode` everywhere on the wire
    // (`GET /api/dramas/:id/episodes`, the download bodies). The task detail was
    // the last place spelling it `seasonNumber`/`episodeNumber`.
    episode: episode
      ? {
          id: episode.id,
          dramaId: episode.drama_id,
          season: episode.season_number,
          episode: episode.episode_number,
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
    // `bodyObject` (not `optionalBody`) keeps the historical 400 for a non-object
    // body. The three fields stay raw on purpose: their parse point is
    // `services/download-intent.ts`, because "which refusal wins" is this
    // endpoint's contract (missing candidate 404 and unparseable 季集号 409 both
    // outrank an invalid `season`/`episode`/`quality`).
    const body = bodyObject(request.body ?? {});
    const outcome = await requestDownload({
      surface: 'candidate',
      candidateId,
      season: body.season,
      episode: body.episode,
      quality: body.quality,
    });
    if (!outcome.ok) throw refusalError(outcome);
    void reply.code(outcome.created ? 201 : 200);
    return outcome.duplicate
      ? { task: outcome.task, duplicate: true }
      : { task: outcome.task };
  });

  app.get('/api/tasks', async (request): Promise<WireTaskPage> => {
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

  app.get('/api/tasks/:id', async (request): Promise<WireTaskDetail> => {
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
   * PATCH /api/tasks/:id — set the queue priority (`-10..10`, higher = claimed
   * first). This is the write point the `ORDER BY priority DESC` in
   * `claimNextTask` / `listTaskRows` has been missing since migration 001, so the
   * whole ordering mechanism used to be dead weight (gap-review G2).
   *
   * Only live rows: a terminal task will never be claimed again, so a new
   * priority would be decoration — `queue.setTaskPriority` refuses it and this
   * route answers 409, same shape as cancel/retry. The range check runs here so
   * an out-of-bounds int is a field-level 400 before any row is read.
   */
  app.patch('/api/tasks/:id', async (request) => {
    const taskId = idParam((request.params as { id?: string }).id);
    const body = bodyObject(request.body ?? {});
    const priority = optionalInt(body, 'priority', {
      min: queue.TASK_PRIORITY_MIN,
      max: queue.TASK_PRIORITY_MAX,
      label: '优先级',
    });
    if (priority === undefined || priority === null) {
      throw errors.badRequest(
        `priority 必须是 ${queue.TASK_PRIORITY_MIN}..${queue.TASK_PRIORITY_MAX} 的整数`,
      );
    }
    const result = queue.setTaskPriority(taskId, priority);
    if (result.ok && result.task) return { task: queue.taskToDto(result.task) };
    if (result.reason === 'not_found') throw errors.notFound('任务不存在');
    // The range check above already ran; keep the refusal explicit instead of
    // letting a future caller of the service (no route) turn it into a 404.
    if (result.reason === 'invalid') {
      throw errors.badRequest(
        `priority 必须是 ${queue.TASK_PRIORITY_MIN}..${queue.TASK_PRIORITY_MAX} 的整数`,
      );
    }
    throw errors.conflict(`任务处于 ${result.task?.state ?? '未知'} 状态，不能调整优先级`, {
      state: result.task?.state ?? null,
    });
  });

  /**
   * DELETE /api/tasks/:id — remove one finished task record.
   *
   * Only terminal states are deletable: a queued/running/waiting task may still
   * be written by a worker, and deleting its row would orphan that run. The gate,
   * the row deletion (with its FK cascades and the `media_files.task_id` detach),
   * the staging cleanup and the `已删除` event all live in
   * `task-queue.discardTask`; the media directory is never touched.
   */
  app.delete('/api/tasks/:id', async (request) => {
    const taskId = idParam((request.params as { id?: string }).id);
    // The row, its cascades, the staging directory and the delete event are the
    // queue's own verb (`task-queue.discardTask`); the route only maps the
    // refusal to HTTP. A lost race with a worker counts as "not deletable".
    const result = queue.discardTask({ taskId, reason: 'user_delete' });
    if (!result.ok) {
      if (result.refusal === 'not_found') throw errors.notFound('任务不存在');
      throw errors.conflict('任务正在执行或等待中，请先取消后再删除', {
        state: result.state ?? null,
      });
    }
    return { ok: true, id: taskId };
  });
}
