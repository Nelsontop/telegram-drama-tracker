/**
 * Slice 2A terminal notifications.
 *
 * The executor does not own the QQ transport. It only writes the short text into
 * the originating `qq_commands` row and leaves `final_reply_state='pending'`;
 * the existing flusher (`services/qq/workflow.ts`) performs delivery and retry.
 * Importing `workflow.ts` here would create a cycle (workflow → intake → dev),
 * so this module talks to the table directly.
 *
 * Text rules: no URLs, no local paths, no branch names/shas (the QQ sanitizer
 * strips URLs/paths anyway); identify the job by its number.
 */

import { run } from '../../db/index.ts';
import { nowIso } from '../../lib/util.ts';
import { sanitizeReplyText } from '../qq/commands.ts';
import type { DevJob } from './types.ts';

export type DevTerminalNotice = 'branch_ready' | 'failed' | 'paused' | 'timed_out';

export interface DevNotifyTarget {
  id: number;
  commandId: number | null;
}

const DETAIL_MAX = 120;

function shortDetail(detail: string | null | undefined): string {
  const clean = sanitizeReplyText(String(detail ?? '').replace(/\s+/g, ' ').trim(), DETAIL_MAX);
  return clean === '' ? '执行失败' : clean;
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
    const result = run(
      `UPDATE qq_commands
          SET final_reply_text = ?, final_reply_state = 'pending',
              final_reply_next_at = NULL, final_reply_attempts = 0,
              final_reply_error = NULL, updated_at = ?
        WHERE id = ? AND final_reply_sent = 0`,
      text,
      nowIso(),
      job.commandId,
    );
    return result.changes === 1;
  } catch {
    return false;
  }
}

export type DevNotifier = (job: DevJob, notice: DevTerminalNotice, detail?: string | null) => boolean;
