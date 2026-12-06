/**
 * QQ command lifecycle (GLOSSARY: **command** — one group @-message, the unit of
 * idempotency and audit).
 *
 * This module is the only owner of the `qq_commands` row's life:
 *  - the stored state vocabulary it may write (`shared/taxonomy.ts` declares the
 *    values; the three tables below are the only write sites of them, so a
 *    caller names a *reason*, never a state);
 *  - the question window and "which question is open for this group" — the read
 *    side is one function (`commandState`) instead of one query per predicate;
 *  - `qq_command_tasks` ordering, written in the same transaction as the row;
 *  - the pending question's atomic write (scalars + child rows + state).
 *
 * Write: `beginCommand` (insert-or-get, idempotent per `(provider, message_id)`),
 *        `answer` (one outcome → one atomic write).
 * Read:  `commandState` (a row by id, or the group's size question / choice /
 *        last finished drama).
 *
 * Ordering constraint: `answer` is called from inside the per-group serial queue
 * (`workflow.ts`), so two answers for one command never race. Pending question
 * scalars, child rows, state and task ids must land in ONE transaction — a
 * half-written question would be answerable with the wrong state.
 */

import { isQqCommandInProgress, type QqCommandState } from '../../../../shared/taxonomy.ts';
import { get, getDb, run, transaction } from '../../db/index.ts';
import { nowIso } from '../../lib/util.ts';
import type { QqIntent } from './llm.ts';
import { loadPendingQuestion, savePendingQuestion, type PendingQuestion } from './pending.ts';
import type { QqIncomingMessage } from './transport.ts';

export interface QqCommandRow {
  id: number;
  provider: string;
  group_openid: string;
  message_id: string;
  member_openid: string | null;
  member_role: string | null;
  raw_text: string;
  command: string | null;
  /**
   * Answer bookkeeping of a pending question (migration 021). The question
   * payload itself is owned by `services/qq/pending.ts`; reply facts are
   * audited in `args_json`, which no longer carries pending state.
   */
  pending_action: string | null;
  state: string;
  drama_id: number | null;
  subscription_id: number | null;
  error: string | null;
  reply_count: number;
  /** Typed LLM intent audit (migration 018); `intent_source` is authoritative. */
  intent_source: string | null;
  intent_kind: string | null;
  intent_title: string | null;
  intent_choice_index: number | null;
  intent_reason: string | null;
  intent_model: string | null;
  intent_latency_ms: number | null;
  intent_error: string | null;
  /** Package 3: exactly-one final reply bookkeeping (migration 012). */
  final_reply_sent: number;
  final_reply_text: string | null;
  final_reply_state: string;
  final_reply_attempts: number;
  final_reply_error: string | null;
  final_reply_at: string | null;
  final_reply_next_at: string | null;
  created_at: string;
  updated_at: string;
}

/* ------------------------------------------------------------ vocabulary */

/** How a command ended. Each reason names exactly one stored state. */
type CommandTerminalReason =
  | 'handled'
  | 'picked'
  | 'declined'
  | 'missing-args'
  | 'bad-choice'
  | 'stale-choice'
  | 'nothing-pending'
  | 'no-source'
  | 'no-match'
  | 'scan-failed'
  | 'failed'
  | 'throttled'
  | 'rejected'
  | 'unsupported'
  | 'ignored-group';

/** Which step of the work a still-running command is on. */
type CommandStep = 'accepted' | 'resolving' | 'querying';

/**
 * The three tables below are the ONLY write sites of `qq_commands.state`
 * (`shared/taxonomy.ts` declares the value set; `test/122` re-derives it from
 * here). Written as `state: '<literal>'` pairs on purpose: the gate test greps
 * them, so a new state cannot land without being declared.
 */
const TERMINAL_STATES: ReadonlyArray<{ reason: CommandTerminalReason; state: QqCommandState }> = [
  { reason: 'handled', state: 'done' },
  { reason: 'picked', state: 'chosen' },
  { reason: 'declined', state: 'declined' },
  { reason: 'missing-args', state: 'invalid_args' },
  { reason: 'bad-choice', state: 'invalid_choice' },
  { reason: 'stale-choice', state: 'stale_choice' },
  { reason: 'nothing-pending', state: 'nothing_pending' },
  { reason: 'no-source', state: 'no_source' },
  { reason: 'no-match', state: 'no_match' },
  { reason: 'scan-failed', state: 'scan_failed' },
  { reason: 'failed', state: 'error' },
  { reason: 'throttled', state: 'rate_limited' },
  { reason: 'rejected', state: 'rejected' },
  { reason: 'unsupported', state: 'unsupported' },
  { reason: 'ignored-group', state: 'ignored_group' },
];

const STEP_STATES: ReadonlyArray<{ step: CommandStep; state: QqCommandState }> = [
  { step: 'accepted', state: 'processing' },
  { step: 'resolving', state: 'resolving' },
  { step: 'querying', state: 'querying' },
];

const AWAITING_STATES: ReadonlyArray<{ kind: PendingQuestion['kind']; state: QqCommandState }> = [
  { kind: 'drama', state: 'awaiting_choice' },
  { kind: 'source', state: 'awaiting_choice' },
  { kind: 'size_accept', state: 'awaiting_size_accept' },
];

/**
 * States the `beginCommand` INSERT can produce and that `findPendingChoice`
 * still accepts from older rows: read-only values, never written again.
 */
const CHOICE_STATES: readonly QqCommandState[] = ['awaiting_choice', 'awaiting_source_choice'];

/** A size-floor question stays answerable for 30 minutes (plan §4.1). */
const SIZE_QUESTION_WINDOW_MS = 30 * 60 * 1000;

function stateOf(reason: CommandTerminalReason): QqCommandState {
  const found = TERMINAL_STATES.find((entry) => entry.reason === reason);
  if (!found) throw new Error(`未知终止原因：${reason}`);
  return found.state;
}

function stepStateOf(step: CommandStep): QqCommandState {
  const found = STEP_STATES.find((entry) => entry.step === step);
  if (!found) throw new Error(`未知处理步骤：${step}`);
  return found.state;
}

function awaitingStateOf(kind: PendingQuestion['kind']): QqCommandState {
  const found = AWAITING_STATES.find((entry) => entry.kind === kind);
  if (!found) throw new Error(`未知待答问题：${kind}`);
  return found.state;
}

/** Stored value → declared state. Unknown values read as the INSERT default. */
function narrowState(raw: string | null | undefined): QqCommandState {
  const value = raw ?? '';
  return value === '' || !isDeclared(value) ? 'received' : value;
}

function isDeclared(value: string): value is QqCommandState {
  return (
    TERMINAL_STATES.some((entry) => entry.state === value) ||
    STEP_STATES.some((entry) => entry.state === value) ||
    AWAITING_STATES.some((entry) => entry.state === value) ||
    value === 'received' ||
    CHOICE_STATES.includes(value as QqCommandState)
  );
}

/* --------------------------------------------------------------- outcomes */

/**
 * Row facts a transition may carry. Deliberately *not* a state: the stored
 * state is derived from the outcome, so no caller can write a value the
 * vocabulary tables above do not own.
 */
interface CommandFacts {
  /** Command kind (`watch` / `status` / `choose` / `help` / …). */
  command?: string;
  dramaId?: number | null;
  subscriptionId?: number | null;
  /** Replaces the command's task ids in stored order. */
  taskIds?: number[];
  /** Reply-facts audit JSON (`args_json`); never pending state. */
  factsJson?: string;
  error?: string | null;
  replyCount?: number;
  /** Typed intent audit (written to the `intent_*` columns). */
  intent?: QqIntent | null;
  /** Pending answer bookkeeping (`accept`), independent of the question. */
  pendingAction?: string | null;
}

/**
 * One answer for one command. No state strings: the stored value comes from the
 * vocabulary tables above.
 *  - `received`: the row as the INSERT leaves it (nothing parsed yet);
 *  - `processing`: work started — `step` names which phase the log shows;
 *  - `awaiting`: a question is open and `answer` writes it atomically;
 *  - `terminal`: the command stopped, `reason` names why;
 *  - `unchanged`: only row facts change (`dramaId`, `taskIds`, `replyCount`,
 *    the intent audit) — the state must not move, e.g. a reply audit that lands
 *    while the command is still resolving.
 */
export type CommandOutcome = (
  | { kind: 'received' }
  | { kind: 'processing'; step?: CommandStep }
  | { kind: 'awaiting'; question: PendingQuestion }
  | { kind: 'terminal'; reason: CommandTerminalReason }
  | { kind: 'unchanged' }
) &
  CommandFacts;

/* ------------------------------------------------------------- write side */

interface CommandColumns extends CommandFacts {
  state?: QqCommandState;
  /** Replaces the whole pending question (scalars + child rows) atomically. */
  pending?: PendingQuestion | null;
}

/**
 * The only writer of a `qq_commands` row. Kept module-internal: callers reach it
 * through `answer`, so the column set and the state vocabulary cannot drift.
 */
function updateCommand(commandId: number, columns: CommandColumns): void {
  const apply = (): void => {
    const sets: string[] = [];
    const params: (string | number | null)[] = [];
    if (columns.command !== undefined) {
      sets.push('command = ?');
      params.push(columns.command);
    }
    if (columns.factsJson !== undefined) {
      sets.push('args_json = ?');
      params.push(columns.factsJson);
    }
    if (columns.state !== undefined) {
      sets.push('state = ?');
      params.push(columns.state);
    }
    if (columns.dramaId !== undefined) {
      sets.push('drama_id = ?');
      params.push(columns.dramaId);
    }
    if (columns.subscriptionId !== undefined) {
      sets.push('subscription_id = ?');
      params.push(columns.subscriptionId);
    }
    if (columns.error !== undefined) {
      sets.push('error = ?');
      params.push(columns.error);
    }
    if (columns.replyCount !== undefined) {
      sets.push('reply_count = ?');
      params.push(columns.replyCount);
    }
    // A typed intent carries its own `source`, so it supersedes any other
    // `intent_source` write; never push the same column twice into one UPDATE.
    if (columns.intent !== undefined) {
      const intent = columns.intent;
      sets.push(
        'intent_source = ?',
        'intent_kind = ?',
        'intent_title = ?',
        'intent_choice_index = ?',
        'intent_reason = ?',
        'intent_model = ?',
        'intent_latency_ms = ?',
        'intent_error = ?',
      );
      params.push(
        intent?.source ?? null,
        intent?.kind ?? null,
        intent?.dramaTitle ?? null,
        intent?.choiceIndex ?? null,
        intent?.reason ?? null,
        intent?.model ?? null,
        intent?.latencyMs ?? null,
        intent?.error ?? null,
      );
    }
    if (columns.pendingAction !== undefined) {
      sets.push('pending_action = ?');
      params.push(columns.pendingAction);
    }
    sets.push('updated_at = ?');
    params.push(nowIso());
    params.push(commandId);
    run(`UPDATE qq_commands SET ${sets.join(', ')} WHERE id = ?`, ...params);
    // `qq_command_tasks` is the only storage for the command's task ids.
    if (columns.taskIds !== undefined) replaceCommandTasks(commandId, columns.taskIds);
    // Pending question = scalar columns + child tables, inside this same
    // transaction; the answer bookkeeping wins over the reset.
    if (columns.pending !== undefined) {
      savePendingQuestion(commandId, columns.pending, { action: columns.pendingAction });
    }
  };
  // Scalars + child rows of a pending question must land together.
  if (getDb().isTransaction) apply();
  else transaction(apply);
}

/** Replaces the command's task ids (`sort_order` = array index). */
function replaceCommandTasks(commandId: number, taskIds: number[]): void {
  const seen = new Set<number>();
  const values: number[] = [];
  for (const raw of taskIds) {
    const taskId = Math.trunc(Number(raw));
    if (!Number.isFinite(taskId) || seen.has(taskId)) continue;
    seen.add(taskId);
    values.push(taskId);
  }
  const apply = (): void => {
    run('DELETE FROM qq_command_tasks WHERE command_id = ?', commandId);
    values.forEach((taskId, index) => {
      run(
        'INSERT INTO qq_command_tasks (command_id, task_id, sort_order) VALUES (?, ?, ?)',
        commandId,
        taskId,
        index,
      );
    });
  };
  if (getDb().isTransaction) apply();
  else transaction(apply);
}

function columnsOf(outcome: CommandOutcome): CommandColumns {
  const { command, dramaId, subscriptionId, taskIds, factsJson, error, replyCount, intent, pendingAction } =
    outcome;
  const facts: CommandFacts = {
    ...(command === undefined ? {} : { command }),
    ...(dramaId === undefined ? {} : { dramaId }),
    ...(subscriptionId === undefined ? {} : { subscriptionId }),
    ...(taskIds === undefined ? {} : { taskIds }),
    ...(factsJson === undefined ? {} : { factsJson }),
    ...(error === undefined ? {} : { error }),
    ...(replyCount === undefined ? {} : { replyCount }),
    ...(intent === undefined ? {} : { intent }),
    ...(pendingAction === undefined ? {} : { pendingAction }),
  };
  switch (outcome.kind) {
    case 'received':
      return { ...facts, state: 'received' };
    case 'processing':
      return { ...facts, state: stepStateOf(outcome.step ?? 'accepted') };
    case 'awaiting':
      return { ...facts, state: awaitingStateOf(outcome.question.kind), pending: outcome.question };
    case 'terminal':
      return { ...facts, state: stateOf(outcome.reason) };
    case 'unchanged':
      return { ...facts };
  }
}

/* -------------------------------------------------------------- read side */

/**
 * What one command answer looks like. `beginCommand` inserts (or finds) the row;
 * the caller keeps it and hands it back to `answer`.
 */
export function beginCommand(message: QqIncomingMessage): {
  record: QqCommandRow | null;
  duplicate: boolean;
} {
  const now = nowIso();
  const result = run(
    `INSERT INTO qq_commands
       (provider, group_openid, message_id, member_openid, member_role, raw_text, command,
        args_json, state, reply_count, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, '{}', 'received', 0, ?, ?)
     ON CONFLICT(provider, message_id) DO NOTHING`,
    message.provider,
    message.groupOpenId,
    message.messageId,
    message.memberOpenId,
    message.memberRole,
    String(message.text ?? ''),
    now,
    now,
  );
  const record =
    get<QqCommandRow>(
      'SELECT * FROM qq_commands WHERE provider = ? AND message_id = ?',
      message.provider,
      message.messageId,
    ) ?? null;
  return { record, duplicate: result.changes === 0 };
}

/**
 * Record where the command stands. Callers name a *reason*, not a state: the
 * stored value comes from the vocabulary tables above. One outcome = one
 * atomic write (state + facts + pending question + task ids).
 *
 * No runtime transition check: a finished row is legitimately rewritten
 * (`chosen` → `stale_choice` when the picked candidate vanished), and a failing
 * command may land on `error` from any state. Enforcing a table here would make
 * an existing flow throw, which is a behaviour change, not a safety net.
 */
export function answer(target: QqCommandRow | number, outcome: CommandOutcome): void {
  const commandId = typeof target === 'number' ? target : target.id;
  updateCommand(commandId, columnsOf(outcome));
}

interface CommandStateView {
  /** Newest command row in scope (id scope: that row); null when there is none. */
  record: QqCommandRow | null;
  /** `record`'s stored state, narrowed to the taxonomy. */
  state: QqCommandState;
  /** `record` can still be answered/written (taxonomy's in-progress set). */
  open: boolean;
  /** The group's answerable size-floor question — the 30-minute window applied. */
  size: { record: QqCommandRow; question: PendingQuestion | null } | null;
  /** The group's open drama/source choice. Choices do not expire. */
  choice: { record: QqCommandRow; question: PendingQuestion | null } | null;
  /** Drama of the group's newest finished command (`状态` with no title). */
  lastDramaId: number | null;
}

/**
 * The single read entry: everything the command path asks about "what is open".
 *
 * `number` → that command's row. `{ groupOpenId }` → the group's size question,
 * its open choice and its last finished drama, in one call (the three predicates
 * that used to be three queries with their own state lists).
 */
export function commandState(scope: number | { groupOpenId: string }): CommandStateView {
  if (typeof scope === 'number') {
    const record =
      get<QqCommandRow>('SELECT * FROM qq_commands WHERE id = ?', scope) ?? null;
    return {
      record,
      state: narrowState(record?.state),
      open: record !== null && isQqCommandInProgress(record.state),
      size: null,
      choice: null,
      lastDramaId: null,
    };
  }

  const groupOpenId = scope.groupOpenId;
  const sizeRecord = newestWithStates(groupOpenId, ['awaiting_size_accept'], true);
  const choiceRecord = newestWithStates(groupOpenId, CHOICE_STATES, false);
  const newest =
    get<QqCommandRow>(
      'SELECT * FROM qq_commands WHERE group_openid = ? ORDER BY id DESC LIMIT 1',
      groupOpenId,
    ) ?? null;
  const lastDone =
    get<{ drama_id: number | null }>(
      `SELECT drama_id FROM qq_commands
        WHERE group_openid = ? AND drama_id IS NOT NULL AND state = 'done'
        ORDER BY id DESC LIMIT 1`,
      groupOpenId,
    ) ?? null;
  return {
    record: newest,
    state: narrowState(newest?.state),
    open: newest !== null && isQqCommandInProgress(newest.state),
    size: sizeRecord === null ? null : { record: sizeRecord, question: loadPendingQuestion(sizeRecord.id) },
    choice:
      choiceRecord === null ? null : { record: choiceRecord, question: loadPendingQuestion(choiceRecord.id) },
    lastDramaId: lastDone?.drama_id ?? null,
  };
}

/** Newest row of a group in one of `states`; `withinWindow` applies the size window. */
function newestWithStates(
  groupOpenId: string,
  states: readonly QqCommandState[],
  withinWindow: boolean,
): QqCommandRow | null {
  const cutoff = new Date(Date.now() - SIZE_QUESTION_WINDOW_MS).toISOString();
  const placeholders = states.map(() => '?').join(', ');
  return (
    get<QqCommandRow>(
      `SELECT * FROM qq_commands
        WHERE group_openid = ? AND state IN (${placeholders})${withinWindow ? ' AND updated_at >= ?' : ''}
        ORDER BY id DESC LIMIT 1`,
      ...(withinWindow ? [groupOpenId, ...states, cutoff] : [groupOpenId, ...states]),
    ) ?? null
  );
}
