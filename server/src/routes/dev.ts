/**
 * Dev-agent read-only API (Slice 1) + a web cancel action.
 *
 * Admin session and the `x-dsh-client` mutation header are enforced globally by
 * app.ts; this module deliberately adds no public route and no execution hook.
 *
 * Contract: docs/implementation/api-contract.md §10.
 */

import type { FastifyInstance } from 'fastify';
import { errors } from '../lib/errors.ts';
import { idParam, optionalString } from '../lib/validate.ts';
import {
  cancelJob,
  getJob,
  listEvents,
  listJobs,
  listQuestions,
} from '../services/dev/jobs.ts';
import { DEV_JOB_STATUSES, isDevJobStatus, type DevJobStatus } from '../services/dev/types.ts';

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
    const limit = intQuery(query.limit, 50, 200);
    const offset = intQuery(query.offset, 0, 1_000_000);
    return listJobs({ ...(filter ? { status: filter } : {}), limit, offset });
  });

  app.get('/api/dev/jobs/:id', async (request) => {
    const params = request.params as { id?: string };
    const id = idParam(params.id);
    const job = getJob(id);
    if (!job) throw errors.notFound('开发任务不存在');
    return { job, questions: listQuestions(id), events: listEvents(id) };
  });

  app.post('/api/dev/jobs/:id/cancel', async (request, reply) => {
    const params = request.params as { id?: string };
    const id = idParam(params.id);
    const job = cancelJob(id, 'cancelled_from_web');
    void reply.code(202);
    return { job };
  });
}
