/**
 * Dev job status vocabulary — the web-side view of the taxonomy.
 *
 * Every value and group comes from `shared/taxonomy.ts` (the single owner);
 * `server/src/services/dev/types.ts` re-exports the same lists for the server
 * state machine, and `server/test/86-dev-status-vocabulary.test.ts` pins the web
 * view, the server view and `scripts/dev-finalizer.mjs` together.
 *
 * This module keeps what is genuinely web-side: the Chinese copy/tone table and
 * the names the dev pages import (`DEV_JOB_STATUSES`, `DELETE_BLOCKED_STATUSES`,
 * `isDevTerminal`, …).
 *
 * Plain TypeScript whose only import is the dependency-free taxonomy, so tooling
 * and tests can load it under Node's type stripping without pulling React in.
 */

import {
  DEV_JOB_ACTIVE_STATES as TAXONOMY_ACTIVE_STATUSES,
  DEV_JOB_DELETE_BLOCKED_STATES as TAXONOMY_DELETE_BLOCKED_STATUSES,
  DEV_JOB_STATE_META,
  DEV_JOB_STATES,
  DEV_JOB_TERMINAL_STATES as TAXONOMY_TERMINAL_STATUSES,
  canDevJob,
  isDevJobTerminal as taxonomyIsDevJobTerminal,
  type DevJobState,
} from '../../shared/taxonomy.ts';

/** Union derived from the taxonomy; `types.ts` re-exports it. */
export type { DevJobState };

/** The 25 dev job statuses, in declaration order. */
export const DEV_JOB_STATUSES: readonly DevJobState[] = DEV_JOB_STATES;

/** Legacy alias kept for the pages that import `DevJobStatus` from here. */
export type DevJobStatus = DevJobState;

/** Terminal states never transition again; live durations stop advancing. */
export const DEV_TERMINAL_STATUSES: readonly DevJobState[] = TAXONOMY_TERMINAL_STATUSES;

/** Active states still hold the group: cancelling is legal, a second job is not. */
export const DEV_ACTIVE_STATUSES: readonly DevJobState[] = TAXONOMY_ACTIVE_STATUSES;

/**
 * Statuses a web delete must never touch: a worker or finalizer still owns the
 * row, or a human must reconcile the live service first.
 */
export const DELETE_BLOCKED_STATUSES: readonly DevJobState[] = TAXONOMY_DELETE_BLOCKED_STATUSES;

/** Copy + tone per status — the taxonomy's `DEV_JOB_STATE_META`, one owner. */
export const DEV_JOB_STATUS_META: Record<string, { label: string; tone?: string }> = {
  ...DEV_JOB_STATE_META,
};

export function isDevTerminal(status: string): boolean {
  return taxonomyIsDevJobTerminal(status);
}

/** Capability gate for the web controls (`canDevJob(s, 'delete')` == not blocked). */
export function canDeleteDevJob(status: string): boolean {
  return canDevJob(status, 'delete');
}

/** Capability gate for the web cancel button (legal for every non-terminal row). */
export function canCancelDevJob(status: string): boolean {
  return canDevJob(status, 'cancel');
}
