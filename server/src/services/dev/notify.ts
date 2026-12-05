/**
 * Slice 2A terminal notifications.
 *
 * The executor does not own the QQ transport. It only enqueues the short text on
 * the originating `qq_commands` row and leaves it `pending`; the existing
 * flusher (`services/qq/workflow.ts`) performs delivery and retry. The
 * "exactly one final reply" state machine lives in `services/qq/final-reply.ts`,
 * which depends only on `db/index.ts`, so importing it cannot form a cycle.
 *
 * Text rules: no URLs, no local paths, no branch names/shas (the QQ sanitizer
 * strips URLs/paths anyway); identify the job by its number.
 */

import { DEV_JOB_NOTICE_STATES } from '../../../../shared/taxonomy.ts';
import { enqueueFinalReply } from '../qq/final-reply.ts';
import { sanitizeReplyText } from '../qq/commands.ts';
import type { DevJob } from './types.ts';

/**
 * Notice kinds — the value list is `DEV_JOB_NOTICE_STATES` in `shared/taxonomy.ts`
 * (the names are dev job states, so the union must not be spelled twice).
 * `blocked` exists so "kept the branch, needs a human" is not reported to the
 * owner as a plain failure; every other terminal state maps onto one of these
 * five (`dev/jobs.ts` `NOTICE_BY_STATUS`).
 */
export type DevTerminalNotice = (typeof DEV_JOB_NOTICE_STATES)[number];

export interface DevNotifyTarget {
  id: number;
  commandId: number | null;
}

const DETAIL_MAX = 120;

function shortDetail(
  detail: string | null | undefined,
  fallback = '执行失败',
): string {
  const clean = sanitizeReplyText(String(detail ?? '').replace(/\s+/g, ' ').trim(), DETAIL_MAX);
  return clean === '' ? fallback : clean;
}

/** Short user-facing text per terminal state. Kept deliberately terse. */
export function devTerminalMessage(
  jobId: number,
  notice: DevTerminalNotice,
  detail?: string | null,
): string {
  switch (notice) {
    case 'branch_ready':
      return `开发任务 #${jobId} 已生成分支并通过验收，等待合并。`;
    case 'paused':
      return `开发任务 #${jobId} 已暂停，请补充需求后重新发起。`;
    case 'timed_out':
      return `开发任务 #${jobId} 已超时停止。`;
    case 'blocked':
      return `开发任务 #${jobId} 自动上线未执行：${shortDetail(detail, '需人工处理')}`;
    case 'failed':
    default:
      return `开发任务 #${jobId} 失败：${shortDetail(detail)}`;
  }
}

/**
 * Persist the notice. Returns false when there is no originating command (API
 * created job) or the command already has a final reply. Never throws: a
 * notification failure must not change the job verdict.
 */
export function notifyDevJob(
  job: DevNotifyTarget,
  notice: DevTerminalNotice,
  detail?: string | null,
): boolean {
  if (job.commandId === null || job.commandId === undefined) return false;
  const text = sanitizeReplyText(devTerminalMessage(job.id, notice, detail), 400);
  if (text === '') return false;
  try {
    // The dev-notify path historically starts a fresh delivery budget.
    return enqueueFinalReply(job.commandId, text, { resetAttempts: true });
  } catch {
    return false;
  }
}

export type DevNotifier = (job: DevJob, notice: DevTerminalNotice, detail?: string | null) => boolean;
