/**
 * Dev agent domain types and the only legal job-state transitions
 * (docs/implementation/qq-dev-agent-plan.md §2).
 *
 * Slice 1 owns intake/clarification/queueing only. Slice 2A adds the injectable
 * executor: `testing -> branch_ready` is its Phase A terminal state (a branch
 * was pushed, nothing merged). Every timing field is an ISO 8601 UTC string,
 * matching the rest of the codebase.
 *
 * The wire shapes are declared once in `shared/wire.ts`; the web tree re-uses
 * them. The status vocabulary itself is declared once in `shared/taxonomy.ts`
 * and re-exported below, so this module only owns the transition table.
 */

import type {
  WireDevBrief,
  WireDevJob,
  WireDevJobEvent,
  WireDevJobQuestion,
  WireDevJobStatus,
} from '../../../../shared/wire.ts';
import {
  DEV_JOB_ABORT_STATES as TAXONOMY_ABORT_STATUSES,
  DEV_JOB_ACTIVE_STATES as TAXONOMY_ACTIVE_STATUSES,
  DEV_JOB_BLOCKING_STATES as TAXONOMY_BLOCKING_STATUSES,
  DEV_JOB_STATES as TAXONOMY_JOB_STATES,
  DEV_JOB_TERMINAL_STATES as TAXONOMY_TERMINAL_STATUSES,
  canDevJob,
  isDevJobState as taxonomyIsDevJobState,
  type DevJobState as TaxonomyDevJobState,
} from '../../../../shared/taxonomy.ts';

/**
 * The 25 dev job statuses. `shared/taxonomy.ts` owns the list, the terminal /
 * active / blocking groups and the capability gates; this module keeps the
 * server-side state machine (transitions) and the names callers already import.
 */
export const DEV_JOB_STATUSES = TAXONOMY_JOB_STATES;

export type DevJobStatus = TaxonomyDevJobState;

/* Both sides now derive from the taxonomy, so these two are `never`; the pin
   stays as a compile-time tripwire in case a producer reintroduces its own list. */
type DevJobStatusOnlyInServer = Exclude<DevJobStatus, WireDevJobStatus>;
type DevJobStatusOnlyInWire = Exclude<WireDevJobStatus, DevJobStatus>;
const _devJobStatusOnlyInServer: DevJobStatusOnlyInServer[] = [];
const _devJobStatusOnlyInWire: DevJobStatusOnlyInWire[] = [];
void _devJobStatusOnlyInServer;
void _devJobStatusOnlyInWire;

export function isDevJobStatus(value: unknown): value is DevJobStatus {
  return taxonomyIsDevJobState(value);
}

/** Terminal states never transition again (a new job is required instead). */
export const DEV_TERMINAL_STATUSES: readonly DevJobStatus[] = TAXONOMY_TERMINAL_STATUSES;

/**
 * Slice 3B1 G1: an unfinished auto-deploy blocks every new dev brief. These
 * states mean the previous run left the live service or `main` in a state a
 * human must resolve before another job may start.
 */
export const DEV_BLOCKING_STATUSES: readonly DevJobStatus[] = TAXONOMY_BLOCKING_STATUSES;

/** Active states block a second job in the same group (plan §4 G1). */
export const DEV_ACTIVE_STATUSES: readonly DevJobStatus[] = TAXONOMY_ACTIVE_STATUSES;

/**
 * Abort states reachable from every non-terminal state (plan: `any -> …`).
 * Derived from `DEV_JOB_ABORT_STATES` — the group and this table used to state
 * the same five statuses twice.
 */
const ABORTS: readonly DevJobStatus[] = TAXONOMY_ABORT_STATUSES;

/** Adds the shared abort edges to one state's own transitions. */
function withAborts(next: readonly DevJobStatus[]): readonly DevJobStatus[] {
  return [...next, ...ABORTS];
}

/**
 * The explicit state machine from plan §2. `any -> blocked | superseded |
 * cancelled | timed_out | failed` is encoded on every non-terminal state;
 * terminal rows are immutable.
 *
 * Why the table stays explicit instead of being derived from the taxonomy: a
 * group answers "is this status a member?" but the plan's content is the *edges*
 * per source state (`pushing -> succeeded | push_failed`, `paused -> clarifying |
 * queued`, `rolling_back -> …` with no abort edge, empty rows for terminal
 * states). Enumerating 25 edge lists in the taxonomy would move the state machine
 * into the value vocabulary and gain nothing; only the shared abort set is a
 * group, and it is derived above. `test/86` fails if `DEV_JOB_ABORT_STATES` is
 * restated anywhere else.
 */
export const DEV_JOB_TRANSITIONS: Record<DevJobStatus, readonly DevJobStatus[]> = {
  received: withAborts(['clarifying', 'queued', 'paused']),
  clarifying: withAborts(['queued', 'paused']),
  queued: withAborts(['provisioning', 'interrupted']),
  provisioning: withAborts(['running', 'interrupted']),
  running: withAborts(['testing', 'interrupted']),
  testing: withAborts(['branch_ready', 'merging', 'interrupted']),
  merging: withAborts(['restarting', 'rolling_back', 'interrupted', 'deploy_interrupted']),
  restarting: withAborts([
    'verifying',
    'rolling_back',
    'interrupted',
    'deploy_interrupted',
    'deploy_failed',
  ]),
  verifying: withAborts([
    'pushing',
    'rolling_back',
    'interrupted',
    'deploy_interrupted',
    'deploy_failed',
  ]),
  pushing: withAborts(['succeeded', 'push_failed', 'interrupted', 'deploy_interrupted']),
  rolling_back: ['rolled_back', 'rollback_failed', 'deploy_failed', 'deploy_interrupted'],
  interrupted: ['queued', 'failed'],
  // A finalizer killed mid-flight leaves this recoverable state: the next run
  // re-verifies health and either continues or rolls back. It is not terminal.
  deploy_interrupted: withAborts(['verifying', 'rolling_back']),
  push_failed: [],
  deploy_failed: [],
  succeeded: [],
  branch_ready: [],
  blocked: [],
  superseded: [],
  cancelled: [],
  timed_out: [],
  failed: [],
  // Deliberate recovery path: a paused job (analysis failure / clarify timeout)
  // may be re-analyzed with `/dev 重试` and re-enter clarification or the queue.
  paused: ['clarifying', 'queued'],
  rolled_back: [],
  rollback_failed: [],
};

/** Declared once in the taxonomy: terminal and cancel-legal are complements. */
export function isDevJobTerminal(status: DevJobStatus): boolean {
  return !canDevJob(status, 'cancel');
}

/** True only for transitions explicitly listed in the plan. */
export function canTransitionDevJob(from: DevJobStatus, to: DevJobStatus): boolean {
  if (from === to) return false;
  return DEV_JOB_TRANSITIONS[from].includes(to);
}

/** Structured brief of a dev job; declared on the wire so web re-uses it. */
export type DevBrief = WireDevBrief;

/**
 * Strict shape returned by the brief-analysis LLM. `brief` may be partial when
 * `clear` is false; it must be complete to enqueue a job.
 */
export interface DevClarifyAnalysis {
  clear: boolean;
  missing: string[];
  questions: string[];
  brief: DevBrief;
  risk: string;
}

/** One clarification question; wire shape shared with the web tree. */
export type DevJobQuestion = WireDevJobQuestion;

/** One timeline event; wire shape shared with the web tree. */
export type DevJobEvent = WireDevJobEvent;

/** Wire shape (camelCase) returned by the read-only API. */
export type DevJob = WireDevJob;

export interface DevJobRow {
  id: number;
  group_openid: string;
  requester_openid: string;
  requester_role: string;
  source_message_id: string;
  command_id: number | null;
  title: string;
  request_text: string;
  brief_json: string | null;
  risk: string | null;
  status: string;
  clarify_round: number;
  clarify_expires_at: string | null;
  branch: string | null;
  worktree_path: string | null;
  base_sha: string | null;
  head_sha: string | null;
  prev_main_sha: string | null;
  merge_sha: string | null;
  opencode_session_id: string | null;
  opencode_pid: number | null;
  attempt: number;
  lease_owner: string | null;
  lease_expires_at: string | null;
  heartbeat_at: string | null;
  deadline_at: string | null;
  verify_level: string | null;
  log_path: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}
