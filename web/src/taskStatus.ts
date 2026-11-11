/**
 * Download task status vocabulary — the single web-side source for the task
 * center, the DTO union and the Chinese copy.
 *
 * Mirrors `server/src/services/task-queue.ts` (states, active, terminal,
 * cancellable, retryable, deletable). `server/test/91-task-status-vocabulary.test.ts`
 * fails the suite when the two disagree, so this file never quietly grows
 * another copy: change the server list first, then this one.
 *
 * Plain TypeScript with no imports, so tooling and tests can load it under
 * Node's type stripping without pulling React or the app shell in.
 */

const TASK_STATE_LIST = [
  'queued',
  'downloading',
  'verifying',
  'archiving',
  'waiting_network',
  'waiting_storage',
  'waiting_auth',
  'retry_scheduled',
  'failed',
  'cancelled',
  'needs_review',
  'awaiting_manual',
  'completed',
] as const;

/** Union derived from the list above; `types.ts` re-exports it. */
export type TaskState = (typeof TASK_STATE_LIST)[number];

export const TASK_STATUSES: readonly TaskState[] = TASK_STATE_LIST;

/** A worker holds the lease: progress advances and the row is not deletable. */
export const TASK_ACTIVE_STATES: readonly TaskState[] = [
  'downloading',
  'verifying',
  'archiving',
];

/** No worker will touch the row again without an explicit user action. */
export const TASK_TERMINAL_STATES: readonly TaskState[] = [
  'completed',
  'failed',
  'cancelled',
  'needs_review',
  'awaiting_manual',
];

/** The server's `cancelTask` gate. */
export const TASK_CANCELLABLE_STATES: readonly TaskState[] = [
  'queued',
  'downloading',
  'verifying',
];

/** The server's `retryTask` gate (retry from `needs_review`/`awaiting_manual` too). */
export const TASK_RETRYABLE_STATES: readonly TaskState[] = [
  'failed',
  'cancelled',
  'waiting_network',
  'waiting_storage',
  'waiting_auth',
  'needs_review',
  'awaiting_manual',
];

/** The server's `DELETE /api/tasks/:id` gate: deleting a live row orphans the run. */
export const TASK_DELETABLE_STATES: readonly TaskState[] = TASK_TERMINAL_STATES;

/** Copy + tone per status (formerly the second table in `labels.ts`). */
export const TASK_STATUS_META: Record<string, { label: string; tone?: string }> = {
  queued: { label: '排队中', tone: 'blue' },
  downloading: { label: '下载中', tone: 'blue' },
  verifying: { label: '校验中', tone: 'teal' },
  archiving: { label: '入库中', tone: 'purple' },
  completed: { label: '已入库', tone: 'green' },
  waiting_network: { label: '等待网络', tone: 'orange' },
  waiting_storage: { label: '等待存储', tone: 'orange' },
  waiting_auth: { label: '等待授权', tone: 'orange' },
  retry_scheduled: { label: '稍后重试', tone: 'orange' },
  failed: { label: '失败', tone: 'red' },
  cancelled: { label: '已取消', tone: 'gray' },
  needs_review: { label: '待核对', tone: 'purple' },
  /** Retry budget exhausted; the task waits for a human (`queueing.ts`). */
  awaiting_manual: { label: '待人工处理', tone: 'orange' },
};

export type TaskStatusBucket = 'active' | 'waiting' | 'error' | 'manual' | 'completed';

/**
 * Which task-center tab a state belongs to. Exactly one bucket per state.
 * `queued` waits (no worker has claimed it yet and no bytes are moving), so it
 * never counts towards 进行中.
 */
export const TASK_STATUS_BUCKET: Record<string, TaskStatusBucket> = {
  downloading: 'active',
  verifying: 'active',
  archiving: 'active',
  queued: 'waiting',
  waiting_network: 'waiting',
  waiting_storage: 'waiting',
  waiting_auth: 'waiting',
  retry_scheduled: 'waiting',
  failed: 'error',
  cancelled: 'error',
  needs_review: 'error',
  awaiting_manual: 'manual',
  completed: 'completed',
};

const ACTIVE_LOOKUP: ReadonlySet<string> = new Set(TASK_ACTIVE_STATES);
const TERMINAL_LOOKUP: ReadonlySet<string> = new Set(TASK_TERMINAL_STATES);
const CANCELLABLE_LOOKUP: ReadonlySet<string> = new Set(TASK_CANCELLABLE_STATES);
const RETRYABLE_LOOKUP: ReadonlySet<string> = new Set(TASK_RETRYABLE_STATES);
const DELETABLE_LOOKUP: ReadonlySet<string> = new Set(TASK_DELETABLE_STATES);

export function isTaskActive(state: string): boolean {
  return ACTIVE_LOOKUP.has(state);
}

export function isTaskTerminal(state: string): boolean {
  return TERMINAL_LOOKUP.has(state);
}

export function isTaskCancellable(state: string): boolean {
  return CANCELLABLE_LOOKUP.has(state);
}

export function isTaskRetryable(state: string): boolean {
  return RETRYABLE_LOOKUP.has(state);
}

export function isTaskDeletable(state: string): boolean {
  return DELETABLE_LOOKUP.has(state);
}
