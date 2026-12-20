/**
 * State taxonomies — the single owner of every state vocabulary in this repo.
 *
 * Three vocabularies were each restated in several files and had drifted:
 *
 * - **download task** (13 values): `server/src/services/task-queue.ts` owned the
 *   list, `shared/wire.ts` transcribed it into `WireTaskState`, and
 *   `web/src/taskStatus.ts` kept a third copy plus its own capability lists and
 *   task-center tab table. `server/test/91-task-status-vocabulary.test.ts` only
 *   compared the value *sets*, so the groups could (and did) disagree:
 *   `needs_review` counted as "needs attention" on the dashboard but sat in the
 *   失败 tab, and `awaiting_manual` had a tab of its own.
 * - **dev job** (25 values): `server/src/services/dev/types.ts` and
 *   `web/src/devStatus.ts`, pinned only by `server/test/86-dev-status-vocabulary`.
 * - **QQ command**: the producer (`server/src/services/qq/workflow.ts`) writes
 *   command states that no shared declaration knew about (`WireQqCommand.state`
 *   was plain `string`), so `web/src/pages/settings/QqCommandLog.tsx` guessed a
 *   table that both invented values the backend never writes and rendered every
 *   other value as a bare English token.
 *
 * This module now declares, once per vocabulary:
 *
 *   value list  →  derived union type  →  groups / capability predicates  →  copy
 *
 * Everything else (server state machine, wire contract, web task center) derives
 * from here and re-exports the old names, so call sites keep compiling while the
 * definition exists in exactly one place. `server/test/91`, `86` and the QQ
 * write-site gate (`server/test/122-qq-command-state-vocabulary.test.ts`) fail
 * when a producer stops agreeing with this file.
 *
 * Style: dependency-free (`as const` tuples, plain records, no imports), so Node
 * 24 strip-only TS loads it from `server/**`, tsc and Vite load it from
 * `web/src/**`, and Vite bundles it — no build step, no alias.
 */

/* ==================================================================== */
/* task states (download_tasks.state)                                    */
/* ==================================================================== */

/**
 * The 13 download-task states, in declaration order.
 *
 * Order is part of the value set: `routes/tasks.ts` renders the list in an error
 * message and `server/test/91` compares element-wise against the HEAD baseline.
 */
export const TASK_STATES = [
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

/** Union derived from `TASK_STATES` (the only place it is spelled out). */
export type TaskState = (typeof TASK_STATES)[number];

/**
 * States in which a task holds a lease and may be writing files.
 *
 * A worker currently owns the row: progress advances and the row is neither
 * deletable nor safe to yank.
 */
export const TASK_ACTIVE_STATES = ['downloading', 'verifying', 'archiving'] as const;

/**
 * States no worker moves again without an explicit user action: the row is
 * finished (`completed`), abandoned (`failed`/`cancelled`) or parked for a human
 * (`needs_review`/`awaiting_manual`).
 */
export const TASK_TERMINAL_STATES = [
  'completed',
  'failed',
  'cancelled',
  'needs_review',
  'awaiting_manual',
] as const;

/** Contract: users may only cancel queued/downloading/verifying tasks. */
export const TASK_CANCELLABLE_STATES = ['queued', 'downloading', 'verifying'] as const;

/**
 * States a user may retry from. `needs_review` is included so conflicts can be
 * resolved from the UI after the operator fixes the media volume.
 */
export const TASK_RETRYABLE_STATES = [
  'failed',
  'cancelled',
  'waiting_network',
  'waiting_storage',
  'waiting_auth',
  'needs_review',
  'awaiting_manual',
] as const;

/**
 * States whose row may be deleted (`DELETE /api/tasks/:id`). A live row is owned
 * by a worker (or waiting for one), so deleting it would orphan the run and its
 * staging bytes; deletion therefore requires exactly the terminal set — the same
 * list, not a second one.
 */
export const TASK_DELETABLE_STATES = TASK_TERMINAL_STATES;

/**
 * States the dashboard lists under "needs attention": a failure, a parked
 * review, or a wait for an external condition (network/storage/auth/backoff).
 *
 * This is `GET /api/home/summary.needsAttention` and it is the **only**
 * attention definition in the repo. It is deliberately not the same question as
 * the task-center tabs (`TASK_TAB`): a tab answers "which pile is this row in"
 * and must be exclusive, while attention answers "should the dashboard nag about
 * it" and is a cross-cutting subset. See `TASK_TAB_OFF_ATTENTION` for the two
 * places where the answers legitimately differ.
 */
export const TASK_ATTENTION_STATES = [
  'failed',
  'needs_review',
  'waiting_network',
  'waiting_storage',
  'waiting_auth',
  'retry_scheduled',
] as const;

const TASK_ACTIVE_LOOKUP: ReadonlySet<string> = new Set(TASK_ACTIVE_STATES);
const TASK_TERMINAL_LOOKUP: ReadonlySet<string> = new Set(TASK_TERMINAL_STATES);
const TASK_CANCELLABLE_LOOKUP: ReadonlySet<string> = new Set(TASK_CANCELLABLE_STATES);
const TASK_RETRYABLE_LOOKUP: ReadonlySet<string> = new Set(TASK_RETRYABLE_STATES);
const TASK_DELETABLE_LOOKUP: ReadonlySet<string> = new Set(TASK_DELETABLE_STATES);
const TASK_ATTENTION_LOOKUP: ReadonlySet<string> = new Set(TASK_ATTENTION_STATES);

/**
 * States the queue/worker side still considers "going on": the complement of
 * `TASK_TERMINAL_STATES`. This is the one vocabulary for "is something already
 * under way?" — the QQ live counts, the progress notifier, the resume guard and
 * every other read used to restate the same eight states.
 *
 * A terminal row is deliberately absent: `completed` is done, `failed` /
 * `cancelled` / `needs_review` / `awaiting_manual` wait for the automatic or
 * explicit retry policy instead of a worker.
 */
export const TASK_IN_FLIGHT_STATES: readonly TaskState[] = TASK_STATES.filter(
  (state) => !TASK_TERMINAL_LOOKUP.has(state),
);

/**
 * In-flight states that have not started yet (no worker holds a lease), i.e.
 * `TASK_IN_FLIGHT_STATES` minus `TASK_ACTIVE_STATES`. Cancelling an aired-boundary
 * violation is only legal here: a running download must never be yanked.
 */
export const TASK_UNSTARTED_STATES: readonly TaskState[] = TASK_IN_FLIGHT_STATES.filter(
  (state) => !TASK_ACTIVE_LOOKUP.has(state),
);

/**
 * The states one archive attempt may report back (`services/archive.ts`
 * `ArchiveOutcome.kind`, consumed by `download.applyArchiveOutcome`). The verdict
 * is written onto the task row, so every member is a task state; naming the
 * subset here is what keeps the archiver from inventing a value the task machine
 * would refuse. `cancelled` = the task was cancelled while archiving.
 */
export const TASK_ARCHIVE_OUTCOMES = [
  'completed',
  'waiting_storage',
  'needs_review',
  'retry_scheduled',
  'cancelled',
] as const;

/**
 * The states the QQ progress notifier reports as a milestone
 * (`services/qq/progress.ts` `Milestone`, one message per 完成/失败/待核对 unit).
 *
 * A milestone is a *push* decision, not a task question: it names the three
 * states a user is told about, so the notifier cannot invent a fourth wording.
 */
export const TASK_MILESTONE_STATES = ['completed', 'failed', 'needs_review'] as const;

/**
 * Every task group under one name, so "what does the vocabulary group?" is one
 * table instead of a convention: `active`/`terminal` are membership questions,
 * `archiveOutcome`/`milestone` are the writer-side subsets, the rest are the
 * capability and attention answers.
 */
export const TASK_GROUPS = {
  active: TASK_ACTIVE_STATES,
  terminal: TASK_TERMINAL_STATES,
  cancellable: TASK_CANCELLABLE_STATES,
  retryable: TASK_RETRYABLE_STATES,
  deletable: TASK_DELETABLE_STATES,
  attention: TASK_ATTENTION_STATES,
  archiveOutcome: TASK_ARCHIVE_OUTCOMES,
  milestone: TASK_MILESTONE_STATES,
} as const;

export type TaskGroup = keyof typeof TASK_GROUPS;

/* ------------------------------------------------------- capability gates */

/**
 * The user-facing capability questions a task row can be asked. They are the
 * single entry point for "can this be cancelled / retried / deleted?" — the
 * server routes, the workers and the web task center all answer through `can`
 * instead of restating a state list (six `isXxx` predicates grew out of exactly
 * that duplication and two of them had already been wired to stale lists).
 */
export const TASK_CAPABILITIES = ['cancel', 'retry', 'delete'] as const;

export type TaskCapability = (typeof TASK_CAPABILITIES)[number];

/**
 * `can('queued', 'cancel')` → true. The gate itself, defined once.
 *
 * `cancel`/`retry`/`delete` are exactly the three gates the task API exposes;
 * "is it running", "is it finished" and "does the dashboard count it" are
 * membership questions answered by `TASK_ACTIVE_STATES` /
 * `TASK_TERMINAL_STATES` / `TASK_ATTENTION_STATES`.
 */
export function can(state: string, capability: TaskCapability): boolean {
  switch (capability) {
    case 'cancel':
      return TASK_CANCELLABLE_LOOKUP.has(state);
    case 'retry':
      return TASK_RETRYABLE_LOOKUP.has(state);
    case 'delete':
      return TASK_DELETABLE_LOOKUP.has(state);
  }
}

/** Unknown values stay callable: an unrecognised state is never "active". */
export function isTaskActive(state: string): boolean {
  return TASK_ACTIVE_LOOKUP.has(state);
}

/** No worker will touch this row again without an explicit user action. */
export function isTaskTerminal(state: string): boolean {
  return TASK_TERMINAL_LOOKUP.has(state);
}

/** The queue/worker side still has work for this state (`!isTaskTerminal`). */
export function isTaskInFlight(state: string): boolean {
  return !TASK_TERMINAL_LOOKUP.has(state);
}

/** Does the dashboard's attention count include this state? */
export function isTaskAttention(state: string): boolean {
  return TASK_ATTENTION_LOOKUP.has(state);
}

export function isTaskState(value: unknown): value is TaskState {
  return typeof value === 'string' && (TASK_STATES as readonly string[]).includes(value);
}

/* --------------------------------------------------- task-center tab view */

/**
 * Task-center tabs, in rendering order. This is an **exact partition** of
 * `TASK_STATES` (each state lands in exactly one tab), which is where it differs
 * from the cross-cutting groups above.
 */
export const TASK_TABS = ['active', 'waiting', 'error', 'manual', 'completed'] as const;

export type TaskTab = (typeof TASK_TABS)[number];

/**
 * Which task-center tab a state belongs to. Exactly one bucket per state.
 *
 * `queued` waits (no worker has claimed it yet and no bytes are moving), so it
 * never counts towards 进行中.
 */
export const TASK_TAB: Readonly<Record<TaskState, TaskTab>> = {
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

/**
 * States the 失败/待人工 tabs render although `TASK_ATTENTION_STATES` does not
 * count them. Named here, once, so "the tab and the dashboard disagree" is a
 * declared decision instead of two hand-written tables drifting apart:
 *
 * - `cancelled` — the user's own decision; nothing is wrong, so the dashboard
 *   must not nag, but the task center still shows it under 失败 because no work
 *   will resume.
 * - `awaiting_manual` — the retry budget is exhausted and a human must act. The
 *   tab says so; the dashboard count does not include it (open point recorded by
 *   slice S8: adding it would change `home/summary.needsAttention`, so the
 *   behaviour stays as shipped until the Lead decides).
 *
 * Anything else in the 失败/待人工 tabs must also be in `TASK_ATTENTION_STATES`
 * (`server/test/91` asserts exactly that).
 */
export const TASK_TAB_OFF_ATTENTION = ['cancelled', 'awaiting_manual'] as const;

/** Task-center tab of a state; `null` for values this taxonomy does not know. */
export function taskTabOf(state: string): TaskTab | null {
  return isTaskState(state) ? TASK_TAB[state] : null;
}

/**
 * Chinese copy + tone per task state — declared here, with the values, so the web
 * task center owns no second key list and a state added to `TASK_STATES` stops
 * `tsc` until its copy exists (`Record<TaskState, …>` is exhaustive).
 *
 * Tones are the web tone vocabulary (`web/src/labels.ts`); they stay plain
 * strings so this module keeps zero imports.
 */
export const TASK_STATE_META: Readonly<Record<TaskState, { label: string; tone: string }>> = {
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

/* --------------------------------------------------- task-list ordering */

/**
 * Display order of task states, owned once for the web task center
 * (`web/src/task-list.ts` group sort) and the server `GET /api/tasks` rank
 * (`services/task-queue.ts` SQL CASE).
 *
 * 进行中 → 排队/等待 → 失败/核对 → 待人工 → 已取消 → 已完成. `completed` is last
 * on purpose: a finished row falls to the bottom of its drama's card no matter
 * how recently it updated, how new its id is or how high its priority is.
 * Priority and update time only order tasks within the same state.
 *
 * Must be a permutation of `TASK_STATES` (every state exactly once);
 * `server/test/91-task-status-vocabulary.test.ts` pins that coverage, so
 * adding a state to `TASK_STATES` fails until its place here is chosen.
 */
export const TASK_STATE_SORT_ORDER = [
  'downloading',
  'verifying',
  'archiving',
  'queued',
  'retry_scheduled',
  'waiting_network',
  'waiting_storage',
  'waiting_auth',
  'failed',
  'needs_review',
  'awaiting_manual',
  'cancelled',
  'completed',
] as const satisfies readonly TaskState[];

const TASK_STATE_SORT_RANK: ReadonlyMap<string, number> = new Map(
  TASK_STATE_SORT_ORDER.map((state, rank) => [state, rank] as const),
);

/**
 * Rank of a state in `TASK_STATE_SORT_ORDER` (lower sorts first). Unknown
 * states rank after every known state (`TASK_STATE_SORT_ORDER.length`), the
 * same bucket the server SQL `ELSE` uses.
 */
export function taskStateSortRank(state: string): number {
  return TASK_STATE_SORT_RANK.get(state) ?? TASK_STATE_SORT_ORDER.length;
}

/* ==================================================================== */
/* dev job states (dev_jobs.status)                                     */
/* ==================================================================== */

/**
 * The 25 dev-job states (`docs/implementation/qq-dev-agent-plan.md` §2), in
 * declaration order.
 */
export const DEV_JOB_STATES = [
  'received',
  'clarifying',
  'queued',
  'provisioning',
  'running',
  'testing',
  'merging',
  'restarting',
  'verifying',
  'pushing',
  'succeeded',
  /** Slice 3A: live deploy ok but `push origin main` failed (manual retry). */
  'push_failed',
  /** Slice 3A: deploy failed and there is no restorable rollback. */
  'deploy_failed',
  'branch_ready',
  'blocked',
  'superseded',
  'cancelled',
  'timed_out',
  'failed',
  'paused',
  'rolling_back',
  'rolled_back',
  'rollback_failed',
  'interrupted',
  /** Slice 3A: finalizer died mid-deploy; live state must be re-verified. */
  'deploy_interrupted',
] as const;

/** Union derived from `DEV_JOB_STATES`. */
export type DevJobState = (typeof DEV_JOB_STATES)[number];

/** Terminal states never transition again: live durations stop advancing. */
export const DEV_JOB_TERMINAL_STATES = [
  'succeeded',
  'push_failed',
  'deploy_failed',
  'branch_ready',
  'blocked',
  'superseded',
  'cancelled',
  'timed_out',
  'failed',
  'paused',
  'rolled_back',
  'rollback_failed',
] as const;

/** Active states still hold the group: cancelling is legal, a second job is not. */
export const DEV_JOB_ACTIVE_STATES = [
  'received',
  'clarifying',
  'queued',
  'provisioning',
  'running',
  'testing',
  'merging',
  'restarting',
  'verifying',
  'pushing',
  'rolling_back',
  'interrupted',
  'deploy_interrupted',
] as const;

/**
 * Slice 3B1 G1: an unfinished auto-deploy blocks every new dev brief. These
 * states mean the previous run left the live service or `main` in a state a
 * human must resolve before another job may start.
 */
export const DEV_JOB_BLOCKING_STATES = [
  'push_failed',
  'rollback_failed',
  'deploy_interrupted',
] as const;

/**
 * Statuses a web delete must never touch: a worker or finalizer still owns the
 * row, or a human must reconcile the live service first.
 */
export const DEV_JOB_DELETE_BLOCKED_STATES = [
  'provisioning',
  'running',
  'testing',
  'merging',
  'restarting',
  'verifying',
  'pushing',
  'rolling_back',
  'push_failed',
  'rollback_failed',
  'deploy_interrupted',
] as const;

/**
 * Terminal states that get their own owner notice (`dev/notify.ts`
 * `DevTerminalNotice`, `devTerminalMessage`). Every other terminal state is
 * reported as `failed` — that mapping stays in `dev/jobs.ts` (`NOTICE_BY_STATUS`);
 * this group is only the set of notice kinds, so a new notice cannot appear
 * without the copy living next to the vocabulary.
 */
export const DEV_JOB_NOTICE_STATES = [
  'branch_ready',
  'blocked',
  'failed',
  'paused',
  'timed_out',
] as const;

/**
 * States any non-terminal dev job may be moved into by an external stop signal
 * (plan §2: `any -> blocked | superseded | cancelled | timed_out | failed`).
 *
 * `services/dev/types.ts` encodes the whole state machine as an edge table; only
 * this shared "abort edge" set is a group, so the table and the vocabulary cannot
 * disagree about which statuses may end a run early.
 */
export const DEV_JOB_ABORT_STATES = [
  'blocked',
  'superseded',
  'cancelled',
  'timed_out',
  'failed',
] as const;

const DEV_TERMINAL_LOOKUP: ReadonlySet<string> = new Set(DEV_JOB_TERMINAL_STATES);
const DEV_DELETE_BLOCKED_LOOKUP: ReadonlySet<string> = new Set(DEV_JOB_DELETE_BLOCKED_STATES);

/** Capability questions a dev-job row can be asked. */
export const DEV_JOB_CAPABILITIES = ['cancel', 'delete'] as const;

export type DevJobCapability = (typeof DEV_JOB_CAPABILITIES)[number];

/**
 * `canDevJob('running', 'cancel')` → true. `cancel` is legal exactly for the
 * non-terminal states (`dev/jobs.ts` `cancelJob` gate); `delete` is the web
 * control-plane gate.
 */
export function canDevJob(status: string, capability: DevJobCapability): boolean {
  switch (capability) {
    case 'cancel':
      return !DEV_TERMINAL_LOOKUP.has(status);
    case 'delete':
      return !DEV_DELETE_BLOCKED_LOOKUP.has(status);
  }
}

export function isDevJobTerminal(status: string): boolean {
  return DEV_TERMINAL_LOOKUP.has(status);
}

/**
 * Every dev-job group under one name (see `TASK_GROUPS` for the same idea).
 */
export const DEV_JOB_GROUPS = {
  terminal: DEV_JOB_TERMINAL_STATES,
  active: DEV_JOB_ACTIVE_STATES,
  blocking: DEV_JOB_BLOCKING_STATES,
  deleteBlocked: DEV_JOB_DELETE_BLOCKED_STATES,
  notice: DEV_JOB_NOTICE_STATES,
  abort: DEV_JOB_ABORT_STATES,
} as const;

export type DevJobGroup = keyof typeof DEV_JOB_GROUPS;

export function isDevJobState(value: unknown): value is DevJobState {
  return typeof value === 'string' && (DEV_JOB_STATES as readonly string[]).includes(value);
}

/**
 * Chinese copy + tone per dev job status. Where the two former tables disagreed
 * the more accurate wording won: `clarifying` is 澄清中 (the job is waiting),
 * `queued` stays 待运行 (matches the list filter), `running` stays 运行中, and
 * `succeeded` is 已上线 (the job only succeeds after deploy + push).
 */
export const DEV_JOB_STATE_META: Readonly<Record<DevJobState, { label: string; tone: string }>> = {
  received: { label: '已收到', tone: 'blue' },
  clarifying: { label: '澄清中', tone: 'orange' },
  queued: { label: '待运行', tone: 'blue' },
  provisioning: { label: '准备中', tone: 'blue' },
  running: { label: '运行中', tone: 'blue' },
  testing: { label: '验收中', tone: 'blue' },
  merging: { label: '合并中', tone: 'orange' },
  restarting: { label: '重启中', tone: 'orange' },
  verifying: { label: '校验中', tone: 'orange' },
  pushing: { label: '推送中', tone: 'orange' },
  succeeded: { label: '已上线', tone: 'green' },
  push_failed: { label: '推送失败', tone: 'red' },
  deploy_failed: { label: '部署失败', tone: 'red' },
  branch_ready: { label: '分支就绪', tone: 'green' },
  blocked: { label: '已阻塞', tone: 'orange' },
  superseded: { label: '已过期', tone: 'gray' },
  cancelled: { label: '已取消', tone: 'gray' },
  timed_out: { label: '已超时', tone: 'orange' },
  failed: { label: '失败', tone: 'red' },
  paused: { label: '已暂停', tone: 'orange' },
  rolling_back: { label: '回滚中', tone: 'orange' },
  rolled_back: { label: '已回滚', tone: 'orange' },
  rollback_failed: { label: '回滚失败', tone: 'red' },
  interrupted: { label: '已中断', tone: 'orange' },
  deploy_interrupted: { label: '部署中断', tone: 'red' },
};

/* ==================================================================== */
/* QQ command states (qq_commands.state)                                */
/* ==================================================================== */

/**
 * Every value `services/qq/**` writes into `qq_commands.state`, plus the values
 * older rows may still carry.
 *
 * The write sites are not transcribed by hand: the gate test re-derives them and
 * fails when this list stops covering them. Commands:
 *
 *   grep -rhoP "state: '\K[a-z_]+(?=')" \
 *     $(grep -rl "updateCommand" server/src/services/qq/*.ts) | sort -u
 *   grep -n "'received'" server/src/services/qq/workflow.ts   # INSERT default
 *
 * The first command currently yields the 20 values written through
 * `updateCommand`; the 21st, `received`, is the `INSERT INTO qq_commands`
 * default. `awaiting_source_choice` is legacy (see below).
 */
export const QQ_COMMAND_STATES = [
  /** Inserted, nothing parsed yet. */
  'received',
  'processing',
  'resolving',
  /** Waiting for the user to answer a choice / size-floor question. */
  'awaiting_choice',
  'awaiting_size_accept',
  'querying',
  'done',
  'chosen',
  'declined',
  'invalid_args',
  'invalid_choice',
  'stale_choice',
  'nothing_pending',
  'no_source',
  'no_match',
  'scan_failed',
  'error',
  'rate_limited',
  'rejected',
  'unsupported',
  'ignored_group',
  /** Legacy: still read by `findPendingChoice`, no longer written. */
  'awaiting_source_choice',
] as const;

/** Union derived from `QQ_COMMAND_STATES`. */
export type QqCommandState = (typeof QQ_COMMAND_STATES)[number];

/**
 * Values only older rows carry: `workflow.ts`'s pending lookups still accept
 * them, no write site produces them.
 *
 *   grep -rn "awaiting_source_choice" server/src/services/qq/workflow.ts
 */
export const QQ_COMMAND_LEGACY_STATES = ['awaiting_source_choice'] as const;

/**
 * The command is still doing something (or is waiting for the user): no later
 * state write is scheduled and the reply has not been finalised.
 */
export const QQ_COMMAND_IN_PROGRESS_STATES = [
  'received',
  'processing',
  'resolving',
  'awaiting_choice',
  'awaiting_source_choice',
  'awaiting_size_accept',
  'querying',
] as const;

/** No further state write happens without a new command. */
export const QQ_COMMAND_TERMINAL_STATES = [
  'done',
  'chosen',
  'declined',
  'invalid_args',
  'invalid_choice',
  'stale_choice',
  'nothing_pending',
  'no_source',
  'no_match',
  'scan_failed',
  'error',
  'rate_limited',
  'rejected',
  'unsupported',
  'ignored_group',
] as const;

/**
 * States that mean "the command did not do what was asked, **but the user still
 * received an ordinary reply**": the audit row must not be read as success just
 * because a reply went out. `rate_limited` belongs here because the reply is a
 * normal 请稍候 message while nothing was executed.
 */
export const QQ_COMMAND_FAILURE_STATES = [
  'error',
  'no_match',
  'no_source',
  'scan_failed',
  'rate_limited',
] as const;

/**
 * Every QQ command group under one name. `legacy` is the read-only subset: its
 * members still exist in old rows but have no write site any more.
 */
export const QQ_COMMAND_GROUPS = {
  inProgress: QQ_COMMAND_IN_PROGRESS_STATES,
  terminal: QQ_COMMAND_TERMINAL_STATES,
  failure: QQ_COMMAND_FAILURE_STATES,
  legacy: QQ_COMMAND_LEGACY_STATES,
} as const;

export type QqCommandGroup = keyof typeof QQ_COMMAND_GROUPS;

const QQ_COMMAND_IN_PROGRESS_LOOKUP: ReadonlySet<string> = new Set(
  QQ_COMMAND_IN_PROGRESS_STATES,
);
const QQ_COMMAND_FAILURE_LOOKUP: ReadonlySet<string> = new Set(QQ_COMMAND_FAILURE_STATES);

export function isQqCommandState(value: unknown): value is QqCommandState {
  return typeof value === 'string' && (QQ_COMMAND_STATES as readonly string[]).includes(value);
}

export function isQqCommandInProgress(state: string): boolean {
  return QQ_COMMAND_IN_PROGRESS_LOOKUP.has(state);
}

/** Did the command fail while answering normally? (see the group comment) */
export function isQqCommandFailure(state: string): boolean {
  return QQ_COMMAND_FAILURE_LOOKUP.has(state);
}

/**
 * Chinese copy + tone per command state — the whole reason the web log no longer
 * renders `no_match` at the operator.
 *
 * Tones are the web tone vocabulary from `web/src/labels.ts` (`blue` / `green` /
 * `orange` / `red` / `gray`); they stay plain strings here so this module keeps
 * zero imports.
 */
export const QQ_COMMAND_STATE_META: Readonly<Record<QqCommandState, { label: string; tone: string }>> =
  {
    received: { label: '已收到', tone: 'blue' },
    processing: { label: '处理中', tone: 'blue' },
    resolving: { label: '匹配中', tone: 'blue' },
    awaiting_choice: { label: '待选择', tone: 'orange' },
    awaiting_source_choice: { label: '待选择来源', tone: 'orange' },
    awaiting_size_accept: { label: '待确认体积', tone: 'orange' },
    querying: { label: '查询中', tone: 'blue' },
    done: { label: '已完成', tone: 'green' },
    chosen: { label: '已选择', tone: 'green' },
    declined: { label: '已放弃', tone: 'gray' },
    invalid_args: { label: '参数不全', tone: 'orange' },
    invalid_choice: { label: '选择无效', tone: 'orange' },
    stale_choice: { label: '选择已过期', tone: 'orange' },
    nothing_pending: { label: '没有待选内容', tone: 'gray' },
    no_source: { label: '未找到来源', tone: 'orange' },
    no_match: { label: '未找到匹配', tone: 'orange' },
    scan_failed: { label: '扫描失败', tone: 'red' },
    error: { label: '处理异常', tone: 'red' },
    rate_limited: { label: '已限流', tone: 'orange' },
    rejected: { label: '已拒绝', tone: 'gray' },
    unsupported: { label: '不支持', tone: 'gray' },
    ignored_group: { label: '群未启用', tone: 'gray' },
  };

/**
 * Copy + tone for any stored value, including values this taxonomy does not
 * know (rows written by an older build, or by a branch that has not landed yet).
 *
 * Unknown values get a Chinese label — the log must never show a bare English
 * token — while the caller keeps the raw value for tooltips/diagnostics.
 */
export function qqCommandStateMeta(state?: string | null): { label: string; tone: string } {
  if (!state) return { label: '未知', tone: 'gray' };
  if (isQqCommandState(state)) return QQ_COMMAND_STATE_META[state];
  return { label: '未识别状态', tone: 'gray' };
}

/**
 * The `qq_commands.pending_kind` discriminator (`services/qq/pending.ts`,
 * migration 021): which pending question, if any, the command is holding.
 *
 *   grep -rhoE "'(drama|source|size_accept)'" \
 *     server/src/services/qq/pending.ts | sort -u
 *
 * (`ChoiceArgs.kind` is the `'drama' | 'source'` pair, `SizeAcceptArgs.kind` is
 * `'size_accept'`; the gate test re-derives the `kind:` literals of that file.)
 */
export const QQ_PENDING_KINDS = ['drama', 'source', 'size_accept'] as const;

export type QqPendingKind = (typeof QQ_PENDING_KINDS)[number];

/* ==================================================================== */
/* candidate verdicts (candidates.verdict)                              */
/* ==================================================================== */

/**
 * The matcher's outcome for one candidate — the fourth state vocabulary, owned
 * here so the matcher (`services/matcher.ts` `Verdict`), the wire contract
 * (`WireCandidate.verdict`), the catalog filter and the web copy all read the
 * same three values.
 *
 * `excluded` means "matched the text but is not usable" (size floor, wrong
 * quality, …); `needs_review` means the matcher declined to decide.
 *
 * Note: `rejected` is **not** a verdict — it is a `candidates.review_state` value.
 * `catalog.rejectCandidate` only moves the review state (the matcher's verdict
 * stays as it was) and `task-queue` writes `excluded` when the size floor skips a
 * file, so nothing ever stores `verdict = 'rejected'`. The `?verdict=` filter
 * accepts exactly this list: `?verdict=rejected` is rejected by `oneOf` with the
 * usual 400 `bad_request` instead of silently matching nothing.
 */
export const CANDIDATE_VERDICTS = ['matched', 'needs_review', 'excluded'] as const;

/** Union derived from `CANDIDATE_VERDICTS`. */
export type CandidateVerdict = (typeof CANDIDATE_VERDICTS)[number];

export function isCandidateVerdict(value: unknown): value is CandidateVerdict {
  return typeof value === 'string' && (CANDIDATE_VERDICTS as readonly string[]).includes(value);
}
