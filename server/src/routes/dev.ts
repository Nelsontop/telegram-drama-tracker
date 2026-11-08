/**
 * Dev-agent API: read-only history plus the admin web controls added for the
 * dedicated 开发任务 page (create/edit/delete/pause/retry/status/logs).
 *
 * Admin session and the `x-dsh-client` mutation header are enforced globally by
 * app.ts; this module deliberately adds no public route and no execution hook.
 *
 * Contract: docs/implementation/api-contract.md §10.6.
 */

import type { FastifyInstance } from 'fastify';
import { errors } from '../lib/errors.ts';
import {
  bodyObject,
  idParam,
  optionalString,
  requiredString,
} from '../lib/validate.ts';
import {
  cancelJob,
  createWebJob,
  deleteJob,
  getJob,
  listEvents,
  listJobs,
  listQuestions,
  pauseJob,
  retryJob,
  updateJobContent,
  type UpdateDevJobContentInput,
} from '../services/dev/jobs.ts';
import { readJobLogs } from '../services/dev/logs.ts';
import {
  DEV_JOB_STATUSES,
  isDevJobStatus,
  type DevBrief,
  type DevJobStatus,
} from '../services/dev/types.ts';

function queryRecord(query: unknown): Record<string, unknown> {
  return query && typeof query === 'object' ? (query as Record<string, unknown>) : {};
}

function intQuery(raw: unknown, fallback: number, max: number): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw errors.badRequest('分页参数必须是正整数');
  }
  return Math.min(max, Math.max(0, value));
}

/** Accept either a full six-field brief object or a partial edit. */
function parseBriefInput(raw: unknown): DevBrief | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw errors.badRequest('brief 必须是对象');
  }
  const record = raw as Record<string, unknown>;
  const pick = (key: keyof DevBrief, label: string): string => {
    const value = record[key];
    if (value === undefined || value === null) return '';
    if (typeof value !== 'string') throw errors.badRequest(`${label} 必须是字符串`);
    if (value.length > 8000) throw errors.badRequest(`${label} 长度不能超过 8000`);
    return value.trim();
  };
  const brief: DevBrief = {
    goal: pick('goal', '目标'),
    current: pick('current', '现状'),
    expected: pick('expected', '期望行为'),
    acceptance: pick('acceptance', '验收标准'),
    outOfScope: pick('outOfScope', '范围外'),
    risk: pick('risk', '风险'),
  };
  return brief.goal === '' && brief.expected === '' ? null : brief;
}

export function register(app: FastifyInstance): void {
  app.get('/api/dev/jobs', async (request) => {
    const query = queryRecord(request.query);
    const status = optionalString(query, 'status', { max: 32, label: 'status' });
    let filter: DevJobStatus | undefined;
    if (status !== undefined && status !== null) {
      if (!isDevJobStatus(status)) {
        throw errors.badRequest(`status 必须是 ${DEV_JOB_STATUSES.join(' / ')} 之一`);
      }
      filter = status;
    }
    const q = optionalString(query, 'q', { max: 120, label: 'q' });
    const limit = intQuery(query.limit, 50, 200);
    const offset = intQuery(query.offset, 0, 1_000_000);
    return listJobs({
      ...(filter ? { status: filter } : {}),
      ...(q ? { q } : {}),
      limit,
      offset,
    });
  });

  app.post('/api/dev/jobs', async (request, reply) => {
    const body = bodyObject(request.body ?? {});
    const title = requiredString(body, 'title', { max: 160, label: '标题' });
    const requestText = requiredString(body, 'requestText', { max: 8000, label: '需求描述' });
    const brief = parseBriefInput(body.brief);
    const risk = optionalString(body, 'risk', { max: 32, allowEmpty: true, label: '风险' });
    const job = createWebJob({
      title,
      requestText,
      brief: brief ?? null,
      risk: risk ?? null,
      createdBy: request.admin?.username ?? null,
    });
    void reply.code(201);
    return { job };
  });

  app.get('/api/dev/jobs/:id', async (request) => {
    const params = request.params as { id?: string };
    const id = idParam(params.id);
    const job = getJob(id);
    if (!job) throw errors.notFound('开发任务不存在');
    return { job, questions: listQuestions(id), events: listEvents(id) };
  });

  app.get('/api/dev/jobs/:id/status', async (request) => {
    const id = idParam((request.params as { id?: string }).id);
    const job = getJob(id);
    if (!job) throw errors.notFound('开发任务不存在');
    return { job };
  });

  app.get('/api/dev/jobs/:id/logs', async (request) => {
    const id = idParam((request.params as { id?: string }).id);
    const job = getJob(id);
    if (!job) throw errors.notFound('开发任务不存在');
    return readJobLogs(job);
  });

  app.patch('/api/dev/jobs/:id', async (request) => {
    const id = idParam((request.params as { id?: string }).id);
    const body = bodyObject(request.body ?? {});
    const patch: UpdateDevJobContentInput = {};
    if ('title' in body) patch.title = requiredString(body, 'title', { max: 160, label: '标题' });
    if ('requestText' in body) {
      patch.requestText = requiredString(body, 'requestText', { max: 8000, label: '需求描述' });
    }
    if ('brief' in body) patch.brief = parseBriefInput(body.brief) ?? null;
    if ('risk' in body) {
      patch.risk = optionalString(body, 'risk', { max: 32, allowEmpty: true, label: '风险' }) ?? null;
    }
    if (Object.keys(patch).length === 0) {
      throw errors.badRequest('没有可更新的字段');
    }
    return { job: updateJobContent(id, patch) };
  });

  app.delete('/api/dev/jobs/:id', async (request, reply) => {
    const id = idParam((request.params as { id?: string }).id);
    deleteJob(id);
    void reply.code(204);
    return null;
  });

  app.post('/api/dev/jobs/:id/pause', async (request, reply) => {
    const id = idParam((request.params as { id?: string }).id);
    const job = pauseJob(id);
    void reply.code(202);
    return { job };
  });

  app.post('/api/dev/jobs/:id/retry', async (request, reply) => {
    const id = idParam((request.params as { id?: string }).id);
    const job = retryJob(id);
    void reply.code(202);
    return { job };
  });

  app.post('/api/dev/jobs/:id/cancel', async (request, reply) => {
    const params = request.params as { id?: string };
    const id = idParam(params.id);
    const job = cancelJob(id, 'cancelled_from_web');
    void reply.code(202);
    return { job };
  });
}
