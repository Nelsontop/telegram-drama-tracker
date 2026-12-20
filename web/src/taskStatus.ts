/**
 * Download task status vocabulary — the web-side view of the taxonomy.
 *
 * Every value, group and predicate comes from `shared/taxonomy.ts`, which is the
 * single owner for the whole repo; this module only adds the Chinese copy/tone
 * table and keeps the names the task center, `types.ts` and `server/test/91`
 * import (`TASK_STATUSES`, `TASK_STATUS_BUCKET`, `isTaskCancellable`, …).
 *
 * Two different questions live here and must not be confused again:
 *
 * - `TASK_STATUS_BUCKET` — the task-center **tabs**: an exact partition, one tab
 *   per state (derived from the taxonomy's `TASK_TAB`).
 * - `TASK_ATTENTION_STATES` / `isTaskAttention` — the **dashboard** question
 *   "does this need attention?" (`GET /api/home/summary.needsAttention`). Same
 *   group the server route uses, because both read the taxonomy.
 *
 * `server/test/91-task-status-vocabulary.test.ts` pins both: the tab of every
 * attention state must be 失败/等待/待人工, and the only states those tabs show
 * without counting as attention are the taxonomy's `TASK_TAB_OFF_ATTENTION`.
 *
 * Plain TypeScript whose only import is the dependency-free taxonomy, so tooling
 * and tests can load it under Node's type stripping without pulling React in.
 */

import {
  TASK_ACTIVE_STATES as TAXONOMY_ACTIVE_STATES,
  TASK_ATTENTION_STATES as TAXONOMY_ATTENTION_STATES,
  TASK_CANCELLABLE_STATES as TAXONOMY_CANCELLABLE_STATES,
  TASK_DELETABLE_STATES as TAXONOMY_DELETABLE_STATES,
  TASK_RETRYABLE_STATES as TAXONOMY_RETRYABLE_STATES,
  TASK_STATE_META,
  TASK_STATES,
  TASK_TAB,
  TASK_TERMINAL_STATES as TAXONOMY_TERMINAL_STATES,
  can,
  isTaskActive as taxonomyIsTaskActive,
  isTaskAttention as taxonomyIsTaskAttention,
  isTaskTerminal as taxonomyIsTaskTerminal,
  taskStateSortRank as taxonomyTaskStateSortRank,
  type TaskCapability,
  type TaskState,
  type TaskTab,
} from '../../shared/taxonomy.ts';

/** Union derived from the taxonomy; `types.ts` re-exports it. */
export type { TaskState, TaskCapability };

/** The 13 states, in declaration order. */
export const TASK_STATUSES: readonly TaskState[] = TASK_STATES;

/** A worker holds the lease: progress advances and the row is not deletable. */
export const TASK_ACTIVE_STATES: readonly TaskState[] = TAXONOMY_ACTIVE_STATES;

/** No worker will touch the row again without an explicit user action. */
export const TASK_TERMINAL_STATES: readonly TaskState[] = TAXONOMY_TERMINAL_STATES;

/** The server's `cancelTask` gate. */
export const TASK_CANCELLABLE_STATES: readonly TaskState[] = TAXONOMY_CANCELLABLE_STATES;

/** The server's `retryTask` gate — including the two parked-review states. */
export const TASK_RETRYABLE_STATES: readonly TaskState[] = TAXONOMY_RETRYABLE_STATES;

/** The server's `DELETE /api/tasks/:id` gate: deleting a live row orphans the run. */
export const TASK_DELETABLE_STATES: readonly TaskState[] = TAXONOMY_DELETABLE_STATES;

/**
 * The states the home dashboard counts as needing attention — the server's exact
 * group, not a web-side opinion. `cancelled` is absent (the user chose it) and so
 * is `awaiting_manual`; see the taxonomy's `TASK_TAB_OFF_ATTENTION`.
 */
export const TASK_ATTENTION_STATES: readonly TaskState[] = TAXONOMY_ATTENTION_STATES;

/**
 * Copy + tone per status — the taxonomy's `TASK_STATE_META`, spread into the
 * permissive `Record<string, …>` shape `labels.ts` indexes with a wire value.
 * The web tree holds no second key list, so a state can never render as a bare
 * token again.
 */
export const TASK_STATUS_META: Record<string, { label: string; tone?: string }> = {
  ...TASK_STATE_META,
};

export type TaskStatusBucket = TaskTab;

/**
 * Which task-center tab a state belongs to — the taxonomy's `TASK_TAB`, spread
 * into the permissive `Record<string, …>` shape callers index with a wire value.
 * Exactly one bucket per state; `queued` waits, so it never counts as 进行中.
 */
export const TASK_STATUS_BUCKET: Record<string, TaskStatusBucket> = { ...TASK_TAB };

/** Tab of a state, or `null` for a value this build does not know. */
export function taskStatusBucket(state: string): TaskStatusBucket | null {
  return Object.hasOwn(TASK_STATUS_BUCKET, state) ? TASK_STATUS_BUCKET[state] : null;
}

/**
 * Display rank of a state — the taxonomy's `taskStateSortRank` (`completed`
 * last, unknown states after all known ones). The list order itself is owned by
 * `shared/taxonomy.ts`; this is only the web-side entry point.
 */
export function taskStateSortRank(state: string): number {
  return taxonomyTaskStateSortRank(state);
}

export function isTaskActive(state: string): boolean {
  return taxonomyIsTaskActive(state);
}

export function isTaskTerminal(state: string): boolean {
  return taxonomyIsTaskTerminal(state);
}

export function isTaskCancellable(state: string): boolean {
  return can(state, 'cancel');
}

export function isTaskRetryable(state: string): boolean {
  return can(state, 'retry');
}

export function isTaskDeletable(state: string): boolean {
  return can(state, 'delete');
}

/** Does the dashboard's attention count include this state? */
export function isTaskAttention(state: string): boolean {
  return taxonomyIsTaskAttention(state);
}
