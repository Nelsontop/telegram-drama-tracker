/**
 * QQ command workflow (QQ02): `想看/追/订阅` → drama resolve/create → source
 * binding → subscription + immediate scan → staged text replies; plus
 * `状态`/`帮助`/`选 N`.
 *
 * Reuses the existing pipeline end-to-end (catalog → scheduler.scanSubscriptionNow
 * → task-queue → download worker). No download/archive logic is duplicated here.
 * All outbound text is sanitized (plain text, no URLs/paths/secrets) and passive
 * replies are capped at the platform's 5-per-message limit.
 */

import { all, get, getDb, isDbInitialized, run, transaction } from '../../db/index.ts';
import { recordEvent } from '../../events.ts';
import { formatAirDateUnitLabel } from '../../lib/dates.ts';
import { nowIso } from '../../lib/util.ts';
import type { QqIncomingMessage } from './transport.ts';
import { getQqTransport } from './transport.ts';
import { getSettings } from '../settings.ts';
import { IN_FLIGHT_TASK_STATES } from '../task-queue.ts';
import { computeDramaCoverage, getSubscriptionForDrama } from '../catalog.ts';
import { getDramaById, resolveDramaTitle } from './resolve.ts';
import {
  loadPendingQuestion,
  savePendingQuestion,
  type ChoiceArgs,
  type ChoiceCandidate,
  type PendingQuestion,
  type SizeAcceptArgs,
} from './pending.ts';
import {
  acceptedSizePlan,
  bindChosenSource,
  executeWatchPlan,
  planWatch,
  sourceChoicePlan,
  type WatchCommandPatch,
  type WatchExecutionContext,
  type WatchOutcome,
  type WatchPlan,
  type WatchSubscription,
} from './watch-plan.ts';
import {
  normalizeCommandText,
  parseQqCommand,
  sanitizeReplyText,
  truncateReplyText,
  QQ_HELP_TEXT,
  type ParsedQqCommand,
  type QqCommandKind,
} from './commands.ts';
import {
  looksLikeDevCommand,
  parseDevCommand,
  type ParsedDevCommand,
} from './dev-command.ts';
import {
  hasPendingClarificationForGroup,
  runDevIntake,
} from '../dev/intake.ts';
import {
  analyzeQqText,
  composeQqChatReply,
  parseQqLlmFailureMessage,
  type QqChatIntent,
  type QqIntent,
  type QqStatusFacts,
} from './llm.ts';
import {
  qqErrorCodeFromMessage,
  type QqSendFailure,
} from './official.ts';
import {
  activeCooldownRemaining,
  activeDeferHorizonMs,
  appendQqReply,
  resetActiveMessageStateForTests,
  sendActiveOnce,
} from './active-message.ts';
import {
  claimFinalReply,
  dueFinalReplyIds,
  enqueueFinalReply,
  finalReplyStats,
  readFinalReply,
  recoverSendingFinalReplies,
  settleFinalReply,
  skipFinalReply,
  type FinalReplyDeliveryStats,
} from './final-reply.ts';

const PASSIVE_REPLY_LIMIT = 5;
const COMMAND_WINDOW_MS = 60_000;
const FINAL_REPLY_FLUSH_MS_DEFAULT = 30_000;
const PENDING_CHOICE_STATES = ['awaiting_choice', 'awaiting_source_choice'];
/** A size-floor question stays answerable for 30 minutes (plan §4.1). */
const SIZE_ACCEPT_WINDOW_MS = 30 * 60 * 1000;
/**
 * Bare accept/decline replies only. Checked before normal parsing/LLM while a
 * `awaiting_size_accept` command exists for the group; anything else falls
 * through (the pending question stays open).
 *
 * Decline wins: any refusal token anywhere in the message means no, so
 * "好的，不下载了" is a decline even though it starts with 好. Accept is an
 * exact-ish affirmative (one accept word plus optional trailing 吧/啊/呀/的/了
 * and edge punctuation) — never a prefix of an arbitrary sentence, so
 * "好可惜" is not an acceptance.
 */
const SIZE_DECLINE_TOKENS = [
  '取消',
  '不要',
  '不下载',
  '不用',
  '算了',
  '不了',
  '拒绝',
  '放弃',
];
const SIZE_ACCEPT_EXACT =
  /^(?:接受|同意|确认|确定|可以|行|好|要|下载|开始)(?:吧|啊|呀|的|了)*$/u;
const SIZE_REPLY_EDGE_PUNCT =
  /^[\s，,。.！!？?、:：;；~～…\-—_（）()【】\[\]「」『』“”"'']+|[\s，,。.！!？?、:：;；~～…\-—_（）()【】\[\]「」『』“”"'']+$/gu;

const UNKNOWN_REPLY = '没听懂这条指令。可用：想看 <剧名> / 状态 [剧名] / 选 N / 帮助。';
const CHOOSE_FORMAT_REPLY = '请回复 选 1、选 2 这样的数字。';
const FALLBACK_ACTIONS = '可以发：想看 <剧名> / 状态 [剧名] / 选 N / 帮助。';

/** Positive integer env override (tests use tiny values); blank/invalid keeps default. */
function envMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : fallback;
}

/**
 * Test/deployment override for the active-message cooldown. Unset in production
 * so `official.ts`'s per-code `retryActiveAfterMs` (read inside
 * `active-message.ts`) decides how long a group stays quiet.
 */
function activeBackoffOverrideMs(): number | undefined {
  const raw = process.env.QQ_ACTIVE_BACKOFF_MS;
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;
}

/**
 * Base-reply wording (help / unknown / unsupported / reject / status): the LLM
 * may only rephrase the deterministic fallback; any failure keeps the template.
 * The action itself was already decided by the whitelist, never by this call.
 */
async function replyWithChat(
  ctx: CommandContext,
  intent: QqChatIntent,
  fallbackText: string,
  statusFacts?: QqStatusFacts,
): Promise<'llm' | 'template'> {
  const composed = await composeQqChatReply({
    text: ctx.msg.text ?? '',
    groupOpenId: ctx.msg.groupOpenId,
    intent,
    fallbackText,
    ...(statusFacts ? { statusFacts } : {}),
  });
  await reply(ctx, composed.text);
  return composed.source;
}

/**
 * Map a typed LLM failure to a sentence ordinary users understand (contract
 * §5.3). `intent.error` is the persisted string form of the code vocabulary
 * (`parseQqLlmFailureMessage` owns that decode), so this switches on the code —
 * never on a private regex table. The raw error/正文/密钥 never reaches the group.
 */
function humanizeLlmFallbackReason(error: string | null): string {
  const failure = parseQqLlmFailureMessage(error);
  // Non-transport failures (e.g. 输出不是合法意图 / 回复不合规) keep the vague reply.
  if (failure === null) return '我刚才没听清楚，请换一种说法或再发一次试试。';
  switch (failure.code) {
    case 'timeout':
      return '刚才联网分析超时了，请再发一次试试。';
    case 'http': {
      const status = failure.status ?? 0;
      // No status at all: the legacy sentence was `请求失败`, which the old
      // 网络/请求失败 branch answered with the connectivity line.
      if (status <= 0) return 'AI 助手暂时连不上，请稍后再试。';
      if (status === 401 || status === 403) {
        return 'AI 助手的登录凭据失效了，请在网页设置里重新填写 API Key。';
      }
      if (status === 429) return 'AI 助手太忙了，请稍后再试。';
      if (status >= 500 && status <= 599) return 'AI 助手暂时连不上，请稍后再试。';
      return '我刚才没听清楚，请换一种说法或再发一次试试。';
    }
    case 'network':
    case 'bad_body':
    case 'no_content':
      return 'AI 助手暂时连不上，请稍后再试。';
    case 'disabled':
    case 'no_key':
      return '我刚才没听清楚，请换一种说法或再发一次试试。';
  }
}

/** Fixed replies for the intent-layer outcomes (contract §5.2). */
const UNSUPPORTED_REPLY =
  '这个追剧操作暂不支持。QQ 群只开放：想看 <剧名> / 状态 [剧名] / 选 N / 帮助；其它追剧操作请到网页端处理。';
const REJECT_REPLY =
  '我只处理追剧相关的操作，不做其它事情。\n可以发「想看 <剧名>」「状态 [剧名]」「选 N」或「帮助」。';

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

/**
 * Dev-agent triggers are a separate command family (Slice 1). They are NOT an
 * LLM intent and never flow through `dispatchIntent`; this alias only widens the
 * workflow result kind so audits can say `dev`.
 */
export type QqWorkflowKind = QqCommandKind | 'dev';

export interface QqWorkflowResult {
  kind: QqWorkflowKind;
  commandId: number | null;
  ignored?: 'duplicate' | 'group_not_allowed' | 'disabled' | 'rate_limited' | 'group_disallowed';
  state: string | null;
  replies: string[];
}

/** Result of the production async entry point (ack now, final reply later). */
export interface QqAsyncDispatchResult {
  kind: QqWorkflowKind;
  commandId: number | null;
  ignored?: QqWorkflowResult['ignored'];
  /** True when the ack was accepted by the transport (passive or active fallback). */
  acked: boolean;
  /** True when the command was handed to the background per-group queue. */
  queued: boolean;
}

/**
 * Delivery counters of the final-reply state machine. Owned by
 * `final-reply.ts`; re-exported under the historic name.
 */
export type QqDeliveryStats = FinalReplyDeliveryStats;

/**
 * Pending-question types live in `pending.ts` (the only owner of the pending
 * table/column shape). Re-exported here so existing importers keep working.
 */
export type { ChoiceArgs, ChoiceCandidate, PendingQuestion, SizeAcceptArgs } from './pending.ts';

interface CommandContext {
  msg: QqIncomingMessage;
  command: QqCommandRow;
  settings: ReturnType<typeof getSettings>;
  replies: string[];
  /** Background mode: collect replies and send them as one active final message. */
  collect?: boolean;
  /** The async entry point already sent the immediate ack. */
  ackSent?: boolean;
}

/* ------------------------------------------------------------ persistence */

function nowMs(): number {
  return Date.now();
}

function upsertGroup(message: QqIncomingMessage): { allowed: boolean } {
  const now = nowIso();
  run(
    `INSERT INTO qq_groups (group_openid, title, allowed, default_source_id, first_seen_at, last_seen_at)
     VALUES (?, NULL, 1, NULL, ?, ?)
     ON CONFLICT(group_openid) DO UPDATE SET last_seen_at = excluded.last_seen_at`,
    message.groupOpenId,
    now,
    now,
  );
  const row = get<{ allowed: number }>(
    'SELECT allowed FROM qq_groups WHERE group_openid = ?',
    message.groupOpenId,
  );
  return { allowed: row?.allowed !== 0 };
}

function insertCommand(message: QqIncomingMessage): { command: QqCommandRow | null; duplicate: boolean } {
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
  const row = get<QqCommandRow>(
    'SELECT * FROM qq_commands WHERE provider = ? AND message_id = ?',
    message.provider,
    message.messageId,
  );
  return { command: row ?? null, duplicate: result.changes === 0 };
}

function updateCommand(
  commandId: number,
  patch: {
    command?: string;
    /** Reply facts audit only (`args_json`). Pending state uses `pending`. */
    factsJson?: string;
    /** Replaces the whole pending question (scalars + child rows) atomically. */
    pending?: PendingQuestion | null;
    /** Pending answer bookkeeping (e.g. `accept`), independent of `pending`. */
    pendingAction?: string | null;
    state?: string;
    dramaId?: number | null;
    subscriptionId?: number | null;
    taskIds?: number[];
    error?: string | null;
    replyCount?: number;
    intentSource?: string | null;
    /** Typed intent audit; written to the `intent_*` columns (no JSON). */
    intent?: QqIntent | null;
  },
): void {
  const apply = (): void => {
    const sets: string[] = [];
    const params: (string | number | null)[] = [];
    if (patch.command !== undefined) {
      sets.push('command = ?');
      params.push(patch.command);
    }
    if (patch.factsJson !== undefined) {
      sets.push('args_json = ?');
      params.push(patch.factsJson);
    }
    if (patch.state !== undefined) {
      sets.push('state = ?');
      params.push(patch.state);
    }
    if (patch.dramaId !== undefined) {
      sets.push('drama_id = ?');
      params.push(patch.dramaId);
    }
    if (patch.subscriptionId !== undefined) {
      sets.push('subscription_id = ?');
      params.push(patch.subscriptionId);
    }
    if (patch.error !== undefined) {
      sets.push('error = ?');
      params.push(patch.error);
    }
    if (patch.replyCount !== undefined) {
      sets.push('reply_count = ?');
      params.push(patch.replyCount);
    }
    // A typed intent carries its own `source`, so it supersedes `intentSource`;
    // never push the same column twice into one UPDATE.
    if (patch.intent !== undefined) {
      const intent = patch.intent;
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
    } else if (patch.intentSource !== undefined) {
      sets.push('intent_source = ?');
      params.push(patch.intentSource);
    }
    if (patch.pendingAction !== undefined) {
      sets.push('pending_action = ?');
      params.push(patch.pendingAction);
    }
    sets.push('updated_at = ?');
    params.push(nowIso());
    params.push(commandId);
    run(`UPDATE qq_commands SET ${sets.join(', ')} WHERE id = ?`, ...params);
    // `qq_command_tasks` is the only storage for the command's task ids.
    if (patch.taskIds !== undefined) replaceCommandTasks(commandId, patch.taskIds);
    // Pending question = 7 scalar columns + 4 child tables, all inside this
    // same transaction; `pendingAction` (bookkeeping) wins over the reset.
    if (patch.pending !== undefined) {
      savePendingQuestion(commandId, patch.pending, { action: patch.pendingAction });
    }
  };
  // Scalars + child rows of a pending question must land together.
  if (getDb().isTransaction) apply();
  else transaction(apply);
}

/** Task ids of a command, in stored order (`qq_command_tasks`). */
export function commandTaskIds(commandId: number): number[] {
  return all<{ task_id: number }>(
    'SELECT task_id FROM qq_command_tasks WHERE command_id = ? ORDER BY sort_order ASC, task_id ASC',
    commandId,
  ).map((row) => Number(row.task_id));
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

function countCommands(where: string, since: string, ...params: (string | number | null)[]): number {
  const row = get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM qq_commands WHERE created_at >= ? AND ${where}`,
    since,
    ...params,
  );
  return Number(row?.n ?? 0);
}

function rateLimited(
  message: QqIncomingMessage,
  settings: ReturnType<typeof getSettings>,
): boolean {
  const since = new Date(nowMs() - COMMAND_WINDOW_MS).toISOString();
  const perUser = countCommands('member_openid = ?', since, message.memberOpenId);
  const perGroup = countCommands('group_openid = ?', since, message.groupOpenId);
  return (
    perUser > Math.max(1, settings.qqRateLimitPerUserPerMinute) ||
    perGroup > Math.max(1, settings.qqRateLimitPerGroupPerMinute)
  );
}

function recordReply(
  commandId: number,
  kind: 'passive' | 'active',
  text: string,
  ok: boolean,
  error: string | null,
): number {
  return appendQqReply({ commandId, kind, text, ok, error });
}

/**
 * Audit a command failure that may outlive its app. The per-group queue is
 * fire-and-forget, so `stopQqRuntime()` / `t.close()` can close the DB while a
 * command is still running; `recordEvent` would then throw inside a promise that
 * nobody awaits — an unhandled rejection that fails the whole process (S9c,
 * formerly `test/14`'s "容忍缺失模块" red). A closed DB has no row to audit, so
 * skip instead of throwing; a write racing the close is swallowed for the same
 * reason (the command row already carries the error).
 */
function auditCommandFailure(commandId: number, message: string): void {
  if (!isDbInitialized()) return;
  try {
    recordEvent({
      severity: 'error',
      category: 'qq',
      refType: 'qq_command',
      refId: commandId,
      message,
    });
  } catch {
    /* the DB closed between the check and the insert */
  }
}

/** Write the command row's failure state, unless the DB is already gone. */
function markCommandError(commandId: number, error: unknown): void {
  if (!isDbInitialized()) return;
  updateCommand(commandId, { state: 'error', error: errorSummary(error) });
}

function errorSummary(error: unknown): string {
  const code = (error as { code?: string } | null)?.code;
  if (typeof code === 'string' && code !== '') return `错误码 ${code}`;
  return '暂时不可用';
}

/* ---------------------------------------------------------------- replies */

async function reply(ctx: CommandContext, text: string): Promise<boolean> {
  const clean = sanitizeReplyText(truncateReplyText(String(text ?? '')));
  if (clean === '') return false;
  if (ctx.collect === true) {
    // Background mode: no passive sends (the msg_id expires long before the
    // scan finishes). Everything is delivered as one active final message.
    ctx.replies.push(clean);
    return true;
  }
  const countRow = get<{ n: number }>(
    'SELECT COUNT(*) AS n FROM qq_replies WHERE command_id = ? AND kind = ?',
    ctx.command.id,
    'passive',
  );
  const passiveCount = Number(countRow?.n ?? 0);
  if (passiveCount >= PASSIVE_REPLY_LIMIT) {
    // Passive window exhausted: fall back to one throttled active message. The
    // 60s window is now the shared per-group throttle of the active-message
    // policy, so a progress push in the same minute also defers this reply.
    const result = await sendActiveOnce({
      groupOpenId: ctx.msg.groupOpenId,
      text: clean,
      commandId: ctx.command.id,
      policy: { throttleMs: COMMAND_WINDOW_MS },
    });
    if (result.outcome === 'sent') {
      ctx.replies.push(clean);
      return true;
    }
    if (result.outcome === 'deferred') {
      recordReply(ctx.command.id, 'active', clean, false, '主动消息节流');
    }
    return false;
  }
  const result = await getQqTransport()
    .reply({ groupOpenId: ctx.msg.groupOpenId, messageId: ctx.msg.messageId }, clean)
    .catch((error: unknown) => ({ ok: false, error: errorSummary(error) }));
  const seq = recordReply(ctx.command.id, 'passive', clean, result.ok === true, result.ok ? null : result.error ?? '发送失败');
  updateCommand(ctx.command.id, { replyCount: seq });
  if (result.ok) ctx.replies.push(clean);
  return result.ok === true;
}

/**
 * Test-only seam for the passive-reply window (S7). The production entry point
 * always collects replies and delivers them as one active final message, so the
 * `PASSIVE_REPLY_LIMIT` → active fallback branch can only be exercised directly.
 * It shares the exact `reply()` implementation (transport, audit, fallback).
 */
export async function sendPassiveReplyForTests(
  commandId: number,
  groupOpenId: string,
  messageId: string,
  text: string,
): Promise<boolean> {
  const command = get<QqCommandRow>('SELECT * FROM qq_commands WHERE id = ?', commandId);
  if (!command) return false;
  const ctx: CommandContext = {
    msg: {
      provider: command.provider as QqIncomingMessage['provider'],
      groupOpenId,
      memberOpenId: command.member_openid ?? '',
      memberRole: (command.member_role as QqIncomingMessage['memberRole'] | null) ?? 'member',
      messageId,
      text: '',
      receivedAt: nowIso(),
      raw: {},
    },
    command,
    settings: getSettings(),
    replies: [],
  };
  return reply(ctx, text);
}

/* ------------------------------------------------ final reply delivery (P3) */

/**
 * Observability only: which groups already got the `qq.final_reply_deferred`
 * event for the current cooldown episode. The cooldown itself belongs to
 * `active-message.ts`; pending final replies stay in the DB and are retried
 * after it expires.
 */
const activeBackoffNoted = new Set<string>();
let finalReplyFlusher: ReturnType<typeof setInterval> | null = null;

function isPassiveExpiredResult(result: { ok: boolean; error?: string }): boolean {
  const enriched = result as QqSendFailure;
  if (enriched.errorKind === 'passive_expired' || enriched.errorCode === '40034005') return true;
  return qqErrorCodeFromMessage(result.error) === 40034005;
}

function noteFinalReplyDeferred(groupOpenId: string): void {
  if (activeBackoffNoted.has(groupOpenId)) return;
  activeBackoffNoted.add(groupOpenId);
  try {
    recordEvent({
      severity: 'warning',
      category: 'qq',
      message: 'qq.final_reply_deferred',
      data: {
        type: 'qq.final_reply_deferred',
        groupOpenId,
        backoffMs: activeCooldownRemaining(groupOpenId),
      },
    });
  } catch {
    /* observability must never break delivery */
  }
}

/**
 * Deliver the single final reply for a command. Idempotent: a command whose
 * `final_reply_sent` is 1 (or whose row is already in `sending`) is never sent
 * again.
 *
 * This function only reports transport facts to `settleFinalReply`: `sent`, a
 * real `failed` attempt, a `quota_deferred` refusal (with the cooldown it has
 * to wait) or a `deferred` policy wait. `final-reply.ts` owns every
 * `final_reply_*` state write, the attempt cap and every retry timestamp
 * (ADR-0002); `active-message.ts` owns the shared quota/cooldown and the audit
 * row.
 */
export async function deliverFinalReply(commandId: number): Promise<
  'sent' | 'deferred' | 'retry' | 'failed' | 'skipped' | 'busy' | 'missing'
> {
  const row = readFinalReply(commandId);
  if (row === null) return 'missing';
  if (row.sent !== 0 || row.state === 'sent') return 'sent';
  const text = sanitizeReplyText(String(row.text ?? ''));
  if (text === '') {
    skipFinalReply(commandId);
    return 'skipped';
  }
  const now = Date.now();
  const nextAt = row.nextAt ? Date.parse(row.nextAt) : 0;
  if (Number.isFinite(nextAt) && nextAt > now) return 'deferred';
  const backoffMs = activeCooldownRemaining(row.groupOpenId);
  if (backoffMs > 0) {
    // Nothing attempted: the shared cooldown asks us to wait.
    settleFinalReply(commandId, { status: 'deferred', backoffMs });
    return 'deferred';
  }

  // Claim the row so concurrent flushers/duplicate events cannot double-send.
  const claim = claimFinalReply(commandId);
  if (claim !== 'claimed') return claim;

  const result = await sendActiveOnce({
    groupOpenId: row.groupOpenId,
    text,
    commandId,
    policy: {
      quotaCooldownMs: activeBackoffOverrideMs(),
    },
  });
  if (result.outcome === 'sent') {
    settleFinalReply(commandId, { status: 'sent' });
    activeBackoffNoted.delete(row.groupOpenId);
    return 'sent';
  }

  if (result.outcome === 'quota') {
    noteFinalReplyDeferred(row.groupOpenId);
    settleFinalReply(commandId, {
      status: 'quota_deferred',
      backoffMs: Math.max(1, activeCooldownRemaining(row.groupOpenId)),
      error: result.failure.error,
    });
    return 'deferred';
  }
  if (result.outcome === 'deferred') {
    // Deferred by policy: keep the reply queued until the suppression lifts
    // (another sender burned the shared quota, the throttle is still warm, or
    // the daily cap only returns at UTC midnight) instead of counting it as a
    // delivery attempt — and never re-poll every flush tick.
    // One call for all four reasons: `cooldown` reads the group's real remaining
    // time inside active-message (the ternary that used to special-case it is gone).
    const horizon = activeDeferHorizonMs(result.reason, row.groupOpenId);
    noteFinalReplyDeferred(row.groupOpenId);
    settleFinalReply(commandId, { status: 'deferred', backoffMs: horizon });
    return 'deferred';
  }

  const error = result.outcome === 'failed' ? result.failure.error : '发送失败';
  const settlement = settleFinalReply(commandId, { status: 'failed', error });
  if (settlement.status !== 'failed') return 'retry';
  try {
    recordEvent({
      severity: 'error',
      category: 'qq',
      refType: 'qq_command',
      refId: commandId,
      message: 'qq.final_reply_failed',
      data: {
        type: 'qq.final_reply_failed',
        commandId,
        attempts: settlement.attempts,
        groupOpenId: row.groupOpenId,
      },
    });
  } catch {
    /* observability must never break delivery */
  }
  return 'failed';
}

/** Persist the collected background replies as this command's final message. */
async function finalizeCommand(commandId: number, replies: string[]): Promise<void> {
  const text = sanitizeReplyText(truncateReplyText(replies.join('\n')));
  if (text === '') {
    skipFinalReply(commandId);
    return;
  }
  // Default enqueue: text/state/next_at only. A command that already burned its
  // attempts keeps that budget instead of silently getting a fresh one.
  enqueueFinalReply(commandId, text);
  await deliverFinalReply(commandId);
}

/** Retry due pending final replies (called by the runtime timer and tests). */
export async function flushPendingFinalReplies(limit = 20): Promise<number> {
  const due = dueFinalReplyIds(limit);
  let delivered = 0;
  for (const commandId of due) {
    const outcome = await deliverFinalReply(commandId);
    if (outcome === 'sent' || outcome === 'skipped') delivered += 1;
  }
  return delivered;
}

/** Start the periodic retry loop (runtime start). Idempotent; returns stop. */
export function startFinalReplyFlusher(): () => void {
  // A crash during send leaves rows in `sending`; no live sender exists now.
  recoverSendingFinalReplies();
  if (!finalReplyFlusher) {
    finalReplyFlusher = setInterval(() => {
      void flushPendingFinalReplies().catch(() => undefined);
    }, envMs('QQ_FINAL_REPLY_FLUSH_MS', FINAL_REPLY_FLUSH_MS_DEFAULT));
    finalReplyFlusher.unref?.();
  }
  return stopFinalReplyFlusher;
}

export function stopFinalReplyFlusher(): void {
  if (finalReplyFlusher) clearInterval(finalReplyFlusher);
  finalReplyFlusher = null;
}

/** Observability for `/api/qq/status`: never contains message text. */
export function qqFinalReplyStats(): QqDeliveryStats {
  return finalReplyStats();
}

/* -------------------------------------------------- per-group serialization */

const groupQueues = new Map<string, Promise<void>>();
const groupQueueDepth = new Map<string, number>();

/**
 * Run a background command after every earlier command of the same group.
 * Different groups keep independent tails and therefore run in parallel; this
 * is the only guard preventing concurrent scans on the shared Playwright page.
 */
function enqueueForGroup<T>(groupOpenId: string, task: () => Promise<T>): Promise<T> {
  const previous = groupQueues.get(groupOpenId) ?? Promise.resolve();
  groupQueueDepth.set(groupOpenId, (groupQueueDepth.get(groupOpenId) ?? 0) + 1);
  const runTask = previous.catch(() => undefined).then(task);
  const tail = runTask
    .then(
      () => undefined,
      () => undefined,
    )
    .finally(() => {
      const depth = (groupQueueDepth.get(groupOpenId) ?? 1) - 1;
      if (depth <= 0) {
        groupQueueDepth.delete(groupOpenId);
        if (groupQueues.get(groupOpenId) === tail) groupQueues.delete(groupOpenId);
      } else {
        groupQueueDepth.set(groupOpenId, depth);
      }
    });
  groupQueues.set(groupOpenId, tail);
  return runTask;
}

/** Test/diagnostic hook: pending background commands for one group. */
export function pendingCommandsForGroup(groupOpenId: string): number {
  return groupQueueDepth.get(groupOpenId) ?? 0;
}

/** Wait until every queued background command of a group has finished. */
export async function waitForGroupIdle(groupOpenId: string): Promise<void> {
  await (groupQueues.get(groupOpenId) ?? Promise.resolve());
}

/**
 * Deterministic drain for tests: wait until every per-group background queue
 * has finished (including the final-reply delivery its task awaits). Queues may
 * chain while waiting, so this loops until the registry is empty. No timers.
 */
export async function drainQqQueueForTests(): Promise<void> {
  while (groupQueues.size > 0) {
    await Promise.all([...groupQueues.values()].map((tail) => tail.catch(() => undefined)));
  }
}

/** Reset in-memory delivery/queue state between tests. */
export function resetQqWorkflowStateForTests(): void {
  stopFinalReplyFlusher();
  groupQueues.clear();
  groupQueueDepth.clear();
  activeBackoffNoted.clear();
  resetActiveMessageStateForTests();
}

/**
 * Test-only: rewrite the recorded task ids of a command exactly like the watch
 * flow does (`qq_command_tasks`). Used to prove that a duplicate update replaces
 * the rows instead of appending stale ones.
 */
export function setCommandTaskIdsForTests(commandId: number, taskIds: number[]): void {
  updateCommand(commandId, { taskIds });
}

/* ------------------------------------------------------------ watch flow */

/* ------------------------------------------- size-floor acceptance (slice C) */

/** Latest size-floor question of the group, answerable for 30 minutes. */
function findPendingSizeAccept(groupOpenId: string): QqCommandRow | null {
  const cutoff = new Date(Date.now() - SIZE_ACCEPT_WINDOW_MS).toISOString();
  return (
    get<QqCommandRow>(
      `SELECT * FROM qq_commands
       WHERE group_openid = ? AND state = 'awaiting_size_accept' AND updated_at >= ?
       ORDER BY id DESC LIMIT 1`,
      groupOpenId,
      cutoff,
    ) ?? null
  );
}

/** Bare-text accept/decline decision; anything else leaves the question open. */
function sizeAcceptAction(raw: string): 'accept' | 'decline' | null {
  const value = normalizeCommandText(raw).trim();
  if (value === '') return null;
  // Decline first: a refusal token anywhere wins ("好的，不下载了" starts with 好).
  if (SIZE_DECLINE_TOKENS.some((token) => value.includes(token))) return 'decline';
  // Accept only whole-message affirmatives (plus trailing particles/punctuation).
  const compact = value.replace(SIZE_REPLY_EDGE_PUNCT, '').trim();
  if (SIZE_ACCEPT_EXACT.test(compact)) return 'accept';
  return null;
}

/**
 * Accept: the answer becomes a `subscribe` plan (`acceptedSizePlan`) and the one
 * executor creates the drama (when the question predates it), the floor-bypassed
 * subscription, the seeded discovery messages and the command bookkeeping.
 * Decline: close the pending question with no side effects.
 */
async function handleSizeAcceptAnswer(
  ctx: CommandContext,
  pending: QqCommandRow,
  args: SizeAcceptArgs,
  action: 'accept' | 'decline',
): Promise<void> {
  if (action === 'decline') {
    updateCommand(pending.id, { state: 'declined' });
    updateCommand(ctx.command.id, { command: 'decline', state: 'done' });
    await reply(ctx, '好的，不下载了。');
    return;
  }
  await runWatchExecution(ctx, acceptedSizePlan(args, args.dramaId), pending.id);
}

/** `A、B、C` with a stable order; capped so long channel names stay readable. */
async function handleWatch(
  ctx: CommandContext,
  parsed: ParsedQqCommand,
): Promise<void> {
  const title = (parsed.dramaTitle ?? '').trim();
  if (title === '') {
    await reply(ctx, '用法：想看 <剧名>，例如「想看 繁花」。回复「帮助」查看说明。');
    updateCommand(ctx.command.id, { command: 'watch', state: 'invalid_args' });
    return;
  }
  // The async entry point already sent this ack before handing the work to the
  // background queue; the direct/legacy path still acks here.
  if (ctx.ackSent !== true) {
    await reply(ctx, `收到：想看《${title}》，我去找一下。`);
  }
  updateCommand(ctx.command.id, { command: 'watch', state: 'resolving' });

  const resolved = resolveDramaTitle(title);
  if (resolved.kind === 'ambiguous') {
    const lines = ['找到多部可能相关的剧，回复序号继续：'];
    resolved.candidates.forEach((drama, index) => {
      lines.push(`${index + 1}) ${drama.title}`);
    });
    lines.push('回复：选 1');
    await reply(ctx, lines.join('\n'));
    const candidates: ChoiceCandidate[] = resolved.candidates.map((drama) => ({
      kind: 'drama' as const,
      dramaId: drama.id,
      title: drama.title,
    }));
    updateCommand(ctx.command.id, {
      command: 'watch',
      state: 'awaiting_choice',
      pending: { kind: 'drama', candidates } satisfies ChoiceArgs,
    });
    return;
  }

  if (resolved.kind === 'matched') {
    await continueWatch(ctx, resolved.drama.id);
    return;
  }

  await startWatchForNewTitle(ctx, title);
}

/**
 * ADR 0004: scan first, persist later. A brand-new title only becomes a drama
 * after at least one source matched a resource; 0 hits stay zero-side-effect.
 *
 * This is the ONLY entry point that allows the zero-hit bot fallback (ADR-0008):
 * the user literally asked for a title nobody subscribed to yet.
 */
async function startWatchForNewTitle(ctx: CommandContext, title: string): Promise<void> {
  await runWatchPlan(ctx, { title, allowBotFallback: true });
}

/**
 * Thin adapter: one plan value → one execution → one reply. All ladder
 * branching lives in `planWatch`; all writes live in `executeWatchPlan`.
 * `allowBotFallback` default `false`: 选 N / source choice / existing-drama
 * continue are never allowed to ask the bot index (ADR-0008 G1).
 */
async function runWatchPlan(
  ctx: CommandContext,
  input: {
    title?: string;
    dramaId?: number;
    existing?: WatchSubscription;
    allowBotFallback?: boolean;
  },
): Promise<void> {
  const plan = await planWatch({ ...input, settings: ctx.settings });
  await runWatchExecution(ctx, plan);
}

/**
 * Every watch write returns its decided outcome here; the caller only switches
 * on `kind` and sends `reply`. Nothing about the decision (drama id,
 * subscription id, resume action) is re-derived or guessed from nullable fields.
 */
async function runWatchExecution(
  ctx: CommandContext,
  plan: WatchPlan,
  pendingCommandId?: number,
): Promise<WatchOutcome> {
  const watchCtx: WatchExecutionContext = {
    commandId: ctx.command.id,
    settings: ctx.settings,
    updateCommand: (patch) => updateCommand(ctx.command.id, patch),
    // Bot-fallback cooldown key (ADR-0008): one query per group + title per 60s.
    groupOpenId: ctx.msg.groupOpenId,
    replyContext: { text: ctx.msg.text ?? '', groupOpenId: ctx.msg.groupOpenId },
    ...(pendingCommandId === undefined
      ? {}
      : {
          updatePendingCommand: (patch: WatchCommandPatch) =>
            updateCommand(pendingCommandId, patch),
        }),
  };
  const outcome = await executeWatchPlan(watchCtx, plan);
  // The resume answer keeps its historic shape: one composed message, then the
  // optional "needs review" line as a separate reply.
  if (outcome.kind === 'resumed') {
    for (const line of outcome.reply) await reply(ctx, line);
    return outcome;
  }
  if (outcome.reply.length > 0) await reply(ctx, outcome.reply.join('\n'));
  return outcome;
}

/**
 * Existing drama: a stored subscription is resumed by the plan (enable → seed →
 * scan → outcome); without one the ladder decides (size question, coverage-first
 * auto-pick, subscribe or a zero-hit outcome).
 */
async function continueWatch(ctx: CommandContext, dramaId: number): Promise<void> {
  const existing = getSubscriptionForDrama(dramaId);
  updateCommand(ctx.command.id, { dramaId });
  // Never a bot fallback here: the drama already exists, and this path also serves
  // 选 N — ADR-0008 keeps the exception to a fresh `想看 X` only.
  await runWatchPlan(
    ctx,
    existing === null
      ? { dramaId, allowBotFallback: false }
      : { dramaId, existing, allowBotFallback: false },
  );
}

/* ----------------------------------------------------------- choice flow */

function findPendingChoice(groupOpenId: string): QqCommandRow | null {
  return (
    get<QqCommandRow>(
      `SELECT * FROM qq_commands
       WHERE group_openid = ? AND state IN ('awaiting_choice', 'awaiting_source_choice')
       ORDER BY id DESC LIMIT 1`,
      groupOpenId,
    ) ?? null
  );
}

/** Pending drama/source choice of a command (the codec also stores size questions). */
function pendingChoiceOf(commandId: number): ChoiceArgs | null {
  const question = loadPendingQuestion(commandId);
  return question !== null && question.kind !== 'size_accept' ? question : null;
}

/**
 * Candidate context handed to the LLM so a bare「第一个」/「选一」 can resolve to
 * the pending drama/source choice. Labels mirror contract §5.1.3.
 */
function pendingChoiceContext(
  groupOpenId: string,
): { kind: 'drama' | 'source'; labels: string[] } | null {
  const pending = findPendingChoice(groupOpenId);
  if (!pending) return null;
  const choice = pendingChoiceOf(pending.id);
  if (!choice || choice.candidates.length === 0) return null;
  const labels = choice.candidates.map((candidate, index) => {
    if (choice.kind === 'source') {
      const name = candidate.title ?? `来源 #${candidate.sourceId ?? index + 1}`;
      return `${name}（命中 ${candidate.matchedEpisodes ?? 0} 集）`;
    }
    return candidate.title ?? `候选 #${candidate.dramaId ?? index + 1}`;
  });
  return { kind: choice.kind, labels: labels.slice(0, 20) };
}

async function handleChoose(
  ctx: CommandContext,
  _parsed: ParsedQqCommand,
  index: number,
): Promise<void> {
  const pending = findPendingChoice(ctx.msg.groupOpenId);
  if (!pending || !PENDING_CHOICE_STATES.includes(pending.state)) {
    await reply(ctx, '现在没有等待选择的内容。发「想看 <剧名>」开始追剧。');
    updateCommand(ctx.command.id, { command: 'choose', state: 'nothing_pending' });
    return;
  }
  const choice = pendingChoiceOf(pending.id);
  if (!choice || choice.candidates.length === 0) {
    updateCommand(pending.id, { state: 'done' });
    await reply(ctx, '刚才的选择失效了，请重新发「想看 <剧名>」。');
    updateCommand(ctx.command.id, { command: 'choose', state: 'stale_choice' });
    return;
  }
  const candidate = choice.candidates[index - 1];
  if (!candidate) {
    await reply(ctx, `没有第 ${index} 个，请回复 选 1 到 选 ${choice.candidates.length}。`);
    updateCommand(ctx.command.id, { command: 'choose', state: 'invalid_choice' });
    return;
  }
  updateCommand(pending.id, { state: 'chosen' });
  updateCommand(ctx.command.id, { command: 'choose', state: 'chosen' });

  if (choice.kind === 'drama') {
    if (typeof candidate.dramaId !== 'number') {
      await reply(ctx, '刚才的选择失效了，请重新发「想看 <剧名>」。');
      updateCommand(ctx.command.id, { state: 'stale_choice' });
      return;
    }
    await continueWatch(ctx, candidate.dramaId);
    return;
  }

  // Source choice: bind the selected source and start the subscription.
  const dramaId = pending.drama_id ?? null;
  if (dramaId === null) {
    await reply(ctx, '刚才的选择失效了，请重新发「想看 <剧名>」。');
    updateCommand(ctx.command.id, { state: 'stale_choice' });
    return;
  }
  const drama = getDramaById(dramaId);
  if (typeof candidate.sourceId !== 'number') {
    await reply(ctx, '刚才的选择失效了，请重新发「想看 <剧名>」。');
    updateCommand(ctx.command.id, { state: 'stale_choice' });
    return;
  }
  const bind = await bindChosenSource(drama, ctx.settings, candidate.sourceId);
  // Same subscribe value the watch ladder produces: subscription, seed and 4K
  // fallback are executed in one place. The plan's `origin: 'chosen_source'`
  // carries the old source-choice behaviour: it never rewrites media_type.
  await runWatchExecution(ctx, sourceChoicePlan(drama.id, drama.title, bind));
}

/* ----------------------------------------------------------- status/help */

function latestGroupDramaId(groupOpenId: string): number | null {
  const row = get<{ drama_id: number | null }>(
    `SELECT drama_id FROM qq_commands
     WHERE group_openid = ? AND drama_id IS NOT NULL AND state = 'done'
     ORDER BY id DESC LIMIT 1`,
    groupOpenId,
  );
  return row?.drama_id ?? null;
}

function buildStatusAllowedNumbers(
  facts: Omit<QqStatusFacts, 'allowedNumbers'>,
  extraTexts: readonly string[],
): number[] {
  const allowed = new Set<number>();
  for (const value of [facts.archived, facts.active, facts.failed, facts.review]) {
    allowed.add(Math.trunc(value));
  }
  if (facts.missing !== null) allowed.add(Math.trunc(facts.missing));
  if (typeof facts.downloadableMissing === 'number') {
    allowed.add(Math.trunc(facts.downloadableMissing));
  }
  if (facts.total !== null) allowed.add(Math.trunc(facts.total));
  for (const text of [facts.title, facts.latestEpisode ?? '', ...extraTexts]) {
    for (const match of text.match(/\d+/g) ?? []) {
      allowed.add(Number.parseInt(match, 10));
    }
  }
  return [...allowed].sort((a, b) => a - b);
}

async function handleStatus(ctx: CommandContext, parsed: ParsedQqCommand): Promise<void> {
  updateCommand(ctx.command.id, { command: 'status', state: 'querying' });
  let dramaId: number | null = null;
  const query = (parsed.dramaTitle ?? '').trim();
  if (query !== '') {
    const resolved = resolveDramaTitle(query);
    if (resolved.kind === 'ambiguous') {
      const lines = ['找到多部可能相关的剧，请说得更具体一点：'];
      resolved.candidates.forEach((drama, index) => lines.push(`${index + 1}) ${drama.title}`));
      await reply(ctx, lines.join('\n'));
      updateCommand(ctx.command.id, { state: 'done' });
      return;
    }
    if (resolved.kind === 'new') {
      await reply(ctx, `还没找到「${query}」这部剧。发「想看 ${query}」就能开始追。`);
      updateCommand(ctx.command.id, { state: 'done' });
      return;
    }
    dramaId = resolved.drama.id;
  } else {
    dramaId = latestGroupDramaId(ctx.msg.groupOpenId);
  }
  if (dramaId === null) {
    await reply(ctx, '这个群还没有追剧记录。发「想看 <剧名>」开始追剧。');
    updateCommand(ctx.command.id, { state: 'done' });
    return;
  }
  const drama = getDramaById(dramaId);
  const coverage = computeDramaCoverage(dramaId);
  const taskRows = all<{ state: string; n: number }>(
    'SELECT state, COUNT(*) AS n FROM download_tasks WHERE drama_id = ? GROUP BY state',
    dramaId,
  );
  const counts = new Map(taskRows.map((row) => [row.state, Number(row.n)]));
  const active = IN_FLIGHT_TASK_STATES.reduce(
    (total, state) => total + (counts.get(state) ?? 0),
    0,
  );
  const failed = counts.get('failed') ?? 0;
  const review = counts.get('needs_review') ?? 0;
  const latest = get<{
    season_number: number;
    episode_number: number;
    air_date: string | null;
    part: number | null;
    archived_at: string;
  }>(
    `SELECT e.season_number, e.episode_number, e.air_date, e.part, m.archived_at
     FROM media_files m JOIN episodes e ON e.id = m.episode_id
     WHERE m.drama_id = ? AND m.verify_state != 'missing'
     ORDER BY m.archived_at DESC LIMIT 1`,
    dramaId,
  );
  // Date-named variety counts 期 and names the latest unit by date.
  const dateMode = coverage.mode === 'date';
  // Same value-gate as `progress.episodeLabel`: a synthetic date key (`202612032`)
  // is never a 集号 and never SxxEyy, even when `dramas.variety_format` is still
  // NULL (web-confirmed date candidate) — real 集号 stops at 9999.
  const latestDateUnit =
    !!latest &&
    (latest.episode_number > 9999 ||
      (coverage.mediaType === 'variety' && (dateMode || latest.air_date !== null)));
  const unit = dateMode ? '期' : '集';
  const lines = [`《${drama.title}》`];
  lines.push(`已入库：${coverage.have} ${unit}`);
  if (coverage.totalKnown) {
    lines.push(
      `缺${unit}：${coverage.missingTotal} ${unit}（可补 ${coverage.downloadableMissingCount} ${unit}）`,
    );
  } else {
    lines.push(
      dateMode ? '总期数还没登记，暂时算不出缺期。' : '总集数还没登记，暂时算不出缺集。',
    );
  }
  lines.push(`正在下载：${active} 个`);
  if (failed > 0) lines.push(`失败：${failed} 个`);
  if (review > 0) lines.push(`还有 ${review} 条我不太确定，之后可以在网页端确认。`);
  const latestEpisode = latest
    ? latestDateUnit
      ? // Date unit: name the 期 by date; rows without one fall back to a generic
        // word instead of printing the synthetic key.
        (formatAirDateUnitLabel(latest.air_date, latest.part) ?? '该期')
      : `S${String(latest.season_number).padStart(2, '0')}E${String(latest.episode_number).padStart(2, '0')}`
    : null;
  lines.push(`最近入库：${latestEpisode ?? '暂无'}`);
  // Wording only: the numbers come from these facts; the model may not invent any.
  const statusFacts: Omit<QqStatusFacts, 'allowedNumbers'> = {
    title: drama.title,
    archived: coverage.have,
    missing: coverage.totalKnown ? coverage.missingTotal : null,
    downloadableMissing: coverage.totalKnown ? coverage.downloadableMissingCount : null,
    active,
    failed,
    review,
    latestEpisode,
    total: coverage.totalKnown ? coverage.total : null,
  };
  const fallbackText = lines.join('\n');
  await replyWithChat(ctx, 'status', fallbackText, {
    ...statusFacts,
    allowedNumbers: buildStatusAllowedNumbers(statusFacts, lines),
  });
  updateCommand(ctx.command.id, { state: 'done', dramaId });
}

/* --------------------------------------------------------------- entry */

/**
 * Execute one validated intent through the existing whitelist. Only the six
 * intent kinds below are reachable: a malicious/incorrect model output cannot
 * trigger any operation outside the drama-tracking surface (§5.2).
 */
async function dispatchIntent(
  ctx: CommandContext,
  parsed: ParsedQqCommand,
  intent: QqIntent,
): Promise<void> {
  switch (intent.kind) {
    case 'watch':
      await handleWatch(ctx, { ...parsed, kind: 'watch', dramaTitle: intent.dramaTitle });
      return;
    case 'status':
      await handleStatus(ctx, { ...parsed, kind: 'status', dramaTitle: intent.dramaTitle });
      return;
    case 'help':
      updateCommand(ctx.command.id, { command: 'help', state: 'done' });
      await replyWithChat(ctx, 'help', QQ_HELP_TEXT);
      return;
    case 'choose':
      if (intent.choiceIndex === null) {
        updateCommand(ctx.command.id, { command: 'choose', state: 'invalid_args' });
        await reply(ctx, CHOOSE_FORMAT_REPLY);
        return;
      }
      await handleChoose(
        ctx,
        { ...parsed, kind: 'choose', choiceIndex: intent.choiceIndex },
        intent.choiceIndex,
      );
      return;
    case 'unsupported':
      updateCommand(ctx.command.id, { command: 'unsupported', state: 'unsupported' });
      await replyWithChat(ctx, 'unsupported', UNSUPPORTED_REPLY);
      return;
    case 'reject':
      updateCommand(ctx.command.id, { command: 'reject', state: 'rejected' });
      await replyWithChat(ctx, 'reject', REJECT_REPLY);
      return;
    default: {
      updateCommand(ctx.command.id, { command: 'unknown', state: 'done' });
      if (intent.source === 'fallback' && intent.error !== null) {
        // Explain the real reason in plain words; never echo the raw error text.
        // System errors stay deterministic — they are not a chat-wording problem.
        await reply(
          ctx,
          `${humanizeLlmFallbackReason(intent.error)}\n${FALLBACK_ACTIONS}`,
        );
      } else {
        await replyWithChat(ctx, 'unknown', UNKNOWN_REPLY);
      }
      return;
    }
  }
}

/* --------------------------------------------------------------- entry */

type PreparedCommand =
  | { kind: 'disabled' }
  | { kind: 'duplicate' }
  | {
      kind: 'ignored';
      command: QqCommandRow;
      parsed: ParsedQqCommand;
      ignored: NonNullable<QqWorkflowResult['ignored']>;
      state: string;
    }
  | {
      kind: 'rate_limited';
      command: QqCommandRow;
      parsed: ParsedQqCommand;
      settings: ReturnType<typeof getSettings>;
    }
  | {
      /** Dev-agent trigger (`/dev`, `开发`, `修复`): never enters the LLM intent layer. */
      kind: 'dev';
      command: QqCommandRow;
      dev: ParsedDevCommand;
      settings: ReturnType<typeof getSettings>;
    }
  | {
      kind: 'ready';
      command: QqCommandRow;
      parsed: ParsedQqCommand;
      settings: ReturnType<typeof getSettings>;
    };

/** Validation shared by every production message before any work starts. */
function prepareCommand(message: QqIncomingMessage): PreparedCommand {
  const settings = getSettings();
  if (!settings.qqBotEnabled) return { kind: 'disabled' };

  const group = upsertGroup(message);
  const { command, duplicate } = insertCommand(message);
  if (duplicate || !command) return { kind: 'duplicate' };

  const parsed = parseQqCommand(message.text ?? '');
  const allowlist = settings.qqBotGroupAllowlist ?? [];
  if (!group.allowed || (allowlist.length > 0 && !allowlist.includes(message.groupOpenId))) {
    updateCommand(command.id, {
      command: parsed.kind,
      state: 'ignored_group',
      error: '群不在白名单',
    });
    return {
      kind: 'ignored',
      command,
      parsed,
      ignored: group.allowed ? 'group_not_allowed' : 'group_disallowed',
      state: 'ignored_group',
    };
  }

  if (rateLimited(message, settings)) {
    return { kind: 'rate_limited', command, parsed, settings };
  }
  // Dev intake is recognized only after the existing dedupe/group-whitelist/
  // rate-limit gates. It is a separate command branch, never an LLM intent.
  if (looksLikeDevCommand(message.text ?? '')) {
    const dev = parseDevCommand(message.text ?? '', {
      hasPendingClarification: hasPendingClarificationForGroup(message.groupOpenId),
    });
    if (dev !== null) return { kind: 'dev', command, dev, settings };
  }
  return { kind: 'ready', command, parsed, settings };
}

/**
 * Analyse + execute one already validated command. Never throws; a failure is
 * answered with a plain-language sentence and audited.
 */
async function processCommand(
  ctx: CommandContext,
  parsed: ParsedQqCommand,
): Promise<QqCommandKind> {
  let kind = parsed.kind;
  try {
    // A pending size-floor question owns bare accept/decline replies. This check
    // runs BEFORE normal parsing/LLM; any other text falls through and leaves the
    // question open (plan §4.1).
    const pendingSize = findPendingSizeAccept(ctx.msg.groupOpenId);
    if (pendingSize !== null) {
      const action = sizeAcceptAction(ctx.msg.text ?? '');
      if (action !== null) {
        const loaded = loadPendingQuestion(pendingSize.id);
        const args = loaded !== null && loaded.kind === 'size_accept' ? loaded : null;
        if (args === null) {
          updateCommand(pendingSize.id, { state: 'done' });
          updateCommand(ctx.command.id, { command: 'unknown', state: 'done' });
          await reply(ctx, '刚才的小文件确认已经失效了，请重新发「想看 <剧名>」。');
        } else {
          await handleSizeAcceptAnswer(ctx, pendingSize, args, action);
        }
        return 'unknown';
      }
    }
    // Whitelist + rate limit already passed: only now may the LLM be called, so
    // ignored/throttled messages never cost a request (§5.1).
    const intent = await analyzeQqText({
      text: ctx.msg.text ?? '',
      groupOpenId: ctx.msg.groupOpenId,
      pendingChoice: pendingChoiceContext(ctx.msg.groupOpenId),
    });
    // Audit first: the typed intent never goes back to the group (§5.1.5).
    updateCommand(ctx.command.id, { intent });
    kind = intent.kind;
    if (intent.source === 'fallback') {
      // Sanitized error only — never the raw model output (§5.2 note).
      recordEvent({
        severity: 'warning',
        category: 'qq',
        message: 'QQ 指令 LLM 分析失败，已回退规则解析',
        refType: 'qq_command',
        refId: ctx.command.id,
        data: { error: intent.error },
      });
    }
    await dispatchIntent(ctx, parsed, intent);
  } catch (error) {
    const summary = errorSummary(error);
    updateCommand(ctx.command.id, { state: 'error', error: summary });
    await reply(ctx, '刚才处理时出了点问题，请稍后再试或发「帮助」。').catch(() => undefined);
    recordEvent({
      severity: 'error',
      category: 'qq',
      refType: 'qq_command',
      refId: ctx.command.id,
      message: `QQ 指令处理失败：${summary}`,
    });
  }
  return kind;
}

/** Immediate reply (ack / rate limit); falls back to active only on expiry. */
async function sendImmediateReply(
  message: QqIncomingMessage,
  commandId: number,
  text: string,
): Promise<boolean> {
  const clean = sanitizeReplyText(truncateReplyText(String(text ?? '')));
  if (clean === '') return false;
  const transport = getQqTransport();
  let result = await transport
    .reply({ groupOpenId: message.groupOpenId, messageId: message.messageId }, clean)
    .catch((error: unknown) => ({ ok: false, passive: true, error: errorSummary(error) }));
  if (!result.ok && isPassiveExpiredResult(result)) {
    // Expired msg_id: an active message is the only way to reach the group. The
    // ack has no extra policy, but it still respects the shared cooldown/quotas.
    const active = await sendActiveOnce({
      groupOpenId: message.groupOpenId,
      text: clean,
      commandId,
    });
    return active.outcome === 'sent';
  }
  const seq = recordReply(
    commandId,
    'passive',
    clean,
    result.ok === true,
    result.ok ? null : (result.error ?? '发送失败'),
  );
  updateCommand(commandId, { replyCount: seq });
  return result.ok === true;
}

/**
 * Production entry point (runtime): validate + ack immediately, then run the
 * binding/scanning/task work in a per-group serial queue. The result is pushed
 * as exactly one active final reply (migration 012 bookkeeping makes it
 * idempotent and retryable).
 */
export async function enqueueIncomingMessage(
  message: QqIncomingMessage,
): Promise<QqAsyncDispatchResult> {
  const prepared = prepareCommand(message);
  if (prepared.kind === 'disabled') {
    return { kind: 'unknown', commandId: null, ignored: 'disabled', acked: false, queued: false };
  }
  if (prepared.kind === 'duplicate') {
    return { kind: 'unknown', commandId: null, ignored: 'duplicate', acked: false, queued: false };
  }
  if (prepared.kind === 'ignored') {
    return {
      kind: prepared.parsed.kind,
      commandId: prepared.command.id,
      ignored: prepared.ignored,
      acked: false,
      queued: false,
    };
  }
  if (prepared.kind === 'rate_limited') {
    const acked = await sendImmediateReply(
      message,
      prepared.command.id,
      '操作太快了，请稍后再试。',
    );
    updateCommand(prepared.command.id, {
      command: prepared.parsed.kind,
      state: 'rate_limited',
      error: 'rate_limited',
    });
    return {
      kind: prepared.parsed.kind,
      commandId: prepared.command.id,
      ignored: 'rate_limited',
      acked,
      queued: false,
    };
  }

  if (prepared.kind === 'dev') {
    // Long dev work must never block the group's drama queue. Slice 1 only
    // acks and persists the job; `enqueueForGroup` / `finalizeCommand` are
    // intentionally skipped.
    const intake = await runDevIntake({
      message,
      commandId: prepared.command.id,
      parsed: prepared.dev,
      settings: prepared.settings,
    });
    const acked = await sendImmediateReply(message, prepared.command.id, intake.reply);
    updateCommand(prepared.command.id, { command: 'dev', state: 'done', error: null });
    return {
      kind: 'dev',
      commandId: prepared.command.id,
      acked,
      queued: false,
    };
  }

  const { command, parsed, settings } = prepared;
  const ackText =
    parsed.kind === 'watch' && parsed.dramaTitle !== null && parsed.dramaTitle.trim() !== ''
      ? `收到：想看《${parsed.dramaTitle.trim()}》，我去找一下。`
      : null;
  const acked = ackText !== null ? await sendImmediateReply(message, command.id, ackText) : false;

  // Keep the ack and the final result separate: the ack is passive/best-effort,
  // the final result is one active message regardless of how long the scan took.
  void enqueueForGroup(message.groupOpenId, async () => {
    const ctx: CommandContext = {
      msg: message,
      command,
      settings,
      replies: [],
      collect: true,
      ackSent: ackText !== null,
    };
    updateCommand(command.id, { command: parsed.kind, state: 'processing' });
    try {
      await processCommand(ctx, parsed);
    } catch (error) {
      // Order kept: the row first (the authoritative fact), then the event.
      markCommandError(command.id, error);
      auditCommandFailure(command.id, `QQ 指令后台处理失败：${errorSummary(error)}`);
    } finally {
      await finalizeCommand(command.id, ctx.replies);
    }
  }).catch((error: unknown) => {
    // Also reached when the DB is already closed (`finalizeCommand` /
    // `markCommandError` throwing): audit only while there is a database.
    auditCommandFailure(command.id, `QQ 指令后台任务异常：${errorSummary(error)}`);
  });

  return {
    kind: parsed.kind,
    commandId: command.id,
    acked,
    queued: true,
  };
}

/** Latest command rows for a group (used by tests/diagnostics). */
export function latestCommands(groupOpenId: string, limit = 5): QqCommandRow[] {
  return all<QqCommandRow>(
    'SELECT * FROM qq_commands WHERE group_openid = ? ORDER BY id DESC LIMIT ?',
    groupOpenId,
    limit,
  );
}
