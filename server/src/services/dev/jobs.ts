/**
 * Dev job persistence + the only legal state transitions (plan §2).
 *
 * Slice 1 only records jobs and moves them through intake/clarification/queued.
 * Nothing here starts a process, touches git or writes outside the database.
 */

import { randomUUID } from 'node:crypto';
import { all, get, run, transaction } from '../../db/index.ts';
import { errors } from '../../lib/errors.ts';
import { nowIso, safeJsonParse } from '../../lib/util.ts';
import {
  notifyDevJob,
  type DevNotifier,
  type DevTerminalNotice,
} from './notify.ts';
import { DEV_JOB_DELETE_BLOCKED_STATES, canDevJob } from '../../../../shared/taxonomy.ts';
import {
  canTransitionDevJob,
  isDevJobStatus,
  isDevJobTerminal,
  DEV_ACTIVE_STATUSES,
  DEV_BLOCKING_STATUSES,
  type DevBrief,
  type DevJob,
  type DevJobEvent,
  type DevJobQuestion,
  type DevJobRow,
  type DevJobStatus,
} from './types.ts';

export interface CreateDevJobInput {
  groupOpenId: string;
  requesterOpenid: string;
  requesterRole: string;
  sourceMessageId: string;
  commandId?: number | null;
  title: string;
  requestText: string;
  status?: DevJobStatus;
  brief?: DevBrief | null;
  risk?: string | null;
  clarifyRound?: number;
  clarifyExpiresAt?: string | null;
  deadlineAt?: string | null;
}

export interface CreateDevJobResult {
  job: DevJob;
  /** False when the same source message already produced a job. */
  created: boolean;
}

function parseBrief(raw: string | null): DevBrief | null {
  if (!raw) return null;
  const value = safeJsonParse<Record<string, unknown> | null>(raw, null);
  if (!value || typeof value !== 'object') return null;
  const pick = (key: string): string =>
    typeof value[key] === 'string' ? (value[key] as string).trim() : '';
  const brief: DevBrief = {
    goal: pick('goal'),
    current: pick('current'),
    expected: pick('expected'),
    acceptance: pick('acceptance'),
    outOfScope: pick('outOfScope'),
    risk: pick('risk'),
  };
  return brief.goal === '' && brief.expected === '' ? null : brief;
}

function mapRow(row: DevJobRow): DevJob {
  return {
    id: Number(row.id),
    groupOpenId: row.group_openid,
    requesterOpenId: row.requester_openid,
    requesterRole: row.requester_role,
    sourceMessageId: row.source_message_id,
    commandId: row.command_id === null ? null : Number(row.command_id),
    title: row.title,
    requestText: row.request_text,
    brief: parseBrief(row.brief_json),
    risk: row.risk,
    status: isDevJobStatus(row.status) ? row.status : 'failed',
    clarifyRound: Number(row.clarify_round ?? 0),
    clarifyExpiresAt: row.clarify_expires_at,
    branch: row.branch,
    worktreePath: row.worktree_path,
    baseSha: row.base_sha,
    headSha: row.head_sha,
    prevMainSha: row.prev_main_sha,
    mergeSha: row.merge_sha,
    opencodeSessionId: row.opencode_session_id,
    opencodePid:
      row.opencode_pid === null || row.opencode_pid === undefined
        ? null
        : Number(row.opencode_pid),
    attempt: Number(row.attempt ?? 0),
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at,
    heartbeatAt: row.heartbeat_at,
    deadlineAt: row.deadline_at,
    verifyLevel: row.verify_level,
    logPath: row.log_path,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  };
}

function rowById(id: number): DevJobRow | undefined {
  return get<DevJobRow>('SELECT * FROM dev_jobs WHERE id = ?', id);
}

function briefJson(brief: DevBrief | null | undefined): string | null {
  return brief ? JSON.stringify(brief) : null;
}

/**
 * Insert a job; `source_message_id` is the idempotency key, so a gateway
 * redelivery returns the existing row instead of creating a second job.
 */
export function createJob(input: CreateDevJobInput): CreateDevJobResult {
  const status = input.status ?? 'received';
  if (!isDevJobStatus(status)) throw errors.badRequest('开发任务状态不合法');
  const stamp = nowIso();
  const result = run(
    `INSERT INTO dev_jobs
       (group_openid, requester_openid, requester_role, source_message_id, command_id,
        title, request_text, brief_json, risk, status, clarify_round, clarify_expires_at,
        deadline_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(source_message_id) DO NOTHING`,
    input.groupOpenId,
    input.requesterOpenid,
    input.requesterRole,
    input.sourceMessageId,
    input.commandId ?? null,
    input.title,
    input.requestText,
    briefJson(input.brief),
    input.risk ?? null,
    status,
    Math.max(0, Math.trunc(input.clarifyRound ?? 0)),
    input.clarifyExpiresAt ?? null,
    input.deadlineAt ?? null,
    stamp,
    stamp,
  );
  const row = get<DevJobRow>(
    'SELECT * FROM dev_jobs WHERE source_message_id = ?',
    input.sourceMessageId,
  );
  if (!row) throw errors.internal('开发任务写入失败');
  const created = result.changes === 1;
  if (created) {
    recordEvent(row.id, 'created', `开发任务 #${row.id} 已创建`);
  }
  return { job: mapRow(row), created };
}

export interface CreateWebDevJobInput {
  title: string;
  requestText: string;
  brief?: DevBrief | null;
  risk?: string | null;
  /** Admin username behind the web session; used only for audit fields. */
  createdBy?: string | null;
}

/**
 * Create a job from the admin web UI. Web jobs have no QQ group/message, so the
 * idempotency key is generated per submission and the requester role is fixed
 * to `admin`. The job starts `queued` so the existing dev worker picks it up
 * without any new execution path.
 */
export function createWebJob(input: CreateWebDevJobInput): DevJob {
  const result = createJob({
    groupOpenId: 'web',
    requesterOpenid: String(input.createdBy ?? '').trim() || 'admin',
    requesterRole: 'admin',
    sourceMessageId: `web:${randomUUID()}`,
    title: input.title,
    requestText: input.requestText,
    status: 'queued',
    brief: input.brief ?? null,
    risk: input.risk ?? null,
  });
  recordEvent(result.job.id, 'web_created', '已从管理后台创建开发任务');
  return result.job;
}

export function getJob(id: number): DevJob | null {
  const row = rowById(id);
  return row ? mapRow(row) : null;
}

export interface ListDevJobsOptions {
  status?: DevJobStatus;
  groupOpenId?: string;
  /** Case-insensitive substring match on title/request text. */
  q?: string;
  limit?: number;
  offset?: number;
}

export interface ListDevJobsResult {
  jobs: DevJob[];
  total: number;
}

export function listJobs(options: ListDevJobsOptions = {}): ListDevJobsResult {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (options.status) {
    where.push('status = ?');
    params.push(options.status);
  }
  if (options.groupOpenId) {
    where.push('group_openid = ?');
    params.push(options.groupOpenId);
  }
  const q = String(options.q ?? '').trim();
  if (q !== '') {
    where.push('(title LIKE ? OR request_text LIKE ?)');
    const pattern = `%${q}%`;
    params.push(pattern, pattern);
  }
  const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const totalRow = get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM dev_jobs ${clause}`,
    ...params,
  );
  const limit = Math.min(200, Math.max(1, Math.trunc(options.limit ?? 50)));
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  const rows = all<DevJobRow>(
    `SELECT * FROM dev_jobs ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`,
    ...params,
    limit,
    offset,
  );
  return { jobs: rows.map(mapRow), total: Number(totalRow?.n ?? 0) };
}

export function findActiveJob(groupOpenId: string): DevJob | null {
  const placeholders = DEV_ACTIVE_STATUSES.map(() => '?').join(', ');
  const row = get<DevJobRow>(
    `SELECT * FROM dev_jobs
      WHERE group_openid = ? AND status IN (${placeholders})
      ORDER BY id DESC LIMIT 1`,
    groupOpenId,
    ...DEV_ACTIVE_STATUSES,
  );
  return row ? mapRow(row) : null;
}

/** Plan G1: at most one active dev job globally. */
export function findAnyActiveJob(): DevJob | null {
  const placeholders = DEV_ACTIVE_STATUSES.map(() => '?').join(', ');
  const row = get<DevJobRow>(
    `SELECT * FROM dev_jobs WHERE status IN (${placeholders}) ORDER BY id DESC LIMIT 1`,
    ...DEV_ACTIVE_STATUSES,
  );
  return row ? mapRow(row) : null;
}

/**
 * Slice 3B1 G1: the newest job whose auto-deploy never finished. While one
 * exists, a new dev brief is refused instead of stacking a second deploy on top
 * of an unknown live state.
 */
export function findBlockingDevJob(): DevJob | null {
  const placeholders = DEV_BLOCKING_STATUSES.map(() => '?').join(', ');
  const row = get<DevJobRow>(
    `SELECT * FROM dev_jobs WHERE status IN (${placeholders}) ORDER BY id DESC LIMIT 1`,
    ...DEV_BLOCKING_STATUSES,
  );
  return row ? mapRow(row) : null;
}

export function findClarifyingJob(groupOpenId: string): DevJob | null {
  const row = get<DevJobRow>(
    `SELECT * FROM dev_jobs
      WHERE group_openid = ? AND status = 'clarifying'
      ORDER BY id DESC LIMIT 1`,
    groupOpenId,
  );
  return row ? mapRow(row) : null;
}

export function latestJobForGroup(groupOpenId: string): DevJob | null {
  const row = get<DevJobRow>(
    'SELECT * FROM dev_jobs WHERE group_openid = ? ORDER BY id DESC LIMIT 1',
    groupOpenId,
  );
  return row ? mapRow(row) : null;
}

export function countJobsForGroupSince(groupOpenId: string, sinceIso: string): number {
  const row = get<{ n: number }>(
    'SELECT COUNT(*) AS n FROM dev_jobs WHERE group_openid = ? AND created_at >= ?',
    groupOpenId,
    sinceIso,
  );
  return Number(row?.n ?? 0);
}

export interface TransitionDevJobOptions {
  error?: string | null;
  /** Defaults to "now"; only persisted for terminal states. */
  finishedAt?: string | null;
}

/**
 * Move a job to another state. Illegal transitions throw `409 conflict` so both
 * the API and the intake layer share one enforcement point.
 */
export function transition(
  jobId: number,
  to: DevJobStatus,
  options: TransitionDevJobOptions = {},
): DevJob {
  const row = rowById(jobId);
  if (!row) throw errors.notFound('开发任务不存在');
  const from = isDevJobStatus(row.status) ? row.status : 'failed';
  if (!canTransitionDevJob(from, to)) {
    throw errors.conflict(`开发任务状态不能从 ${from} 变为 ${to}`, { from, to });
  }
  const stamp = nowIso();
  const finished = isDevJobTerminal(to) ? (options.finishedAt ?? stamp) : null;
  run(
    `UPDATE dev_jobs
        SET status = ?, error = ?, finished_at = ?, updated_at = ?
      WHERE id = ?`,
    to,
    options.error === undefined ? row.error : options.error,
    finished,
    stamp,
    jobId,
  );
  recordEvent(jobId, 'transition', `状态 ${from} → ${to}`);
  return getJob(jobId) as DevJob;
}

export function cancelJob(jobId: number, reason = 'cancelled'): DevJob {
  const job = getJob(jobId);
  if (!job) throw errors.notFound('开发任务不存在');
  if (isDevJobTerminal(job.status)) {
    throw errors.conflict('开发任务已结束，无需取消', { status: job.status });
  }
  return transition(jobId, 'cancelled', { error: reason });
}

/* ---------------------------------------------------- admin web controls */

/**
 * Pause an actively running job. The conditional UPDATE is the idempotency
 * guard: two concurrent clicks cannot both record a pause, and a job that
 * already left `running` gets `409` instead of a stale status overwrite.
 *
 * Executor stop/abort is intentionally out of scope (task #4 boundary); this
 * only owns the control-plane status, exactly like the existing web cancel.
 */
export function pauseJob(jobId: number): DevJob {
  const job = getJob(jobId);
  if (!job) throw errors.notFound('开发任务不存在');
  if (job.status !== 'running') {
    throw errors.conflict('仅运行中的开发任务可以暂停', { status: job.status });
  }
  const stamp = nowIso();
  const result = run(
    `UPDATE dev_jobs
        SET status = 'paused', error = NULL, finished_at = ?, updated_at = ?
      WHERE id = ? AND status = 'running'`,
    stamp,
    stamp,
    jobId,
  );
  if (result.changes !== 1) {
    const latest = getJob(jobId);
    if (!latest) throw errors.notFound('开发任务不存在');
    throw errors.conflict('开发任务状态已变化，请刷新后重试', {
      from: latest.status,
      to: 'paused',
    });
  }
  recordEvent(jobId, 'paused', '任务已从管理后台暂停', { from: 'running' });
  return getJob(jobId) as DevJob;
}

/**
 * Requeue a failed or paused job for another executor attempt. Only one of two
 * concurrent clicks can flip the row, so no duplicate execution is queued.
 */
export function retryJob(jobId: number): DevJob {
  const job = getJob(jobId);
  if (!job) throw errors.notFound('开发任务不存在');
  if (job.status !== 'failed' && job.status !== 'paused') {
    throw errors.conflict('仅失败或已暂停的开发任务可以重试', { status: job.status });
  }
  const stamp = nowIso();
  const result = run(
    `UPDATE dev_jobs
        SET status = 'queued', error = NULL, finished_at = NULL,
            lease_owner = NULL, lease_expires_at = NULL, heartbeat_at = NULL,
            attempt = attempt + 1, updated_at = ?
      WHERE id = ? AND status IN ('failed', 'paused')`,
    stamp,
    jobId,
  );
  if (result.changes !== 1) {
    const latest = getJob(jobId);
    if (!latest) throw errors.notFound('开发任务不存在');
    throw errors.conflict('开发任务状态已变化，请刷新后重试', {
      from: latest.status,
      to: 'queued',
    });
  }
  const fresh = getJob(jobId) as DevJob;
  recordEvent(jobId, 'retry', '任务已重新排队', { attempt: fresh.attempt });
  return fresh;
}

/**
 * Delete a job that no worker owns. Queued/clarifying rows are allowed because
 * nothing has started; executing and unreconciled deploy rows are refused.
 *
 * The blocked set is `DEV_JOB_DELETE_BLOCKED_STATES` (a worker or the finalizer
 * still owns those rows) — declared in `shared/taxonomy.ts`, not here: this is
 * the gate that actually decides, so a local copy would silently overrule the
 * vocabulary the web side and `test/86` read.
 */
export function deleteJob(jobId: number): DevJob {
  const job = getJob(jobId);
  if (!job) throw errors.notFound('开发任务不存在');
  if (!canDevJob(job.status, 'delete')) {
    throw errors.conflict('开发任务仍在执行或等待人工处理，不能删除', { status: job.status });
  }
  const placeholders = DEV_JOB_DELETE_BLOCKED_STATES.map(() => '?').join(', ');
  const result = run(
    `DELETE FROM dev_jobs WHERE id = ? AND status NOT IN (${placeholders})`,
    jobId,
    ...DEV_JOB_DELETE_BLOCKED_STATES,
  );
  if (result.changes !== 1) {
    const latest = getJob(jobId);
    if (!latest) throw errors.notFound('开发任务不存在');
    throw errors.conflict('开发任务状态已变化，请刷新后重试', { status: latest.status });
  }
  return job;
}

/* ------------------------------------------------------------ clarification */

export function listQuestions(jobId: number): DevJobQuestion[] {
  return all<{
    sort_order: number;
    question: string;
    answer: string | null;
    answered_at: string | null;
  }>(
    `SELECT sort_order, question, answer, answered_at
       FROM dev_job_questions WHERE job_id = ? ORDER BY sort_order ASC`,
    jobId,
  ).map((row) => ({
    sortOrder: Number(row.sort_order),
    question: row.question,
    answer: row.answer,
    answeredAt: row.answered_at,
  }));
}

/** Appends a clarification round; earlier answers stay as history. */
export function appendQuestions(jobId: number, questions: string[]): DevJobQuestion[] {
  const cleaned = questions
    .map((question) => String(question ?? '').trim())
    .filter((question) => question !== '')
    .slice(0, 3);
  if (cleaned.length === 0) return listQuestions(jobId);
  const maxRow = get<{ n: number | null }>(
    'SELECT MAX(sort_order) AS n FROM dev_job_questions WHERE job_id = ?',
    jobId,
  );
  let next = Number(maxRow?.n ?? -1) + 1;
  transaction(() => {
    for (const question of cleaned) {
      run(
        `INSERT INTO dev_job_questions (job_id, sort_order, question, answer, answered_at)
         VALUES (?, ?, ?, NULL, NULL)`,
        jobId,
        next,
        question,
      );
      next += 1;
    }
  });
  return listQuestions(jobId);
}

export function nextUnansweredQuestion(jobId: number): DevJobQuestion | null {
  const row = get<{
    sort_order: number;
    question: string;
    answer: string | null;
    answered_at: string | null;
  }>(
    `SELECT sort_order, question, answer, answered_at
       FROM dev_job_questions
      WHERE job_id = ? AND answer IS NULL
      ORDER BY sort_order ASC LIMIT 1`,
    jobId,
  );
  if (!row) return null;
  return {
    sortOrder: Number(row.sort_order),
    question: row.question,
    answer: row.answer,
    answeredAt: row.answered_at,
  };
}

export function answerQuestion(jobId: number, sortOrder: number, answer: string): void {
  const clean = String(answer ?? '').trim();
  if (clean === '') throw errors.badRequest('回答不能为空');
  const result = run(
    `UPDATE dev_job_questions
        SET answer = ?, answered_at = ?
      WHERE job_id = ? AND sort_order = ? AND answer IS NULL`,
    clean,
    nowIso(),
    jobId,
    sortOrder,
  );
  if (result.changes === 0) throw errors.conflict('这个问题已经回答过了');
}

export function countUnansweredQuestions(jobId: number): number {
  const row = get<{ n: number }>(
    'SELECT COUNT(*) AS n FROM dev_job_questions WHERE job_id = ? AND answer IS NULL',
    jobId,
  );
  return Number(row?.n ?? 0);
}

/* ------------------------------------------------------------------- events */

export function recordEvent(
  jobId: number,
  kind: string,
  message: string,
  data?: unknown,
): void {
  run(
    `INSERT INTO dev_job_events (job_id, kind, message, data_json, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    jobId,
    String(kind ?? 'note'),
    String(message ?? ''),
    data === undefined ? null : JSON.stringify(data),
    nowIso(),
  );
}

export function listEvents(jobId: number, limit = 100): DevJobEvent[] {
  return all<{
    id: number;
    job_id: number;
    kind: string;
    message: string;
    data_json: string | null;
    created_at: string;
  }>(
    `SELECT id, job_id, kind, message, data_json, created_at
       FROM dev_job_events WHERE job_id = ? ORDER BY id ASC LIMIT ?`,
    jobId,
    Math.min(500, Math.max(1, Math.trunc(limit))),
  ).map((row) => ({
    id: Number(row.id),
    jobId: Number(row.job_id),
    kind: row.kind,
    message: row.message,
    data: row.data_json === null ? null : safeJsonParse<unknown>(row.data_json, null),
    createdAt: row.created_at,
  }));
}

/** Updates mutable planning fields (brief/risk/clarify bookkeeping). */
export function updatePlanningFields(
  jobId: number,
  patch: {
    brief?: DevBrief | null;
    risk?: string | null;
    clarifyRound?: number;
    clarifyExpiresAt?: string | null;
    title?: string;
    requestText?: string;
  },
): void {
  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  if (patch.requestText !== undefined) {
    sets.push('request_text = ?');
    params.push(patch.requestText);
  }
  if (patch.brief !== undefined) {
    sets.push('brief_json = ?');
    params.push(briefJson(patch.brief));
  }
  if (patch.risk !== undefined) {
    sets.push('risk = ?');
    params.push(patch.risk);
  }
  if (patch.clarifyRound !== undefined) {
    sets.push('clarify_round = ?');
    params.push(Math.max(0, Math.trunc(patch.clarifyRound)));
  }
  if (patch.clarifyExpiresAt !== undefined) {
    sets.push('clarify_expires_at = ?');
    params.push(patch.clarifyExpiresAt);
  }
  if (patch.title !== undefined) {
    sets.push('title = ?');
    params.push(patch.title);
  }
  if (sets.length === 0) return;
  sets.push('updated_at = ?');
  params.push(nowIso());
  params.push(jobId);
  run(`UPDATE dev_jobs SET ${sets.join(', ')} WHERE id = ?`, ...params);
}

export interface UpdateDevJobContentInput {
  title?: string;
  requestText?: string;
  brief?: DevBrief | null;
  risk?: string | null;
}

/** Admin edit of descriptive fields; status/execution columns stay untouched. */
export function updateJobContent(jobId: number, patch: UpdateDevJobContentInput): DevJob {
  const job = getJob(jobId);
  if (!job) throw errors.notFound('开发任务不存在');
  if (
    patch.title === undefined &&
    patch.requestText === undefined &&
    patch.brief === undefined &&
    patch.risk === undefined
  ) {
    return job;
  }
  updatePlanningFields(jobId, patch);
  recordEvent(jobId, 'updated', '任务内容已从管理后台更新');
  return getJob(jobId) as DevJob;
}

/* ------------------------------------------------------- Slice 2A execution */

export interface DevExecutionPatch {
  branch?: string | null;
  worktreePath?: string | null;
  baseSha?: string | null;
  headSha?: string | null;
  prevMainSha?: string | null;
  mergeSha?: string | null;
  verifyLevel?: string | null;
  logPath?: string | null;
  error?: string | null;
  opencodeSessionId?: string | null;
  opencodePid?: number | null;
}

/** Persist executor-owned columns (`branch`/`*_sha`/`verify_*`/`log_path`/…). */
export function updateExecutionFields(jobId: number, patch: DevExecutionPatch): void {
  const columns: Array<[keyof DevExecutionPatch, string]> = [
    ['branch', 'branch'],
    ['worktreePath', 'worktree_path'],
    ['baseSha', 'base_sha'],
    ['headSha', 'head_sha'],
    ['prevMainSha', 'prev_main_sha'],
    ['mergeSha', 'merge_sha'],
    ['verifyLevel', 'verify_level'],
    ['logPath', 'log_path'],
    ['error', 'error'],
    ['opencodeSessionId', 'opencode_session_id'],
    ['opencodePid', 'opencode_pid'],
  ];
  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  for (const [key, column] of columns) {
    if (patch[key] === undefined) continue;
    sets.push(`${column} = ?`);
    params.push(patch[key] as string | number | null);
  }
  if (sets.length === 0) return;
  sets.push('updated_at = ?');
  params.push(nowIso());
  params.push(jobId);
  run(`UPDATE dev_jobs SET ${sets.join(', ')} WHERE id = ?`, ...params);
}

/**
 * Atomically take a queued job. Returns false when another worker/process got it
 * first or the row is no longer `queued` (idempotent claim).
 */
export function claimQueuedJob(
  jobId: number,
  options: { owner: string; leaseMs: number; deadlineAt?: string | null; now?: Date },
): boolean {
  const now = options.now ?? new Date();
  const stamp = now.toISOString();
  const leaseExpires = new Date(now.getTime() + Math.max(1_000, options.leaseMs)).toISOString();
  const result = run(
    `UPDATE dev_jobs
        SET status = 'provisioning', lease_owner = ?, lease_expires_at = ?, heartbeat_at = ?,
            deadline_at = COALESCE(?, deadline_at), attempt = attempt + 1, updated_at = ?
      WHERE id = ? AND status = 'queued'
        AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ?)`,
    options.owner,
    leaseExpires,
    stamp,
    options.deadlineAt ?? null,
    stamp,
    jobId,
    stamp,
  );
  if (result.changes !== 1) return false;
  recordEvent(jobId, 'claim', `任务由 ${options.owner} 领取`, {
    leaseExpiresAt: leaseExpires,
    deadlineAt: options.deadlineAt ?? null,
  });
  return true;
}

export function heartbeatJob(
  jobId: number,
  owner: string,
  leaseMs: number,
  now: Date = new Date(),
): void {
  run(
    `UPDATE dev_jobs
        SET heartbeat_at = ?, lease_expires_at = ?, updated_at = ?
      WHERE id = ? AND lease_owner = ?`,
    now.toISOString(),
    new Date(now.getTime() + Math.max(1_000, leaseMs)).toISOString(),
    now.toISOString(),
    jobId,
    owner,
  );
}

export function clearJobLease(jobId: number): void {
  run(
    'UPDATE dev_jobs SET lease_owner = NULL, lease_expires_at = NULL WHERE id = ?',
    jobId,
  );
}

/** Oldest queued job (FIFO); null when the queue is empty. */
export function nextQueuedJob(): DevJob | null {
  const row = get<DevJobRow>(
    "SELECT * FROM dev_jobs WHERE status = 'queued' ORDER BY id ASC LIMIT 1",
  );
  return row ? mapRow(row) : null;
}

/**
 * Statuses owned by the in-process executor. An expired lease here means the
 * worker died, so the job can be reclaimed (bounded retry). `merging` belongs
 * here too: the runner performs the fast-forward merge itself, so a dead worker
 * must not leave the row (and the global execution slot) stuck forever.
 *
 * Deploy hand-off states (`restarting`/`verifying`/`pushing`/`rolling_back`) are
 * deliberately **excluded**: their owner is the out-of-process finalizer, which
 * is recovered by the marker-based scan in `dev-worker.ts`. Reclaiming them via
 * the lease would requeue a job whose finalizer is still alive and re-run the
 * whole agent/deploy path.
 */
const LEASE_RECLAIM_STATUSES: readonly DevJobStatus[] = [
  'provisioning',
  'running',
  'testing',
  'merging',
];

/** Every status where a job occupies the single global execution slot. */
const EXECUTING_STATUSES: readonly DevJobStatus[] = [
  ...LEASE_RECLAIM_STATUSES,
  'restarting',
  'verifying',
  'pushing',
  'rolling_back',
];

/** The job currently inside the executor (plan G1: only one globally). */
export function findExecutingJob(): DevJob | null {
  const placeholders = EXECUTING_STATUSES.map(() => '?').join(', ');
  const row = get<DevJobRow>(
    `SELECT * FROM dev_jobs WHERE status IN (${placeholders}) ORDER BY id ASC LIMIT 1`,
    ...EXECUTING_STATUSES,
  );
  return row ? mapRow(row) : null;
}

/* ------------------------------------------------------ Slice 3B1 merge lock */

/** `app_settings` key holding the single global merge lease. */
export const DEV_MERGE_LOCK_KEY = 'devMergeLock';

export interface DevMergeLock {
  owner: string;
  expiresAt: string;
}

const MERGE_LOCK_SEPARATOR = '|';
const ISO_LENGTH = '2026-11-06T12:00:00.000Z'.length;

function lockValue(lock: DevMergeLock): string {
  return `${lock.expiresAt}${MERGE_LOCK_SEPARATOR}${lock.owner}`;
}

/**
 * Atomically take the global merge lease (plan §4 E4: only one job may merge at
 * a time, across processes). Expired or empty values are replaceable inside a
 * single SQL upsert, so two workers cannot both win.
 *
 * The lease value starts with a fixed-width ISO timestamp; SQLite compares the
 * string prefix lexicographically, which is chronological for UTC ISO 8601.
 */
export function claimMergeLock(
  owner: string,
  leaseMs: number,
  now: Date = new Date(),
): DevMergeLock | null {
  if (String(owner ?? '').trim() === '') return null;
  const stamp = now.toISOString();
  const lock: DevMergeLock = {
    owner,
    expiresAt: new Date(now.getTime() + Math.max(1_000, leaseMs)).toISOString(),
  };
  const value = lockValue(lock);
  const result = run(
    `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
     WHERE app_settings.value = '' OR substr(app_settings.value, 1, ?) <= ?`,
    DEV_MERGE_LOCK_KEY,
    value,
    stamp,
    ISO_LENGTH,
    stamp,
  );
  if (result.changes !== 1) return null;
  const row = get<{ value: string }>(
    'SELECT value FROM app_settings WHERE key = ?',
    DEV_MERGE_LOCK_KEY,
  );
  return row?.value === value ? lock : null;
}

/** Release only our own lease; another owner's lock is never overwritten. */
export function releaseMergeLock(owner: string): void {
  if (String(owner ?? '').trim() === '') return;
  run(
    `UPDATE app_settings SET value = '', updated_at = ?
      WHERE key = ? AND value LIKE ?`,
    nowIso(),
    DEV_MERGE_LOCK_KEY,
    `%${MERGE_LOCK_SEPARATOR}${owner}`,
  );
}

/**
 * Jobs stuck in a deploy state past the cutoff. The finalizer updates the row on
 * every outcome, so an old `updated_at` means the finalizer process is gone.
 */
export function findStaleDeployJobs(cutoffIso: string): DevJob[] {
  return all<DevJobRow>(
    `SELECT * FROM dev_jobs
      WHERE status IN ('restarting', 'verifying', 'pushing')
        AND updated_at <= ?
      ORDER BY id ASC`,
    cutoffIso,
  ).map(mapRow);
}

/**
 * Active jobs whose lease expired (process crash / lost worker). Only
 * executor-owned statuses are eligible; deploy states are handled by the
 * marker scan so a live finalizer is never requeued.
 */
export function findExpiredLeaseJobs(nowIsoValue: string): DevJob[] {
  const placeholders = LEASE_RECLAIM_STATUSES.map(() => '?').join(', ');
  return all<DevJobRow>(
    `SELECT * FROM dev_jobs
      WHERE status IN (${placeholders})
        AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
      ORDER BY id ASC`,
    ...LEASE_RECLAIM_STATUSES,
    nowIsoValue,
  ).map(mapRow);
}

/** Clarifying jobs past `clarify_expires_at` (worker-owned timeout). */
export function findExpiredClarifyingJobs(nowIsoValue: string): DevJob[] {
  return all<DevJobRow>(
    `SELECT * FROM dev_jobs
      WHERE status = 'clarifying'
        AND clarify_expires_at IS NOT NULL AND clarify_expires_at <= ?
      ORDER BY id ASC`,
    nowIsoValue,
  ).map(mapRow);
}

/** Move a job to a terminal/other state and release its lease in one place. */
export function finishJob(
  jobId: number,
  to: DevJobStatus,
  options: TransitionDevJobOptions = {},
): DevJob {
  const job = transition(jobId, to, options);
  clearJobLease(jobId);
  return job;
}

/* ----------------------------------------------------- terminal hand-off */

/** Result envelope shared by every dev executor terminal path. */
export interface DevJobRunResult {
  ok: boolean;
  jobId: number;
  status: DevJobStatus | null;
  error: string | null;
  pushed: boolean;
  merged: boolean;
}

export interface TerminalizeDevJobInput {
  status: DevJobStatus;
  /**
   * Persisted as the job error and used as the notice detail. Omit it to keep
   * the current error column untouched (the happy `branch_ready` path).
   */
  detail?: string | null;
  pushed?: boolean;
  merged?: boolean;
}

/**
 * Status → owner notice. `blocked` is its own kind ("kept the branch, needs a
 * human"); a deploy failure or a superseded run is still a failure, and the
 * detail says which.
 */
const NOTICE_BY_STATUS: Partial<Record<DevJobStatus, DevTerminalNotice>> = {
  branch_ready: 'branch_ready',
  paused: 'paused',
  timed_out: 'timed_out',
  blocked: 'blocked',
  superseded: 'failed',
  deploy_failed: 'failed',
  failed: 'failed',
};

export function noticeForStatus(status: DevJobStatus): DevTerminalNotice {
  return NOTICE_BY_STATUS[status] ?? 'failed';
}

/**
 * The only terminal hand-off for a dev job: guard, transition, release the
 * lease and enqueue the owner notice. Callers keep their own event text and
 * pass the outcome flags; each terminal site is a thin wrapper over this.
 *
 * A row that is already terminal is a programming error: raising keeps a
 * double-terminalize bug visible instead of quietly rewriting a finished job.
 */
export function terminalize(
  jobId: number,
  input: TerminalizeDevJobInput,
  notify: DevNotifier = notifyDevJob,
): DevJobRunResult {
  const job = getJob(jobId);
  if (!job) throw errors.notFound('开发任务不存在');
  if (isDevJobTerminal(job.status)) {
    throw errors.conflict(`开发任务已结束（${job.status}），不能再进入 ${input.status}`, {
      from: job.status,
      to: input.status,
    });
  }
  const finished = finishJob(
    jobId,
    input.status,
    input.detail === undefined ? {} : { error: input.detail },
  );
  notify(finished, noticeForStatus(input.status), input.detail ?? null);
  // Same success rule as the executor's result envelope: a pushed branch or a
  // handed-over restart is "ok"; every other terminal state is a failure.
  const ok = input.status === 'branch_ready' || input.status === 'restarting';
  return {
    ok,
    jobId,
    status: input.status,
    error: ok ? null : (input.detail ?? null),
    pushed: input.pushed ?? false,
    merged: input.merged ?? false,
  };
}
