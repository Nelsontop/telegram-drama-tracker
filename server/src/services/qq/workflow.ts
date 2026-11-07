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

import { all, get, getDb, run, transaction } from '../../db/index.ts';
import { recordEvent } from '../../events.ts';
import { nowIso } from '../../lib/util.ts';
import type { QqIncomingMessage } from './transport.ts';
import { getQqTransport } from './transport.ts';
import { getSettings, minDownloadSizeBytes } from '../settings.ts';
import { enqueueDramaMetadata } from '../metadata/queue.ts';
import {
  computeDramaCoverage,
  getSubscriptionForDrama,
  saveSubscription,
  updateDrama,
  type DramaDTO,
  type SubscriptionDTO,
} from '../catalog.ts';
import { formatAirDateLabel, resolveDramaVarietyFormat } from '../coverage.ts';
import {
  getBackfillPages,
  getInitialCatchupRemaining,
  requestImmediateScan,
  scanSubscriptionNow,
  seedDiscoveredMessages,
  seedSubscriptionBackfill,
  type ManualScanResult,
} from '../scheduler.ts';
import type { AttachmentInfo, WebMessage } from '../../adapters/types.ts';
import type { Quality } from '../matcher.ts';
import {
  bindSourceForDrama,
  bindToSource,
  scanMovieResourceHints,
  type BindCandidate,
  type BindInput,
  type BindResult,
  type MovieResourceHint,
  type SizeBlockedMatch,
} from './bind.ts';
import { createDramaForTitle, getDramaById, normalizeDramaTitle, resolveDramaTitle } from './resolve.ts';
import {
  normalizeCommandText,
  parseQqCommand,
  sanitizeReplyText,
  truncateReplyText,
  uniqueKeywords,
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
  composeQqUserReply,
  type QqChatIntent,
  type QqIntent,
  type QqReplyActionTaken,
  type QqReplyFacts,
  type QqStatusFacts,
} from './llm.ts';
import {
  isActiveBackoffResult,
  qqErrorCodeFromMessage,
  type QqSendFailure,
} from './official.ts';
import { retryTask as retryDownloadTask } from '../task-queue.ts';

const PASSIVE_REPLY_LIMIT = 5;
const COMMAND_WINDOW_MS = 60_000;
const FINAL_REPLY_MAX_ATTEMPTS_DEFAULT = 5;
const FINAL_REPLY_RETRY_MS_DEFAULT = 30_000;
const ACTIVE_BACKOFF_MS_DEFAULT = 30 * 60 * 1000;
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

function finalReplyMaxAttempts(): number {
  return Math.max(1, envMs('QQ_FINAL_REPLY_MAX_ATTEMPTS', FINAL_REPLY_MAX_ATTEMPTS_DEFAULT));
}

function finalReplyRetryMs(): number {
  return envMs('QQ_FINAL_REPLY_RETRY_MS', FINAL_REPLY_RETRY_MS_DEFAULT);
}

function activeBackoffMs(): number {
  return envMs('QQ_ACTIVE_BACKOFF_MS', ACTIVE_BACKOFF_MS_DEFAULT);
}

/** Plain-language quality label for user-visible replies (no p/i jargon). */
function qualityLabel(quality: string | null | undefined): string {
  switch (quality) {
    case '2160p':
      return '4K';
    case '1080p':
      return '1080P';
    case '720p':
      return '720P';
    case '480p':
      return '480P';
    default:
      return '实际可用';
  }
}

/* ------------------------------- task-19: existing-drama status-aware reply */

/** Task states that mean "something is already happening; do not start another". */
const ACTIVE_DOWNLOAD_STATES = new Set([
  'queued',
  'downloading',
  'verifying',
  'archiving',
  'waiting_network',
  'waiting_storage',
  'waiting_auth',
  'retry_scheduled',
]);

interface DramaTaskSummary {
  id: number;
  state: string;
  progress_bytes: number;
  total_bytes: number | null;
  error_code: string | null;
  target_quality: string | null;
  archive_phase: string | null;
  archive_progress_bytes: number;
  archive_total_bytes: number | null;
}

function latestDramaTask(dramaId: number): DramaTaskSummary | null {
  return (
    get<DramaTaskSummary>(
      `SELECT id, state, progress_bytes, total_bytes, error_code, target_quality,
              archive_phase, archive_progress_bytes, archive_total_bytes
         FROM download_tasks WHERE drama_id = ? ORDER BY id DESC LIMIT 1`,
      dramaId,
    ) ?? null
  );
}

/**
 * "已入库" count: complete units only (plan §6.2). A split-期 with only some
 * segments archived must not be reported as downloaded; `computeDramaCoverage`
 * already applies the expected-segment rule (and date-mode 期 counting).
 */
function countArchivedMedia(dramaId: number): number {
  return computeDramaCoverage(dramaId).have;
}

/** Read the facts a status-aware reply is allowed to mention (contract §5.4). */
function buildDramaReplyFacts(
  dramaId: number,
  subscription: SubscriptionDTO,
  actionTaken: QqReplyActionTaken,
): QqReplyFacts {
  const drama = getDramaById(dramaId);
  const coverage = computeDramaCoverage(dramaId);
  const latest = latestDramaTask(dramaId);
  const downloadPercent =
    latest !== null && latest.progress_bytes > 0 && latest.total_bytes !== null && latest.total_bytes > 0
      ? Math.min(100, Math.round((latest.progress_bytes / latest.total_bytes) * 100))
      : null;
  // task-23: while archiving, the meaningful progress is the media-library copy
  // (download itself is already 100%), so replies must not say "下载 100%".
  const archiving = latest !== null && (latest.state === 'archiving' || latest.archive_phase !== null);
  const archivePercent =
    latest !== null &&
    latest.archive_total_bytes !== null &&
    latest.archive_total_bytes > 0 &&
    latest.archive_progress_bytes >= 0
      ? Math.min(100, Math.round((latest.archive_progress_bytes / latest.archive_total_bytes) * 100))
      : null;
  const progressPercent = archiving ? archivePercent : downloadPercent;
  // Date-named variety speaks in 期; the wording is driven by these facts.
  const dateMode = coverage.mode === 'date';
  return {
    title: drama.title,
    mediaType: readDramaMediaType(dramaId),
    ...(dateMode
      ? {
          dateMode: true,
          dates: actionTaken === 'already_done' ? coverage.archivedDates : coverage.missingDates,
        }
      : {}),
    archivedCount: countArchivedMedia(dramaId),
    totalKnown: coverage.totalKnown,
    missingTotal: coverage.totalKnown ? coverage.missingTotal : null,
    downloadableMissing: coverage.totalKnown ? coverage.downloadableMissingCount : null,
    quality: latest?.target_quality ?? subscription.qualityPref ?? null,
    latestTask:
      latest === null
        ? null
        : {
            state: latest.state,
            progressPercent,
            archivePhase: latest.archive_phase ?? null,
            archiveProgressPercent: archivePercent,
            archiveTotalBytes: latest.archive_total_bytes ?? null,
            error: latest.error_code ?? null,
          },
    actionTaken,
  };
}

/** Compose (LLM first, deterministic template on failure) and send the reply. */
async function replyFromDramaFacts(
  ctx: CommandContext,
  dramaId: number,
  subscription: SubscriptionDTO,
  actionTaken: QqReplyActionTaken,
): Promise<{ source: 'llm' | 'template'; facts: QqReplyFacts }> {
  const facts = buildDramaReplyFacts(dramaId, subscription, actionTaken);
  const composed = await composeQqUserReply({
    text: ctx.msg.text ?? '',
    groupOpenId: ctx.msg.groupOpenId,
    facts,
  });
  await reply(ctx, composed.text);
  return { source: composed.source, facts };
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
 * Map a sanitized LLM failure reason to a sentence ordinary users understand
 * (contract §5.3). The raw error/正文/密钥 never reaches the group.
 */
function humanizeLlmFallbackReason(error: string | null): string {
  const value = String(error ?? '');
  if (/超时|timeout/i.test(value)) return '刚才联网分析超时了，请再发一次试试。';
  if (/HTTP\s*40[13]|Invalid credential|鉴权|unauthorized/i.test(value)) {
    return 'AI 助手的登录凭据失效了，请在网页设置里重新填写 API Key。';
  }
  if (/HTTP\s*429|限流|rate.?limit/i.test(value)) return 'AI 助手太忙了，请稍后再试。';
  if (/HTTP\s*5\d\d|网络|请求失败|响应/i.test(value)) {
    return 'AI 助手暂时连不上，请稍后再试。';
  }
  return '我刚才没听清楚，请换一种说法或再发一次试试。';
}

/** Fixed replies for the intent-layer outcomes (contract §5.2). */
const UNSUPPORTED_REPLY =
  '这个追剧操作暂不支持。QQ 群只开放：想看 <剧名> / 状态 [剧名] / 选 N / 帮助；其它追剧操作请到网页端处理。';
const REJECT_REPLY =
  '我只处理追剧相关的操作，不做其它事情。\n可以发「想看 <剧名>」「状态 [剧名]」「选 N」或「帮助」。';

const LIVE_QUEUE_STATES = [
  'queued',
  'downloading',
  'verifying',
  'archiving',
  'waiting_network',
  'waiting_storage',
  'waiting_auth',
  'retry_scheduled',
];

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
   * Pending question state (migration 021). Reply facts are audited in
   * `args_json`, which no longer carries pending state.
   */
  pending_kind: string | null;
  pending_action: string | null;
  pending_title: string | null;
  pending_source_id: number | null;
  pending_source_title: string | null;
  pending_size_floor_bytes: number | null;
  pending_drama_id: number | null;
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

export interface QqDeliveryStats {
  pending: number;
  sending: number;
  failed: number;
  sent: number;
  skipped: number;
  oldestPendingAt: string | null;
}

interface ChoiceCandidate {
  kind: 'drama' | 'source';
  dramaId?: number;
  title?: string;
  sourceId?: number;
  matchedEpisodes?: number;
  bestQuality?: string | null;
  qualityFallback?: boolean;
}

interface ChoiceArgs {
  kind: 'drama' | 'source';
  candidates: ChoiceCandidate[];
}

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
    pending?: ChoiceArgs | SizeAcceptArgs | null;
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
    if (patch.pending !== undefined) {
      for (const [column, value] of pendingScalarColumns(patch.pending)) {
        // `pendingAction` above wins when both are supplied.
        if (column === 'pending_action' && patch.pendingAction !== undefined) continue;
        sets.push(`${column} = ?`);
        params.push(value);
      }
    }
    sets.push('updated_at = ?');
    params.push(nowIso());
    params.push(commandId);
    run(`UPDATE qq_commands SET ${sets.join(', ')} WHERE id = ?`, ...params);
    // `qq_command_tasks` is the only storage for the command's task ids.
    if (patch.taskIds !== undefined) replaceCommandTasks(commandId, patch.taskIds);
    if (patch.pending !== undefined) replacePending(commandId, patch.pending);
  };
  // Scalars + child rows of a pending question must land together.
  if (getDb().isTransaction) apply();
  else transaction(apply);
}

/** Scalar columns of `qq_commands` owned by the pending question. */
function pendingScalarColumns(
  pending: ChoiceArgs | SizeAcceptArgs | null,
): Array<[string, string | number | null]> {
  if (pending !== null && pending.kind === 'size_accept') {
    return [
      ['pending_kind', 'size_accept'],
      ['pending_action', null],
      ['pending_title', pending.title],
      ['pending_source_id', pending.sourceId],
      ['pending_source_title', pending.sourceTitle],
      ['pending_size_floor_bytes', pending.sizeFloorBytes],
      ['pending_drama_id', pending.dramaId],
    ];
  }
  return [
    ['pending_kind', pending === null ? null : pending.kind],
    ['pending_action', null],
    ['pending_title', null],
    ['pending_source_id', null],
    ['pending_source_title', null],
    ['pending_size_floor_bytes', null],
    ['pending_drama_id', null],
  ];
}

const PENDING_CHILD_TABLES = [
  'qq_command_choices',
  'qq_command_size_episodes',
  'qq_command_size_messages',
  'qq_command_size_attachments',
] as const;

function clearPendingChildren(commandId: number): void {
  for (const table of PENDING_CHILD_TABLES) {
    run(`DELETE FROM ${table} WHERE command_id = ?`, commandId);
  }
}

/**
 * Rewrites the child rows of a pending question (`sort_order` = array index,
 * `message_order` = index in the messages array). Caller owns the transaction.
 */
function replacePending(commandId: number, pending: ChoiceArgs | SizeAcceptArgs | null): void {
  clearPendingChildren(commandId);
  if (pending === null) return;
  if (pending.kind === 'size_accept') {
    pending.episodes.forEach((episode, index) => {
      const sizeBytes =
        typeof episode.sizeBytes === 'number' && Number.isFinite(episode.sizeBytes)
          ? Math.trunc(episode.sizeBytes)
          : 0;
      run(
        `INSERT INTO qq_command_size_episodes
           (command_id, sort_order, season, episode, quality, size_bytes, file_name)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        commandId,
        index,
        Math.trunc(episode.season),
        Math.trunc(episode.episode),
        episode.quality ?? null,
        sizeBytes,
        typeof episode.fileName === 'string' ? episode.fileName : '',
      );
    });
    pending.messages.forEach((message, messageOrder) => {
      run(
        `INSERT INTO qq_command_size_messages
           (command_id, sort_order, message_key, link, text, posted_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        commandId,
        messageOrder,
        String(message.messageKey ?? ''),
        typeof message.link === 'string' ? message.link : null,
        String(message.text ?? ''),
        String(message.postedAt ?? ''),
      );
      (message.attachments ?? []).forEach((attachment, sortOrder) => {
        run(
          `INSERT INTO qq_command_size_attachments
             (command_id, message_order, sort_order, attachment_key, file_name, size_bytes, mime_type)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          commandId,
          messageOrder,
          sortOrder,
          String(attachment.attachmentKey ?? ''),
          String(attachment.fileName ?? ''),
          typeof attachment.sizeBytes === 'number' && Number.isFinite(attachment.sizeBytes)
            ? Math.trunc(attachment.sizeBytes)
            : null,
          attachment.mimeType ?? null,
        );
      });
    });
    return;
  }
  pending.candidates.forEach((candidate, index) => {
    run(
      `INSERT INTO qq_command_choices
         (command_id, sort_order, kind, drama_id, title, source_id, matched_episodes,
          best_quality, quality_fallback)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      commandId,
      index,
      candidate.kind,
      typeof candidate.dramaId === 'number' ? candidate.dramaId : null,
      candidate.title ?? null,
      typeof candidate.sourceId === 'number' ? candidate.sourceId : null,
      typeof candidate.matchedEpisodes === 'number' ? candidate.matchedEpisodes : null,
      candidate.bestQuality ?? null,
      // `undefined`/`null` means "key absent"; 0/false stays explicit.
      candidate.qualityFallback === undefined || candidate.qualityFallback === null
        ? null
        : candidate.qualityFallback
          ? 1
          : 0,
    );
  });
}

/** Rebuilds the pending drama/source choice from columns + child rows. */
function loadChoiceArgs(commandId: number): ChoiceArgs | null {
  const row = get<{ pending_kind: string | null }>(
    'SELECT pending_kind FROM qq_commands WHERE id = ?',
    commandId,
  );
  const kind = row?.pending_kind;
  if (kind !== 'drama' && kind !== 'source') return null;
  const rows = all<{
    kind: string;
    drama_id: number | null;
    title: string | null;
    source_id: number | null;
    matched_episodes: number | null;
    best_quality: string | null;
    quality_fallback: number | null;
  }>(
    `SELECT kind, drama_id, title, source_id, matched_episodes, best_quality, quality_fallback
       FROM qq_command_choices WHERE command_id = ? ORDER BY sort_order ASC`,
    commandId,
  );
  const candidates: ChoiceCandidate[] = rows.map((item) => {
    const candidate: ChoiceCandidate = {
      kind: item.kind === 'drama' || item.kind === 'source' ? item.kind : kind,
    };
    // Absent keys never come back as explicit null/undefined keys (wire shape).
    if (item.drama_id !== null) candidate.dramaId = Number(item.drama_id);
    if (item.title !== null) candidate.title = item.title;
    if (item.source_id !== null) candidate.sourceId = Number(item.source_id);
    if (item.matched_episodes !== null) {
      candidate.matchedEpisodes = Number(item.matched_episodes);
    }
    if (item.best_quality !== null) candidate.bestQuality = item.best_quality;
    if (item.quality_fallback !== null) {
      candidate.qualityFallback = Number(item.quality_fallback) !== 0;
    }
    return candidate;
  });
  return { kind, candidates };
}

/** Rebuilds a pending size-floor question from columns + child rows. */
function loadSizeAcceptArgs(commandId: number): SizeAcceptArgs | null {
  const row = get<{
    pending_kind: string | null;
    pending_title: string | null;
    pending_source_id: number | null;
    pending_source_title: string | null;
    pending_size_floor_bytes: number | null;
    pending_drama_id: number | null;
  }>(
    `SELECT pending_kind, pending_title, pending_source_id, pending_source_title,
            pending_size_floor_bytes, pending_drama_id
       FROM qq_commands WHERE id = ?`,
    commandId,
  );
  if (!row || row.pending_kind !== 'size_accept') return null;
  const title = (row.pending_title ?? '').trim();
  if (title === '') return null;
  if (row.pending_source_id === null || !Number.isInteger(row.pending_source_id)) return null;

  const episodes: SizeBlockedMatch[] = all<{
    season: number;
    episode: number;
    quality: string | null;
    size_bytes: number | null;
    file_name: string;
  }>(
    `SELECT season, episode, quality, size_bytes, file_name
       FROM qq_command_size_episodes WHERE command_id = ? ORDER BY sort_order ASC`,
    commandId,
  ).map((item) => ({
    season: Number(item.season),
    episode: Number(item.episode),
    quality: item.quality as Quality | null,
    sizeBytes: Number(item.size_bytes ?? 0) > 0 ? Number(item.size_bytes) : 0,
    fileName: item.file_name,
  }));
  if (episodes.length === 0) return null;

  const attachmentsByMessage = new Map<number, AttachmentInfo[]>();
  for (const attachment of all<{
    message_order: number;
    attachment_key: string;
    file_name: string;
    size_bytes: number | null;
    mime_type: string | null;
  }>(
    `SELECT message_order, attachment_key, file_name, size_bytes, mime_type
       FROM qq_command_size_attachments
      WHERE command_id = ? ORDER BY message_order ASC, sort_order ASC`,
    commandId,
  )) {
    const list = attachmentsByMessage.get(Number(attachment.message_order)) ?? [];
    list.push({
      attachmentKey: attachment.attachment_key,
      fileName: attachment.file_name,
      sizeBytes: attachment.size_bytes === null ? null : Number(attachment.size_bytes),
      mimeType: attachment.mime_type,
    });
    attachmentsByMessage.set(Number(attachment.message_order), list);
  }

  const messages: WebMessage[] = all<{
    sort_order: number;
    message_key: string;
    link: string | null;
    text: string;
    posted_at: string;
  }>(
    `SELECT sort_order, message_key, link, text, posted_at
       FROM qq_command_size_messages WHERE command_id = ? ORDER BY sort_order ASC`,
    commandId,
  ).map((item) => ({
    messageKey: item.message_key,
    link: item.link,
    text: item.text,
    postedAt: item.posted_at,
    attachments: attachmentsByMessage.get(Number(item.sort_order)) ?? [],
  }));

  return {
    kind: 'size_accept',
    title,
    sourceId: Number(row.pending_source_id),
    sourceTitle: row.pending_source_title ?? '',
    sizeFloorBytes:
      Number(row.pending_size_floor_bytes ?? 0) > 0
        ? Number(row.pending_size_floor_bytes)
        : 0,
    dramaId: row.pending_drama_id === null ? null : Number(row.pending_drama_id),
    episodes,
    messages,
  };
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
  const seqRow = get<{ seq: number }>(
    'SELECT COALESCE(MAX(msg_seq), 0) + 1 AS seq FROM qq_replies WHERE command_id = ?',
    commandId,
  );
  const seq = Number(seqRow?.seq ?? 1);
  run(
    `INSERT INTO qq_replies (command_id, msg_seq, kind, text, ok, error, sent_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    commandId,
    seq,
    kind,
    text,
    ok ? 1 : 0,
    error,
    nowIso(),
  );
  return seq;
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
  const transport = getQqTransport();
  if (passiveCount >= PASSIVE_REPLY_LIMIT) {
    // Passive window exhausted: fall back to one throttled active message.
    const since = new Date(nowMs() - COMMAND_WINDOW_MS).toISOString();
    const recentActive = get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM qq_replies r JOIN qq_commands c ON c.id = r.command_id WHERE r.kind = 'active' AND c.group_openid = ? AND r.sent_at >= ?",
      ctx.msg.groupOpenId,
      since,
    );
    if (Number(recentActive?.n ?? 0) > 0) {
      recordReply(ctx.command.id, 'active', clean, false, '主动消息节流');
      return false;
    }
    const result = await transport
      .sendActive(ctx.msg.groupOpenId, clean)
      .catch((error: unknown) => ({ ok: false, error: errorSummary(error) }));
    recordReply(ctx.command.id, 'active', clean, result.ok === true, result.ok ? null : result.error ?? '发送失败');
    if (result.ok) ctx.replies.push(clean);
    return result.ok === true;
  }
  const result = await transport
    .reply({ groupOpenId: ctx.msg.groupOpenId, messageId: ctx.msg.messageId }, clean)
    .catch((error: unknown) => ({ ok: false, error: errorSummary(error) }));
  const seq = recordReply(ctx.command.id, 'passive', clean, result.ok === true, result.ok ? null : result.error ?? '发送失败');
  updateCommand(ctx.command.id, { replyCount: seq });
  if (result.ok) ctx.replies.push(clean);
  return result.ok === true;
}

/* ------------------------------------------------ final reply delivery (P3) */

/**
 * Active-message backoff per group. Mirrors progress.ts: 40034105 (no active
 * permission) / 40034100 (active quota) stop active pushes for 30 minutes.
 * Pending final replies stay in the DB and are retried after the cooldown.
 */
const activeBackoffUntil = new Map<string, number>();
const activeBackoffNoted = new Set<string>();
let finalReplyFlusher: ReturnType<typeof setInterval> | null = null;

function isPassiveExpiredResult(result: { ok: boolean; error?: string }): boolean {
  const enriched = result as QqSendFailure;
  if (enriched.errorKind === 'passive_expired' || enriched.errorCode === '40034005') return true;
  return qqErrorCodeFromMessage(result.error) === 40034005;
}

function sendFailureMessage(result: { ok: boolean; error?: string }): string {
  return sanitizeReplyText(result.error ?? '发送失败', 200);
}

function markActiveBackoff(groupOpenId: string): void {
  const now = Date.now();
  const wasActive = (activeBackoffUntil.get(groupOpenId) ?? 0) > now;
  activeBackoffUntil.set(groupOpenId, now + activeBackoffMs());
  if (wasActive || activeBackoffNoted.has(groupOpenId)) return;
  activeBackoffNoted.add(groupOpenId);
  try {
    recordEvent({
      severity: 'warning',
      category: 'qq',
      message: 'qq.final_reply_deferred',
      data: {
        type: 'qq.final_reply_deferred',
        groupOpenId,
        backoffMs: activeBackoffMs(),
      },
    });
  } catch {
    /* observability must never break delivery */
  }
}

function activeBackoffRemaining(groupOpenId: string): number {
  return Math.max(0, (activeBackoffUntil.get(groupOpenId) ?? 0) - Date.now());
}

/**
 * Deliver the single final reply for a command. Idempotent: a command whose
 * `final_reply_sent` is 1 (or whose row is already in `sending`) is never sent
 * again. Failures stay `pending` with bounded attempts, or become `failed`
 * (observable + event) once the cap is reached.
 */
export async function deliverFinalReply(commandId: number): Promise<
  'sent' | 'deferred' | 'retry' | 'failed' | 'skipped' | 'busy' | 'missing'
> {
  const row = get<QqCommandRow>('SELECT * FROM qq_commands WHERE id = ?', commandId);
  if (!row) return 'missing';
  if (Number(row.final_reply_sent) !== 0 || row.final_reply_state === 'sent') return 'sent';
  const text = sanitizeReplyText(String(row.final_reply_text ?? ''));
  if (text === '') {
    run(
      `UPDATE qq_commands
          SET final_reply_sent = 1, final_reply_state = 'skipped', final_reply_at = ?, updated_at = ?
        WHERE id = ? AND final_reply_sent = 0`,
      nowIso(),
      nowIso(),
      commandId,
    );
    return 'skipped';
  }
  const now = Date.now();
  const nextAt = row.final_reply_next_at ? Date.parse(row.final_reply_next_at) : 0;
  if (Number.isFinite(nextAt) && nextAt > now) return 'deferred';
  const backoffMs = activeBackoffRemaining(row.group_openid);
  if (backoffMs > 0) {
    run(
      `UPDATE qq_commands SET final_reply_state = 'pending', final_reply_next_at = ?, updated_at = ?
        WHERE id = ? AND final_reply_sent = 0`,
      new Date(now + backoffMs).toISOString(),
      nowIso(),
      commandId,
    );
    return 'deferred';
  }

  // Claim the row so concurrent flushers/duplicate events cannot double-send.
  const claimed = run(
    `UPDATE qq_commands SET final_reply_state = 'sending', updated_at = ?
      WHERE id = ? AND final_reply_sent = 0 AND final_reply_state != 'sending'`,
    nowIso(),
    commandId,
  );
  if (claimed.changes === 0) return 'busy';

  const attempts = Number(row.final_reply_attempts ?? 0) + 1;
  const transport = getQqTransport();
  const result = await transport
    .sendActive(row.group_openid, text)
    .catch((error: unknown) => ({ ok: false, error: errorSummary(error) }));
  if (result.ok === true) {
    run(
      `UPDATE qq_commands
          SET final_reply_sent = 1, final_reply_state = 'sent', final_reply_attempts = ?,
              final_reply_error = NULL, final_reply_at = ?, final_reply_next_at = NULL, updated_at = ?
        WHERE id = ?`,
      attempts,
      nowIso(),
      nowIso(),
      commandId,
    );
    recordReply(commandId, 'active', text, true, null);
    activeBackoffNoted.delete(row.group_openid);
    return 'sent';
  }

  const error = sendFailureMessage(result);
  if (isActiveBackoffResult(result)) {
    markActiveBackoff(row.group_openid);
    run(
      `UPDATE qq_commands
          SET final_reply_state = 'pending', final_reply_attempts = ?, final_reply_error = ?,
              final_reply_next_at = ?, updated_at = ?
        WHERE id = ?`,
      attempts,
      error,
      new Date(Date.now() + activeBackoffMs()).toISOString(),
      nowIso(),
      commandId,
    );
    return 'deferred';
  }

  if (attempts >= finalReplyMaxAttempts()) {
    run(
      `UPDATE qq_commands
          SET final_reply_state = 'failed', final_reply_attempts = ?, final_reply_error = ?,
              final_reply_next_at = NULL, updated_at = ?
        WHERE id = ?`,
      attempts,
      error,
      nowIso(),
      commandId,
    );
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
          attempts,
          groupOpenId: row.group_openid,
        },
      });
    } catch {
      /* observability must never break delivery */
    }
    return 'failed';
  }

  run(
    `UPDATE qq_commands
        SET final_reply_state = 'pending', final_reply_attempts = ?, final_reply_error = ?,
            final_reply_next_at = ?, updated_at = ?
      WHERE id = ?`,
    attempts,
    error,
    new Date(Date.now() + finalReplyRetryMs()).toISOString(),
    nowIso(),
    commandId,
  );
  return 'retry';
}

/** Persist the collected background replies as this command's final message. */
async function finalizeCommand(commandId: number, replies: string[]): Promise<void> {
  const text = sanitizeReplyText(truncateReplyText(replies.join('\n')));
  if (text === '') {
    run(
      `UPDATE qq_commands
          SET final_reply_sent = 1, final_reply_state = 'skipped', final_reply_at = ?, updated_at = ?
        WHERE id = ? AND final_reply_sent = 0`,
      nowIso(),
      nowIso(),
      commandId,
    );
    return;
  }
  run(
    `UPDATE qq_commands
        SET final_reply_text = ?, final_reply_state = 'pending', final_reply_next_at = NULL, updated_at = ?
      WHERE id = ? AND final_reply_sent = 0`,
    text,
    nowIso(),
    commandId,
  );
  await deliverFinalReply(commandId);
}

/** Retry due pending final replies (called by the runtime timer and tests). */
export async function flushPendingFinalReplies(limit = 20): Promise<number> {
  const due = all<{ id: number }>(
    `SELECT id FROM qq_commands
      WHERE final_reply_sent = 0 AND final_reply_state = 'pending'
        AND (final_reply_next_at IS NULL OR final_reply_next_at <= ?)
      ORDER BY id ASC LIMIT ?`,
    nowIso(),
    limit,
  );
  let delivered = 0;
  for (const row of due) {
    const outcome = await deliverFinalReply(row.id);
    if (outcome === 'sent' || outcome === 'skipped') delivered += 1;
  }
  return delivered;
}

/** Start the periodic retry loop (runtime start). Idempotent; returns stop. */
export function startFinalReplyFlusher(): () => void {
  // A crash during send leaves rows in `sending`; no live sender exists now.
  run(
    `UPDATE qq_commands SET final_reply_state = 'pending', updated_at = ?
      WHERE final_reply_sent = 0 AND final_reply_state = 'sending'`,
    nowIso(),
  );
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
  const row = get<{
    pending: number;
    sending: number;
    failed: number;
    sent: number;
    skipped: number;
    oldest: string | null;
  }>(
    `SELECT
       SUM(CASE WHEN final_reply_sent = 0 AND final_reply_state = 'pending' THEN 1 ELSE 0 END) AS pending,
       SUM(CASE WHEN final_reply_sent = 0 AND final_reply_state = 'sending' THEN 1 ELSE 0 END) AS sending,
       SUM(CASE WHEN final_reply_sent = 0 AND final_reply_state = 'failed' THEN 1 ELSE 0 END) AS failed,
       SUM(CASE WHEN final_reply_sent = 1 AND final_reply_state != 'skipped' THEN 1 ELSE 0 END) AS sent,
       SUM(CASE WHEN final_reply_state = 'skipped' THEN 1 ELSE 0 END) AS skipped,
       MIN(CASE WHEN final_reply_sent = 0 THEN created_at END) AS oldest
     FROM qq_commands`,
  );
  return {
    pending: Number(row?.pending ?? 0),
    sending: Number(row?.sending ?? 0),
    failed: Number(row?.failed ?? 0),
    sent: Number(row?.sent ?? 0),
    skipped: Number(row?.skipped ?? 0),
    oldestPendingAt: row?.oldest ?? null,
  };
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

/** Reset in-memory delivery/queue state between tests. */
export function resetQqWorkflowStateForTests(): void {
  stopFinalReplyFlusher();
  groupQueues.clear();
  groupQueueDepth.clear();
  activeBackoffUntil.clear();
  activeBackoffNoted.clear();
}

/**
 * Test-only: rewrite the recorded task ids of a command exactly like the watch
 * flow does (`qq_command_tasks`). Used to prove that a duplicate update replaces
 * the rows instead of appending stale ones.
 */
export function setCommandTaskIdsForTests(commandId: number, taskIds: number[]): void {
  updateCommand(commandId, { taskIds });
}

function otherDramaTitles(excludeId: number): string[] {
  const rows = all<{ id: number; title: string; alias: string | null }>(
    `SELECT d.id AS id, d.title AS title, a.alias AS alias
       FROM dramas d
       LEFT JOIN drama_aliases a ON a.drama_id = d.id
      WHERE d.id != ?
      ORDER BY d.id ASC, a.sort_order ASC`,
    excludeId,
  );
  const titles: string[] = [];
  for (const row of rows) {
    titles.push(row.title);
    if (typeof row.alias === 'string' && row.alias !== '') titles.push(row.alias);
  }
  return titles.slice(0, 20);
}

function subscriptionInputFrom(
  sub: SubscriptionDTO,
  overrides: Partial<SubscriptionDTO> = {},
): {
  sourceId: number;
  include: string[];
  exclude: string[];
  qualityPref: SubscriptionDTO['qualityPref'];
  startEpisode: number | null;
  scheduleIntervalSeconds: number;
  timezone: string;
  enabled: boolean;
  allowSmallFiles: boolean;
} {
  return {
    sourceId: overrides.sourceId ?? sub.sourceId,
    include: overrides.include ?? sub.include,
    exclude: overrides.exclude ?? sub.exclude,
    qualityPref:
      overrides.qualityPref !== undefined ? overrides.qualityPref : sub.qualityPref,
    startEpisode: overrides.startEpisode !== undefined ? overrides.startEpisode : sub.startEpisode,
    scheduleIntervalSeconds:
      overrides.scheduleIntervalSeconds ?? sub.scheduleIntervalSeconds,
    timezone: overrides.timezone ?? sub.timezone,
    enabled: overrides.enabled ?? sub.enabled,
    allowSmallFiles: overrides.allowSmallFiles ?? sub.allowSmallFiles,
  };
}

interface CandidateStats {
  matched: number;
  needsReview: number;
  episodes: number;
}

function candidateStats(subscriptionId: number): CandidateStats {
  const matched = get<{ n: number }>(
    "SELECT COUNT(DISTINCT COALESCE(season_number, 1) || 'x' || episode_number) AS n FROM candidates WHERE subscription_id = ? AND verdict = 'matched' AND episode_number IS NOT NULL",
    subscriptionId,
  );
  const needsReview = get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM candidates WHERE subscription_id = ? AND verdict = 'needs_review'",
    subscriptionId,
  );
  return {
    matched: Number(matched?.n ?? 0),
    needsReview: Number(needsReview?.n ?? 0),
    episodes: Number(matched?.n ?? 0),
  };
}

const QQ_WATCH_BACKFILL_PAGES_DEFAULT = 5;
const QQ_WATCH_BACKFILL_PAGES_MAX = 20;

/**
 * How many older pages a QQ watch may read on its *first* catch-up. Read at
 * call time so tests can tune it; a stale/blank value keeps the default.
 */
function qqWatchBackfillPages(): number {
  const raw = process.env.QQ_WATCH_BACKFILL_PAGES;
  if (raw === undefined || raw.trim() === '') return QQ_WATCH_BACKFILL_PAGES_DEFAULT;
  const value = Number(raw);
  if (!Number.isFinite(value)) return QQ_WATCH_BACKFILL_PAGES_DEFAULT;
  return Math.min(QQ_WATCH_BACKFILL_PAGES_MAX, Math.max(0, Math.trunc(value)));
}

/**
 * Seed messages of a search-first bind (slice 4). Only *search* hits qualify: a
 * bind that needed the legacy 2-page history fallback means the keyword search
 * found nothing, so the first-creation catch-up stays in charge (user decision).
 */
function seedMessagesFromBind(bind: BindResult): WebMessage[] {
  if (bind.usedFallbackScan) return [];
  return bind.matchedMessages;
}

/** Drama alias cap (mirrors the catalog/QQ title limits). */
const MAX_DRAMA_ALIASES = 20;

/**
 * Persist the translation keywords that actually produced a search hit as drama
 * aliases. The scheduler re-runs the VS03 matcher, whose title gate only accepts
 * `dramas.title` + `drama_aliases`; without this a translated-only post
 * (`Old Drama 第1集`) would be excluded when the seed is ingested and on every
 * later scan. Only real search hits may write aliases — the legacy history
 * fallback must not inject translated names into the library.
 */
function persistSearchAliases(drama: DramaDTO, bind: BindResult): DramaDTO {
  if (bind.usedFallbackScan) return drama;
  const translationKeywords = Array.isArray(bind.translation?.keywords)
    ? bind.translation.keywords
    : [];
  if (translationKeywords.length === 0) return drama;
  const matchedKeys = new Set(
    bind.matchedKeywords
      .map((keyword) => normalizeDramaTitle(keyword))
      .filter((key) => key !== ''),
  );
  const seen = new Set(
    [drama.title, ...drama.aliases]
      .map((alias) => normalizeDramaTitle(alias))
      .filter((key) => key !== ''),
  );
  const additions: string[] = [];
  for (const raw of translationKeywords) {
    const keyword = String(raw ?? '').trim();
    const key = normalizeDramaTitle(keyword);
    if (keyword === '' || key === '') continue;
    // Only keywords the search actually matched may become aliases.
    if (!matchedKeys.has(key)) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    additions.push(keyword);
  }
  if (additions.length === 0) return drama;

  const aliases = [...drama.aliases, ...additions].slice(0, MAX_DRAMA_ALIASES);
  if (aliases.length === drama.aliases.length) return drama;
  const updated = updateDrama(drama.id, { aliases });
  recordEvent({
    category: 'qq',
    refType: 'drama',
    refId: drama.id,
    message: '已补充剧集搜索别名',
    data: { aliases: additions, matchedKeywords: bind.matchedKeywords },
  });
  return updated;
}

/**
 * Oldest numeric Telegram message id in the seed, or `null` when every key is
 * non-numeric (mock/fixture data). The hourly backfill continues from *older*
 * than this position instead of re-sweeping from the channel head.
 */
function oldestNumericMessageKey(messages: WebMessage[]): string | null {
  let oldest: number | null = null;
  for (const message of messages) {
    const raw = String(message.messageKey ?? '').trim();
    if (!/^\d+$/.test(raw)) continue;
    const value = Number(raw);
    if (!Number.isSafeInteger(value)) continue;
    if (oldest === null || value < oldest) oldest = value;
  }
  return oldest === null ? null : String(oldest);
}

async function scanSafely(
  subscriptionId: number,
  options: { queueMissing?: boolean; backfillPages?: number; seedMessages?: WebMessage[] } = {},
): Promise<{ scan: ManualScanResult | null; error: string | null }> {
  try {
    // task-12: read the newest page here. The source cursor belongs to the
    // scheduled old-history sweep and may already point *older* than the messages
    // bind just matched; reusing it would leave the subscription with 0 tasks.
    // A first-creation catch-up is in progress: only confirm the head here (no
    // backfill pages), the scheduler ticks sweep the older history in batches.
    const firstCatchUp = getBackfillPages(subscriptionId) === 0;
    const seed = options.seedMessages ?? [];
    const scan = await scanSubscriptionNow(subscriptionId, {
      queueMissing: options.queueMissing ?? true,
      fromLatest: true,
      backfillPages: options.backfillPages ?? (firstCatchUp ? qqWatchBackfillPages() : 1),
      // Search hits seed this scan: they are ingested and queued immediately,
      // and the 100-page catch-up is skipped (slice 4).
      ...(seed.length > 0 ? { seedMessages: seed } : {}),
    });
    return { scan, error: null };
  } catch (error) {
    return { scan: null, error: errorSummary(error) };
  }
}

/* ------------------------------------------------------------ watch flow */

/* ------------------------------------------------------ media type / metadata */

const DEFAULT_METADATA_BIND_WAIT_MS = 8_000;
const MAX_METADATA_BIND_WAIT_MS = 60_000;

type DramaMediaType = 'tv' | 'variety' | 'movie' | 'unknown';

/**
 * Metadata enrichment for a newly created drama, mirroring the web
 * `POST /api/dramas` path. Returns the queue promise so the watch flow can wait a
 * bounded time for the movie/tv classification; synchronous failures (queue
 * module unavailable/misconfigured) resolve to `null` instead of throwing.
 */
function enqueueMetadataForNewDrama(dramaId: number): Promise<unknown> | null {
  try {
    return enqueueDramaMetadata(dramaId).catch(() => undefined);
  } catch {
    /* background enrichment must never affect the reply path */
    return null;
  }
}

/** Bounded metadata wait; overridable for tests (QQ_METADATA_WAIT_MS). */
function metadataBindWaitMs(): number {
  const raw = process.env.QQ_METADATA_WAIT_MS;
  // `Number('')` is 0 — an unset/blank variable must fall back to the default.
  if (raw === undefined || raw.trim() === '') return DEFAULT_METADATA_BIND_WAIT_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return DEFAULT_METADATA_BIND_WAIT_MS;
  return Math.min(MAX_METADATA_BIND_WAIT_MS, Math.trunc(value));
}

/**
 * Wait at most `QQ_METADATA_WAIT_MS` (default 8s) for metadata before binding.
 * A timeout, provider failure or disabled queue simply continues immediately.
 */
async function waitForMetadataBeforeBind(promise: Promise<unknown> | null): Promise<void> {
  if (!promise) return;
  const waitMs = metadataBindWaitMs();
  if (waitMs <= 0) return;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      promise.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/** Read `dramas.media_type` (read-only); absent/legacy values mean unknown. */
function readDramaMediaType(dramaId: number): DramaMediaType {
  const row = get<{ media_type: string | null }>(
    'SELECT media_type FROM dramas WHERE id = ?',
    dramaId,
  );
  const value = row?.media_type;
  return value === 'movie'
    ? 'movie'
    : value === 'variety'
      ? 'variety'
      : value === 'tv'
        ? 'tv'
        : 'unknown';
}

function mediaTypeLabel(mediaType: 'tv' | 'variety' | 'movie'): string {
  if (mediaType === 'movie') return '电影';
  if (mediaType === 'variety') return '综艺节目';
  return '电视剧';
}

/**
 * Persist an auto-detected media type only while the drama is still `unknown`
 * (CAS: a concurrent/user-set tv/movie is never overwritten). Audited so the
 * inference can be reviewed later.
 */
function backfillInferredMediaType(
  dramaId: number,
  inferred: 'tv' | 'variety' | 'movie',
  bind: BindResult,
): boolean {
  try {
    const updated = run(
      `UPDATE dramas SET media_type = ?, updated_at = ? WHERE id = ? AND media_type = 'unknown'`,
      inferred,
      nowIso(),
      dramaId,
    );
    if (updated.changes === 0) return false;
    recordEvent({
      category: 'metadata',
      refType: 'drama',
      refId: dramaId,
      message: `根据来源资源自动识别媒体类型：${mediaTypeLabel(inferred)}`,
      data: {
        dramaId,
        inferred,
        sourceTitle: bind.sourceTitle,
        examples: bind.movieHints.flatMap((hint) => hint.examples).slice(0, 3),
      },
    });
    return true;
  } catch {
    return false;
  }
}

function bindInputForDrama(
  drama: { id: number; title: string; aliases: string[]; totalEpisodes: number | null },
  mediaType: DramaMediaType,
  settings: ReturnType<typeof getSettings>,
): BindInput {
  return {
    dramaTitle: drama.title,
    aliases: drama.aliases,
    totalEpisodes: drama.totalEpisodes,
    defaultSourceId: settings.qqDefaultSourceId,
    preferredQuality: settings.qqDefaultQuality as Quality,
    otherDramaTitles: otherDramaTitles(drama.id),
    mediaType,
  };
}

function bindInputForNewTitle(
  title: string,
  mediaType: DramaMediaType,
  settings: ReturnType<typeof getSettings>,
): BindInput {
  return {
    dramaTitle: title,
    aliases: [],
    totalEpisodes: null,
    defaultSourceId: settings.qqDefaultSourceId,
    preferredQuality: settings.qqDefaultQuality as Quality,
    otherDramaTitles: [],
    mediaType,
  };
}

/** Which rule set produced a bind hit (`unknown` when nothing was inferred). */
function bindMediaType(bind: BindResult): DramaMediaType {
  return bind.inferredMediaType ?? 'unknown';
}

/**
 * Re-run search-first discovery against an existing subscription's source. Used
 * while a first-creation catch-up is still pending: the caller persists matched
 * translation aliases / merges keywords when the hit is real, then seeds the
 * scan; a search miss (or an error) keeps the catch-up. Never throws.
 */
async function searchSeedForExistingSource(
  drama: { id: number; title: string; aliases: string[]; totalEpisodes: number | null },
  mediaType: DramaMediaType,
  settings: ReturnType<typeof getSettings>,
  sourceId: number,
): Promise<BindResult | null> {
  try {
    const bind = await bindToSource(bindInputForDrama(drama, mediaType, settings), sourceId);
    if (bind.status !== 'bound' || bind.sourceId !== sourceId) return null;
    return bind;
  } catch {
    return null;
  }
}

/**
 * No-resource reply. ADR 0004: a watch that finds 0 resources must not create a
 * drama/subscription/task, so the wording says "没找到" instead of "已经记下".
 */
function buildNoMatchLines(
  title: string,
  scannedCount: number,
  failedCount: number,
  movieHintCount: number,
): string[] {
  const lines: string[] = [];
  if (scannedCount > 0) {
    lines.push(
      `没找到《${title}》。我看了现有的 ${scannedCount} 个频道，暂时没找到它；可能是频道还没收录，或剧名不太一样，补充频道后再发「想看 ${title}」试试。`,
    );
  } else {
    lines.push(
      `没找到《${title}》：还没有可用的频道。请先在网页端「来源管理」添加频道，然后再发「想看 ${title}」。`,
    );
  }
  if (failedCount > 0) {
    lines.push(`其中 ${failedCount} 个频道暂时打不开，稍后我会再试。`);
  }
  if (movieHintCount > 0) {
    lines.push(
      `另外发现有 ${movieHintCount} 个没有集号的电影文件。如果《${title}》是电影，请在网页端把它的类型改成「电影」后再发一次。`,
    );
  }
  return lines;
}

/* --------------------------------------- multi-source auto-pick (slice B) */

/**
 * A near-tie bind (`ambiguous`) is no longer a question: `bind.candidates` is
 * already ordered by matched episodes desc → quality desc → source id asc
 * (`resultFromCandidates`), which is the user-confirmed "coverage first" rule.
 * Promote the first hit to a regular `bound` result; `candidates` keeps the
 * full ordered list for the audit trail.
 */
function autoPickSource(bind: BindResult): BindResult {
  const top = bind.candidates[0];
  if (bind.status !== 'ambiguous' || top === undefined) return bind;
  return {
    ...bind,
    status: 'bound',
    sourceId: top.sourceId,
    sourceTitle: top.sourceTitle,
    matchedEpisodes: top.matchedEpisodes,
    matched: top.matched,
    sizeBlocked: top.sizeBlocked,
    sizeBlockedMessages: top.sizeBlockedMessages,
    bestQuality: top.bestQuality,
    qualityFallback: top.qualityFallback,
    matchedMessages: top.matchedMessages,
    matchedKeywords: top.matchedKeywords,
    search: top.search,
    usedFallbackScan: top.usedFallbackScan,
    candidates: bind.candidates,
  };
}

/* ------------------------------------------- size-floor acceptance (slice C) */

interface SizeAcceptArgs {
  kind: 'size_accept';
  title: string;
  sourceId: number;
  sourceTitle: string;
  sizeFloorBytes: number;
  /** Set when the question came from an existing drama (`continueWatch`). */
  dramaId: number | null;
  episodes: SizeBlockedMatch[];
  /**
   * The discovery messages themselves (serializable WebMessage shape). Storing
   * them lets acceptance ingest the exact posts even when they are far outside
   * the initial catch-up window.
   */
  messages: WebMessage[];
}

/** Bounded pending payload: 95 posts are fine, thousands are not. */
const MAX_SIZE_ACCEPT_MESSAGES = 500;

/** Plain JSON copy of the discovery messages (no adapter objects/functions). */
function serializeSizeBlockedMessages(messages: WebMessage[]): WebMessage[] {
  const seen = new Set<string>();
  const result: WebMessage[] = [];
  for (const message of messages) {
    if (typeof message?.messageKey !== 'string' || seen.has(message.messageKey)) continue;
    seen.add(message.messageKey);
    result.push({
      messageKey: message.messageKey,
      link: message.link ?? null,
      text: String(message.text ?? ''),
      postedAt: String(message.postedAt ?? ''),
      attachments: (message.attachments ?? []).map((attachment) => ({
        attachmentKey: String(attachment.attachmentKey ?? ''),
        fileName: String(attachment.fileName ?? ''),
        sizeBytes:
          typeof attachment.sizeBytes === 'number' && Number.isFinite(attachment.sizeBytes)
            ? attachment.sizeBytes
            : null,
        mimeType: attachment.mimeType ?? null,
      })),
    });
    if (result.length >= MAX_SIZE_ACCEPT_MESSAGES) break;
  }
  return result;
}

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

/** Source offering the most below-floor episodes (ties keep the earlier source). */
function pickSizeBlockedCandidate(bind: BindResult): BindCandidate | null {
  let best: BindCandidate | null = null;
  for (const candidate of bind.candidates) {
    if (candidate.sizeBlocked.length === 0) continue;
    if (best === null || candidate.sizeBlocked.length > best.sizeBlocked.length) {
      best = candidate;
    }
  }
  return best;
}

function megabytesLabel(bytes: number): number {
  return Math.max(1, Math.round(bytes / (1024 * 1024)));
}

function buildSizeFloorPrompt(
  title: string,
  episodes: SizeBlockedMatch[],
  sizeFloorBytes: number,
): string {
  const sizes = episodes
    .map((episode) => episode.sizeBytes)
    .filter((size) => Number.isFinite(size) && size > 0);
  const minMb = megabytesLabel(sizes.length > 0 ? Math.min(...sizes) : 0);
  const maxMb = megabytesLabel(sizes.length > 0 ? Math.max(...sizes) : 0);
  const floorMb = megabytesLabel(sizeFloorBytes);
  return `《${title}》找到了 ${episodes.length} 集，但每集约 ${minMb}–${maxMb} MB，低于当前 ${floorMb}MB 下载下限。接受这些小文件并开始下载吗？回复「接受」或「取消」。`;
}

/** Ask before creating anything: no subscription until the user accepts. */
async function promptSizeAccept(
  ctx: CommandContext,
  title: string,
  candidate: BindCandidate,
  dramaId: number | null = null,
): Promise<void> {
  const args: SizeAcceptArgs = {
    kind: 'size_accept',
    title,
    sourceId: candidate.sourceId,
    sourceTitle: candidate.sourceTitle,
    sizeFloorBytes: minDownloadSizeBytes(),
    dramaId,
    episodes: candidate.sizeBlocked.map((episode) => ({ ...episode })),
    messages: serializeSizeBlockedMessages(candidate.sizeBlockedMessages),
  };
  await reply(ctx, buildSizeFloorPrompt(title, args.episodes, args.sizeFloorBytes));
  updateCommand(ctx.command.id, {
    state: 'awaiting_size_accept',
    pending: args,
  });
}

/**
 * Accept: create (or reuse) the drama, save the subscription with the temporary
 * floor bypass, re-ingest the discovery messages and request a scan (the
 * scheduler restores the floor once its catch-up batch is queued).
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

  let drama: DramaDTO;
  if (args.dramaId !== null) {
    // The question came from `continueWatch`: the drama already exists.
    drama = getDramaById(args.dramaId);
  } else {
    drama = createDramaForTitle(args.title, 'QQ 群');
    // Same bounded metadata wait as the normal new-title flow.
    await waitForMetadataBeforeBind(enqueueMetadataForNewDrama(drama.id));
  }
  updateCommand(pending.id, { dramaId: drama.id });

  const subscription = saveSubscription(drama.id, {
    sourceId: args.sourceId,
    include: uniqueKeywords([drama.title, ...drama.aliases]).slice(0, 12),
    exclude: [],
    qualityPref: null,
    startEpisode: 1,
    scheduleIntervalSeconds: ctx.settings.schedulerIntervalSeconds,
    timezone: ctx.settings.timezone,
    enabled: true,
    allowSmallFiles: true,
  });
  // Re-ingest exactly what discovery found. The 100-page catch-up cannot be
  // relied on for old posts (e.g. 2024 uploads); these messages are ingested
  // under the new subscription (matcher floor disabled, quality null) and their
  // episodes are queued immediately. The scheduled catch-up still runs later
  // for other content; task idempotency keys prevent duplicates.
  if (args.messages.length > 0) {
    seedDiscoveredMessages(subscription.id, args.messages, { queueMissing: true });
  }
  requestImmediateScan(subscription.id);

  await reply(ctx, `好的，已接受小文件，正在为你回补/下载《${drama.title}》…`);
  updateCommand(pending.id, {
    state: 'done',
    dramaId: drama.id,
    subscriptionId: subscription.id,
    pendingAction: 'accept',
  });
  updateCommand(ctx.command.id, {
    command: 'accept',
    state: 'done',
    dramaId: drama.id,
    subscriptionId: subscription.id,
  });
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
 */
async function startWatchForNewTitle(ctx: CommandContext, title: string): Promise<void> {
  const settings = ctx.settings;
  // 1) Resource discovery against the existing pipeline, before any DB write.
  const probeInput = bindInputForNewTitle(title, 'unknown', settings);
  let bind = await bindSourceForDrama(probeInput);

  const scannedCount = bind.candidates.length;
  if (bind.status === 'no_sources') {
    await reply(ctx, `没找到《${title}》：还没有可用的频道。请先在网页端「来源管理」添加频道，然后再发「想看 ${title}」。`);
    updateCommand(ctx.command.id, { state: 'no_source', error: 'no_sources' });
    return;
  }
  // Only below-floor matches: ask instead of saying "not found", and create no
  // drama/subscription until the user accepts (slice C). A matched candidate
  // always wins — that source is auto-picked without asking (slice B).
  if (bind.matchedEpisodes === 0) {
    const sizeBlocked = pickSizeBlockedCandidate(bind);
    if (sizeBlocked !== null) {
      await promptSizeAccept(ctx, title, sizeBlocked);
      return;
    }
  }
  if (bind.status === 'no_match' || bind.candidates.length === 0) {
    const failedCount = bind.candidates.filter(
      (candidate) => typeof candidate.scanError === 'string' && candidate.scanError !== '',
    ).length;
    const movieHintCount = bind.movieHints.reduce((sum, hint) => sum + hint.count, 0);
    await reply(
      ctx,
      buildNoMatchLines(title, scannedCount, failedCount, movieHintCount).join('\n'),
    );
    updateCommand(ctx.command.id, { state: 'no_match', error: 'no_match' });
    return;
  }

  // 2) Hits exist: now the drama may be created. Enrichment keeps its bounded
  // wait; a metadata-classified type may require one more bind with that rule set.
  const created = createDramaForTitle(title, 'QQ 群');
  updateCommand(ctx.command.id, { dramaId: created.id });
  await waitForMetadataBeforeBind(enqueueMetadataForNewDrama(created.id));

  const metadataType = readDramaMediaType(created.id);
  const hitType = bindMediaType(bind);
  if (
    metadataType !== 'unknown' &&
    hitType !== 'unknown' &&
    metadataType !== hitType
  ) {
    bind = await bindSourceForDrama(
      bindInputForNewTitle(created.title, metadataType, settings),
    );
    if (bind.status === 'no_match' || bind.status === 'no_sources') {
      const failedCount = bind.candidates.filter(
        (candidate) => typeof candidate.scanError === 'string' && candidate.scanError !== '',
      ).length;
      const scanned = bind.candidates.length;
      await reply(
        ctx,
        buildNoMatchLines(created.title, scanned, failedCount, 0).join('\n'),
      );
      updateCommand(ctx.command.id, { state: 'no_match', error: 'no_match' });
      return;
    }
  }

  const inferred =
    bind.inferredMediaType !== null && metadataType === 'unknown'
      ? bind.inferredMediaType
      : null;
  const inferredApplied =
    inferred !== null ? backfillInferredMediaType(created.id, inferred, bind) : false;

  // Near-tie source hits never ask: coverage first (see `autoPickSource`).
  const autoPick =
    bind.status === 'ambiguous' ? { consideredSources: bind.candidates.length } : null;
  const picked = autoPick !== null ? autoPickSource(bind) : bind;
  await startSubscriptionForSource(
    ctx,
    created.id,
    picked,
    inferredApplied ? inferred : null,
    autoPick,
  );
}

async function continueWatch(ctx: CommandContext, dramaId: number): Promise<void> {
  const drama = getDramaById(dramaId);
  const settings = ctx.settings;
  updateCommand(ctx.command.id, { dramaId: drama.id });
  const mediaType = readDramaMediaType(drama.id);

  // 1) Existing subscription: enable + catch up.
  const existing = getSubscriptionForDrama(drama.id);
  if (existing) {
    const sub = saveSubscription(
      drama.id,
      subscriptionInputFrom(existing, {
        enabled: true,
        qualityPref: existing.qualityPref ?? settings.qqDefaultQuality,
      }),
    );
    // task-19: keep scanning (fromLatest) so new episodes/resources are found,
    // then answer from the REAL state instead of a fixed template. While the
    // first-creation catch-up is pending this only confirms the head; the
    // scheduler sweep keeps creating tasks afterwards.
    const catchUpPending = getInitialCatchupRemaining(sub.id) > 0;
    // Slice 4: while the first-creation catch-up is pending, one search-first
    // re-bind against the subscription's own source can locate the older
    // episodes. A real hit persists its matched translation aliases (the
    // scheduler's title gate only reads title+aliases) and merges the matched
    // keywords into the subscription rule, then seeds this scan. A search miss
    // (or an error) keeps the existing bounded catch-up unchanged.
    let seed: WebMessage[] = [];
    if (catchUpPending) {
      const rebound = await searchSeedForExistingSource(drama, mediaType, settings, sub.sourceId);
      if (rebound !== null && !rebound.usedFallbackScan) {
        persistSearchAliases(drama, rebound);
        const include = uniqueKeywords([...sub.include, ...rebound.matchedKeywords]).slice(0, 12);
        if (include.length > sub.include.length) {
          saveSubscription(drama.id, subscriptionInputFrom(sub, { include, enabled: true }));
        }
        seed = rebound.matchedMessages;
        if (seed.length > 0) seedSubscriptionBackfill(sub.id, oldestNumericMessageKey(seed));
      }
    }
    const { scan, error } = await scanSafely(
      sub.id,
      catchUpPending
        ? {
            queueMissing: true,
            backfillPages: 0,
            ...(seed.length > 0 ? { seedMessages: seed } : {}),
          }
        : {},
    );
    // Catch-up is not finished in one scan: keep the subscription due so the
    // next scheduler tick continues the bounded backfill instead of waiting a
    // full schedule interval.
    requestImmediateScan(sub.id);
    const stats = candidateStats(sub.id);
    if (error) {
      // The sanitized error stays in the command audit; the group sees plain text.
      const replyInfo = await replyFromDramaFacts(ctx, drama.id, sub, 'scan_failed');
      updateCommand(ctx.command.id, {
        state: 'scan_failed',
        subscriptionId: sub.id,
        error,
        factsJson: JSON.stringify({ source: replyInfo.source, action: 'scan_failed' }),
      });
      return;
    }
    const archivedCount = countArchivedMedia(drama.id);
    const coverage = computeDramaCoverage(drama.id);
    const latest = latestDramaTask(drama.id);
    const tasksCreated = scan?.tasksCreated ?? 0;
    const complete =
      mediaType === 'movie'
        ? archivedCount > 0
        : coverage.have > 0 && coverage.totalKnown && coverage.missingTotal === 0;

    let action: QqReplyActionTaken;
    let retriedTaskId: number | null = null;
    if (complete) {
      action = 'already_done';
    } else if ((scan?.initialCatchupRemaining ?? 0) > 0) {
      // First-creation sweep still running: tasks are queued only when it ends.
      action = 'catching_up';
    } else if (tasksCreated > 0) {
      action = 'started';
    } else if (latest !== null && ACTIVE_DOWNLOAD_STATES.has(latest.state)) {
      action = 'active';
    } else if (latest !== null && (latest.state === 'failed' || latest.state === 'cancelled')) {
      // The failed task occupies its idempotency key, so the scan above could not
      // create a new one (tasksCreated=0). Reuse it via retry (budgets reset).
      const retried = retryDownloadTask(latest.id);
      action = retried.ok ? 'retried' : 'retry_failed';
      if (retried.ok) retriedTaskId = latest.id;
    } else {
      action = 'no_candidate';
    }

    const replyInfo = await replyFromDramaFacts(ctx, drama.id, sub, action);
    if (stats.needsReview > 0) {
      await reply(ctx, `还有 ${stats.needsReview} 条我不太确定，之后可以在网页端确认。`);
    }
    updateCommand(ctx.command.id, {
      state: 'done',
      subscriptionId: sub.id,
      taskIds: retriedTaskId !== null ? [retriedTaskId] : (scan?.taskIds ?? []),
      error: null,
      factsJson: JSON.stringify({
        source: replyInfo.source,
        action,
        archivedCount,
        latestTaskState: latest?.state ?? null,
        latestTaskId: latest?.id ?? null,
        retriedTaskId,
        tasksCreated,
      }),
    });
    return;
  }

  // 2) Existing drama but no subscription: bind a source automatically.
  const bindInput = bindInputForDrama(drama, mediaType, settings);
  const bind = await bindSourceForDrama(bindInput);
  // task-11: `unknown` dramas may have been recognized as tv/movie from the
  // scanned resources. Persist it with a CAS update (never overrides a user-set
  // type) and keep using this very bind result for the subscription.
  const inferred =
    bind.inferredMediaType !== null && mediaType === 'unknown' ? bind.inferredMediaType : null;
  const inferredApplied =
    inferred !== null ? backfillInferredMediaType(drama.id, inferred, bind) : false;

  if (bind.status === 'no_sources') {
    await reply(
      ctx,
      `没找到《${drama.title}》：还没有可用的频道。请先在网页端「来源管理」添加频道，然后再发「想看 ${drama.title}」。`,
    );
    updateCommand(ctx.command.id, { state: 'no_source', error: 'no_sources' });
    return;
  }
  if (bind.status === 'no_match') {
    // Only below-floor hits: ask before creating a subscription (slice C).
    const sizeBlocked = bind.matchedEpisodes === 0 ? pickSizeBlockedCandidate(bind) : null;
    if (sizeBlocked !== null) {
      await promptSizeAccept(ctx, drama.title, sizeBlocked, drama.id);
      return;
    }
    const scanned = bind.candidates;
    const failed = scanned.filter(
      (candidate) => typeof candidate.scanError === 'string' && candidate.scanError !== '',
    );
    // Fallback explanation for movie-only resources: the `unknown` path already
    // scanned movie rules inside bind(); explicitly-tv dramas get one extra scan.
    const hints =
      bind.movieHints.length > 0
        ? bind.movieHints
        : mediaType === 'tv'
          ? await scanMovieResourceHints(bindInput).catch((): MovieResourceHint[] => [])
          : [];
    const movieHintCount = hints.reduce((sum, hint) => sum + hint.count, 0);
    await reply(
      ctx,
      buildNoMatchLines(drama.title, scanned.length, failed.length, movieHintCount).join('\n'),
    );
    updateCommand(ctx.command.id, { state: 'no_match', error: 'no_match' });
    return;
  }
  if (bind.status === 'ambiguous') {
    // Near-tie source hits never ask: coverage first (see `autoPickSource`).
    await startSubscriptionForSource(
      ctx,
      drama.id,
      autoPickSource(bind),
      inferredApplied ? inferred : null,
      { consideredSources: bind.candidates.length },
    );
    return;
  }

  await startSubscriptionForSource(ctx, drama.id, bind, inferredApplied ? inferred : null);
}

async function startSubscriptionForSource(
  ctx: CommandContext,
  dramaId: number,
  bind: BindResult,
  inferredMediaType: 'tv' | 'variety' | 'movie' | null = null,
  autoPick: { consideredSources: number } | null = null,
): Promise<void> {
  let drama = getDramaById(dramaId);
  const settings = ctx.settings;
  if (bind.status !== 'bound' || typeof bind.sourceId !== 'number') {
    // ADR 0004: no matched resources means no subscription.
    await reply(ctx, `没找到《${drama.title}》可以下载的资源，暂时不建追剧。`);
    updateCommand(ctx.command.id, { state: 'no_match', error: 'no_match' });
    return;
  }
  // A real search hit may only be findable through a translated/original title.
  // Persist those keywords as drama aliases *before* the subscription rule and
  // the seed scan: the scheduler's title gate reads title+aliases only, so
  // without this the seeded messages (and future translated posts) are excluded.
  drama = persistSearchAliases(drama, bind);
  const selected = bind.candidates.find((candidate) => candidate.sourceId === bind.sourceId);
  // Slice 4: the keywords that produced the search hits join the subscription
  // rule so later sweeps recognize the same posts (cap 12 to keep it bounded).
  const keywords = uniqueKeywords([
    drama.title,
    ...drama.aliases,
    ...bind.matchedKeywords,
  ]).slice(0, 12);
  let qualityPref: SubscriptionDTO['qualityPref'] =
    bind.qualityFallback || selected?.qualityFallback
      ? null
      : (settings.qqDefaultQuality as SubscriptionDTO['qualityPref']);
  let sub = saveSubscription(drama.id, {
    sourceId: bind.sourceId as number,
    include: keywords,
    exclude: [],
    qualityPref,
    startEpisode: 1,
    scheduleIntervalSeconds: settings.schedulerIntervalSeconds,
    timezone: settings.timezone,
    enabled: true,
  });

  // Search-first seed (slice 4): the keyword search already located the older
  // episodes, so anchor the hourly backfill at the oldest hit and ingest those
  // messages in the first scan. `runSubscription` then skips the 100-page
  // first-creation catch-up and queues every discovered gap immediately.
  const seed = seedMessagesFromBind(bind);
  if (seed.length > 0) seedSubscriptionBackfill(sub.id, oldestNumericMessageKey(seed));

  // Without a seed a new subscription may have an initial catch-up pending (up to
  // `INITIAL_CATCHUP_PAGES` older pages). Its first scan only confirms the head:
  // the scheduler sweep finds the older episodes and queues every task in one
  // batch when it ends. The scan itself queues tasks when the channel already
  // fits in the newest page (nothing older to sweep, or a search seed).
  let { scan, error } = await scanSafely(sub.id, {
    backfillPages: 0,
    ...(seed.length > 0 ? { seedMessages: seed } : {}),
  });
  let stats = candidateStats(sub.id);
  let fallback = bind.qualityFallback || selected?.qualityFallback || false;
  let fallbackQuality: string | null = bind.bestQuality ?? selected?.bestQuality ?? null;

  // 4K produced no candidates at scan time → rescan once without a quality
  // preference and explain the downgrade (research §0 / task requirement).
  // With the catch-up pending no task exists yet, so candidate matches are what
  // proves the quality filter wrong. Movies have no episode numbers, so
  // `stats.matched` is always 0 there and they never take this path. The seed is
  // passed again: dropping the candidates would otherwise lose the old hits.
  if (!fallback && !error && readDramaMediaType(drama.id) !== 'movie' && stats.matched === 0) {
    qualityPref = null;
    sub = saveSubscription(drama.id, subscriptionInputFrom(sub, { qualityPref: null, enabled: true }));
    // Candidates were judged against the 4K rule; drop them so the rescan can
    // re-evaluate the same messages without the quality filter.
    run('DELETE FROM candidates WHERE subscription_id = ?', sub.id);
    const rescan = await scanSafely(sub.id, {
      backfillPages: 0,
      ...(seed.length > 0 ? { seedMessages: seed } : {}),
    });
    scan = rescan.scan;
    error = rescan.error;
    stats = candidateStats(sub.id);
    if (stats.matched > 0) fallback = true;
  }

  // Same catch-up hand-off as the existing-subscription path: the next tick
  // continues any remaining backfill immediately.
  requestImmediateScan(sub.id);

  // User-visible wording stays plain: no source names, hit counts, task counts or
  // media-type jargon (contract §5.3). Technical details live in the audit JSON.
  const tasksCreated = scan?.tasksCreated ?? 0;
  const catchUpRemaining = scan?.initialCatchupRemaining ?? 0;
  const effectiveQuality = fallback ? fallbackQuality : qualityPref;
  // Date-named variety counts 期 and names the units by date.
  const dateMode =
    readDramaMediaType(drama.id) === 'variety' &&
    resolveDramaVarietyFormat(drama.id) === 'date';
  const dateLabels = dateMode ? computeDramaCoverage(drama.id).missingDates : [];
  const lines: string[] = [];
  if (error) {
    lines.push(`《${drama.title}》找到了，但刚才检查频道时出了点问题，稍后我再试。`);
  } else if (tasksCreated > 0) {
    lines.push(
      dateMode && dateLabels.length > 0
        ? `《${drama.title}》找到了，已经开始下载 ${dateLabels.join('、')} 这 ${dateLabels.length} 期（${qualityLabel(effectiveQuality)} 画质）。`
        : `《${drama.title}》找到了，已经开始下载（${qualityLabel(effectiveQuality)} 画质）。`,
    );
    if (fallback) lines.push('没找到 4K，先用现有最清楚的版本下载。');
  } else if (catchUpRemaining > 0) {
    // First-creation sweep is still running: no task until it finishes.
    lines.push(
      dateMode
        ? `《${drama.title}》找到了，正在回补更早的期数，扫完会一次性开始下载。`
        : `《${drama.title}》找到了，正在回补更早的集数，扫完会一次性开始下载。`,
    );
  } else {
    // task-19: an empty task count must reflect reality, not "maybe already done".
    const archivedCount = countArchivedMedia(drama.id);
    if (archivedCount > 0) {
      lines.push(`《${drama.title}》已经下载好了，不用再下啦。`);
    } else {
      lines.push(`《${drama.title}》还没找到可以下载的新内容，我会继续帮你留意。`);
    }
    if (fallback) lines.push('没找到 4K，先用现有最清楚的版本下载。');
  }
  // The detected kind is user-visible in plain words (no jargon, contract §5.3).
  if (inferredMediaType === 'variety') lines.push('已自动识别为综艺节目。');
  if (!error && stats.needsReview > 0) {
    lines.push(`还有 ${stats.needsReview} 条我不太确定，之后可以在网页端确认。`);
  }
  await reply(ctx, lines.join('\n'));
  updateCommand(ctx.command.id, {
    state: error ? 'scan_failed' : 'done',
    subscriptionId: sub.id,
    taskIds: scan?.taskIds ?? [],
    error: error ?? null,
    factsJson: JSON.stringify({
      sourceId: bind.sourceId,
      sourceTitle: bind.sourceTitle ?? null,
      matchedEpisodes: bind.matchedEpisodes,
      qualityPref,
      usedDefaultSource: bind.usedDefaultSource,
      qualityFallback: fallback,
      fallbackQuality,
      seedMessages: seed.length,
      skippedCatchup: scan?.skippedCatchup ?? false,
      ...(inferredMediaType === null ? {} : { inferredMediaType }),
      ...(autoPick === null
        ? {}
        : { autoPickedSource: true, consideredSources: autoPick.consideredSources }),
    }),
  });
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

/**
 * Candidate context handed to the LLM so a bare「第一个」/「选一」 can resolve to
 * the pending drama/source choice. Labels mirror contract §5.1.3.
 */
function pendingChoiceContext(
  groupOpenId: string,
): { kind: 'drama' | 'source'; labels: string[] } | null {
  const pending = findPendingChoice(groupOpenId);
  if (!pending) return null;
  const choice = loadChoiceArgs(pending.id);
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
  parsed: ParsedQqCommand,
  index: number,
): Promise<void> {
  const pending = findPendingChoice(ctx.msg.groupOpenId);
  if (!pending || !PENDING_CHOICE_STATES.includes(pending.state)) {
    await reply(ctx, '现在没有等待选择的内容。发「想看 <剧名>」开始追剧。');
    updateCommand(ctx.command.id, { command: 'choose', state: 'nothing_pending' });
    return;
  }
  const choice = loadChoiceArgs(pending.id);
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
  const mediaType = readDramaMediaType(drama.id);
  const bind = await bindToSource(
    {
      dramaTitle: drama.title,
      aliases: drama.aliases,
      totalEpisodes: drama.totalEpisodes,
      defaultSourceId: null,
      preferredQuality: ctx.settings.qqDefaultQuality as Quality,
      otherDramaTitles: otherDramaTitles(drama.id),
      mediaType,
    },
    candidate.sourceId,
  );
  const inferred =
    bind.inferredMediaType !== null && mediaType === 'unknown' ? bind.inferredMediaType : null;
  const inferredApplied =
    inferred !== null ? backfillInferredMediaType(drama.id, inferred, bind) : false;
  await startSubscriptionForSource(ctx, drama.id, bind, inferredApplied ? inferred : null);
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
  const active = LIVE_QUEUE_STATES.reduce((total, state) => total + (counts.get(state) ?? 0), 0);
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
    ? dateMode && latest.air_date
      ? formatAirDateLabel(latest.air_date, latest.part)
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

function emptyResult(
  kind: QqCommandKind,
  ignored: QqWorkflowResult['ignored'],
): QqWorkflowResult {
  return { kind, commandId: null, ignored, state: null, replies: [] };
}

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

/** Shared validation for both the direct and the async entry points. */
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
        const args = loadSizeAcceptArgs(pendingSize.id);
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
  let kind: 'passive' | 'active' = 'passive';
  if (!result.ok && isPassiveExpiredResult(result)) {
    // Expired msg_id: an active message is the only way to reach the group.
    result = await transport
      .sendActive(message.groupOpenId, clean)
      .catch((error: unknown) => ({ ok: false, passive: false, error: errorSummary(error) }));
    kind = 'active';
  }
  const seq = recordReply(
    commandId,
    kind,
    clean,
    result.ok === true,
    result.ok ? null : (result.error ?? '发送失败'),
  );
  if (kind === 'passive') updateCommand(commandId, { replyCount: seq });
  return result.ok === true;
}

export async function handleIncomingMessage(message: QqIncomingMessage): Promise<QqWorkflowResult> {
  const prepared = prepareCommand(message);
  if (prepared.kind === 'disabled') return emptyResult('unknown', 'disabled');
  if (prepared.kind === 'duplicate') return emptyResult('unknown', 'duplicate');
  if (prepared.kind === 'ignored') {
    return {
      kind: prepared.parsed.kind,
      commandId: prepared.command.id,
      ignored: prepared.ignored,
      state: prepared.state,
      replies: [],
    };
  }
  if (prepared.kind === 'rate_limited') {
    const ctx: CommandContext = {
      msg: message,
      command: prepared.command,
      settings: prepared.settings,
      replies: [],
    };
    await reply(ctx, '操作太快了，请稍后再试。');
    updateCommand(prepared.command.id, {
      command: prepared.parsed.kind,
      state: 'rate_limited',
      error: 'rate_limited',
    });
    return {
      kind: prepared.parsed.kind,
      commandId: prepared.command.id,
      ignored: 'rate_limited',
      state: 'rate_limited',
      replies: ctx.replies,
    };
  }

  if (prepared.kind === 'dev') {
    // Dev requests return immediately: no per-group queue, no scan/LLM intent,
    // no final reply. The handler only acks and updates dev_jobs.
    const ctx: CommandContext = {
      msg: message,
      command: prepared.command,
      settings: prepared.settings,
      replies: [],
    };
    const intake = await runDevIntake({
      message,
      commandId: prepared.command.id,
      parsed: prepared.dev,
      settings: prepared.settings,
    });
    await reply(ctx, intake.reply);
    updateCommand(prepared.command.id, { command: 'dev', state: 'done', error: null });
    return {
      kind: 'dev',
      commandId: prepared.command.id,
      state: 'done',
      replies: ctx.replies,
    };
  }

  const ctx: CommandContext = {
    msg: message,
    command: prepared.command,
    settings: prepared.settings,
    replies: [],
  };
  const kind = await processCommand(ctx, prepared.parsed);
  const fresh = get<QqCommandRow>('SELECT * FROM qq_commands WHERE id = ?', prepared.command.id);
  return {
    kind,
    commandId: prepared.command.id,
    state: fresh?.state ?? null,
    replies: ctx.replies,
  };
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
      updateCommand(command.id, { state: 'error', error: errorSummary(error) });
      recordEvent({
        severity: 'error',
        category: 'qq',
        refType: 'qq_command',
        refId: command.id,
        message: `QQ 指令后台处理失败：${errorSummary(error)}`,
      });
    } finally {
      await finalizeCommand(command.id, ctx.replies);
    }
  }).catch((error: unknown) => {
    recordEvent({
      severity: 'error',
      category: 'qq',
      refType: 'qq_command',
      refId: command.id,
      message: `QQ 指令后台任务异常：${errorSummary(error)}`,
    });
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
