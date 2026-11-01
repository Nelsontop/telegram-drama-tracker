/**
 * QQ bot HTTP surface (QQ01).
 *
 * Admin session + `x-dsh-client` mutation header are enforced by the global
 * hooks in app.ts; every route here is therefore admin-only.
 *
 * Contract: docs/implementation/qq-bot-research.md §3.2/§3.3. Responses never
 * contain the AppSecret — only `****abcd` masks.
 *
 * Response shape (aligned with the web settings page, task-10):
 *   { status, config, groups, modules }        GET /api/qq/status, PUT /api/qq/config
 *   { commands, replies, limit }               GET /api/qq/messages
 *   { groups }                                 GET /api/qq/groups
 * PUT accepts both the short field names used by the UI (`enabled`, `allowlist`,
 * `defaultQuality`, ...) and the `qq*`-prefixed settings names.
 */

import type { FastifyInstance } from 'fastify';
import { all, get } from '../db/index.ts';
import { recordEvent } from '../events.ts';
import { errors } from '../lib/errors.ts';
import { nowIso, safeJsonParse } from '../lib/util.ts';
import {
  bodyObject,
  oneOf,
  optionalBool,
  optionalInt,
  optionalString,
  optionalStringList,
} from '../lib/validate.ts';
import {
  QQ_LLM_TIMEOUT_MAX_MS,
  QQ_LLM_TIMEOUT_MIN_MS,
  getSettings,
  updateSettings,
  type AppSettings,
} from '../services/settings.ts';
import { QUALITY_INPUT_HINT, normalizeQuality } from '../services/matcher.ts';
import { getQqTransport } from '../services/qq/transport.ts';
import {
  analyzeQqText,
  clearQqLlmApiKey,
  hasQqLlmEnvApiKey,
  hasStoredQqLlmApiKey,
  loadQqLlmConfig,
  qqLlmStatus,
  saveQqLlmApiKey,
  validateQqLlmBaseUrl,
  type QqLlmStatus,
} from '../services/qq/llm.ts';
import {
  qqErrorCodeFromMessage,
  type QqSendFailure,
} from '../services/qq/official.ts';
import {
  credentialsSummary,
  saveQqCredentials,
  type QqCredentialsSummary,
} from '../services/qq/credentials.ts';
import {
  qqRuntimeStatus,
  restartQqRuntime,
  type QqRuntimeStatus,
} from '../services/qq/runtime.ts';
import { qqFinalReplyStats } from '../services/qq/workflow.ts';

const DEFAULT_MESSAGE_LIMIT = 20;
const MAX_MESSAGE_LIMIT = 100;
const MAX_AUDIT_REPLIES = 200;
const DEFAULT_LLM_TEST_TEXT = '我想追《庆余年》';

interface GroupRow {
  group_openid: string;
  title: string | null;
  allowed: number;
  default_source_id: number | null;
  first_seen_at: string;
  last_seen_at: string;
}

interface CommandRow {
  id: number;
  provider: string;
  group_openid: string;
  message_id: string;
  member_openid: string | null;
  member_role: string | null;
  raw_text: string;
  command: string | null;
  /** Reply facts audit only (migration 021 moved pending state to columns). */
  args_json: string;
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
  intent_source: string | null;
  intent_kind: string | null;
  intent_title: string | null;
  intent_choice_index: number | null;
  intent_reason: string | null;
  intent_model: string | null;
  intent_latency_ms: number | null;
  intent_error: string | null;
  final_reply_sent: number;
  final_reply_state: string;
  final_reply_attempts: number;
  final_reply_error: string | null;
  final_reply_at: string | null;
  created_at: string;
  updated_at: string;
}

/* Pending question rows (migration 021). Loaded for the whole page in one query
   per table so the DTO assembly stays O(pages), not N+1. */

interface ChoiceRow {
  command_id: number;
  sort_order: number;
  kind: string;
  drama_id: number | null;
  title: string | null;
  source_id: number | null;
  matched_episodes: number | null;
  best_quality: string | null;
  quality_fallback: number | null;
}

interface SizeEpisodeRow {
  command_id: number;
  sort_order: number;
  season: number;
  episode: number;
  quality: string | null;
  size_bytes: number | null;
  file_name: string;
}

interface SizeMessageRow {
  command_id: number;
  sort_order: number;
  message_key: string;
  link: string | null;
  text: string;
  posted_at: string;
}

interface SizeAttachmentRow {
  command_id: number;
  message_order: number;
  sort_order: number;
  attachment_key: string;
  file_name: string;
  size_bytes: number | null;
  mime_type: string | null;
}

/** Everything needed to rebuild a pending question's `args` field. */
export interface PendingChildren {
  choices?: ChoiceRow[];
  episodes?: SizeEpisodeRow[];
  messages?: Array<SizeMessageRow & { attachments?: SizeAttachmentRow[] }>;
  attachments?: SizeAttachmentRow[];
}

/** The command row subset `commandArgsDto` reads. */
export type CommandArgsRow = Pick<
  CommandRow,
  | 'args_json'
  | 'pending_kind'
  | 'pending_action'
  | 'pending_title'
  | 'pending_source_id'
  | 'pending_source_title'
  | 'pending_size_floor_bytes'
  | 'pending_drama_id'
  | 'subscription_id'
>;

function choiceCandidateDto(row: ChoiceRow): Record<string, unknown> {
  const candidate: Record<string, unknown> = { kind: row.kind };
  // Absent keys stay absent: only non-NULL columns become JSON keys.
  if (row.drama_id !== null) candidate.dramaId = Number(row.drama_id);
  if (row.title !== null) candidate.title = row.title;
  if (row.source_id !== null) candidate.sourceId = Number(row.source_id);
  if (row.matched_episodes !== null) {
    candidate.matchedEpisodes = Number(row.matched_episodes);
  }
  if (row.best_quality !== null) candidate.bestQuality = row.best_quality;
  if (row.quality_fallback !== null) {
    candidate.qualityFallback = Number(row.quality_fallback) !== 0;
  }
  return candidate;
}

/**
 * Rebuilds `args` for a command. Pending questions (migration 021) come from
 * columns + child rows with the exact pre-migration wire shape; every other row
 * still returns its audited reply facts from `args_json`.
 */
export function commandArgsDto(
  row: CommandArgsRow,
  pending: PendingChildren = {},
): Record<string, unknown> {
  if (row.pending_kind === 'drama' || row.pending_kind === 'source') {
    return {
      kind: row.pending_kind,
      candidates: (pending.choices ?? []).map(choiceCandidateDto),
    };
  }
  if (row.pending_kind === 'size_accept') {
    const attachmentsByMessage = new Map<number, Record<string, unknown>[]>();
    for (const attachment of pending.attachments ?? []) {
      const list = attachmentsByMessage.get(Number(attachment.message_order)) ?? [];
      list.push({
        attachmentKey: attachment.attachment_key,
        fileName: attachment.file_name,
        sizeBytes:
          attachment.size_bytes === null ? null : Number(attachment.size_bytes),
        mimeType: attachment.mime_type,
      });
      attachmentsByMessage.set(Number(attachment.message_order), list);
    }
    const args: Record<string, unknown> = {
      kind: 'size_accept',
      title: row.pending_title,
      sourceId: row.pending_source_id,
      sourceTitle: row.pending_source_title,
      sizeFloorBytes: row.pending_size_floor_bytes,
      dramaId: row.pending_drama_id,
      episodes: (pending.episodes ?? []).map((episode) => ({
        season: Number(episode.season),
        episode: Number(episode.episode),
        quality: episode.quality,
        sizeBytes: episode.size_bytes === null ? null : Number(episode.size_bytes),
        fileName: episode.file_name,
      })),
      messages: (pending.messages ?? []).map((message) => ({
        messageKey: message.message_key,
        link: message.link,
        text: message.text,
        postedAt: message.posted_at,
        attachments:
          message.attachments ??
          attachmentsByMessage.get(Number(message.sort_order)) ??
          [],
      })),
    };
    // The accepted subscription is only meaningful once the user answered.
    if (row.pending_action !== null) {
      args.action = row.pending_action;
      args.subscriptionId = row.subscription_id;
    }
    return args;
  }
  return safeJsonParse<Record<string, unknown>>(row.args_json, {});
}

interface ReplyRow {
  id: number;
  command_id: number;
  msg_seq: number;
  kind: string;
  text: string;
  ok: number;
  error: string | null;
  sent_at: string;
}

function groupDto(row: GroupRow): Record<string, unknown> {
  return {
    groupOpenId: row.group_openid,
    title: row.title,
    allowed: row.allowed !== 0,
    defaultSourceId: row.default_source_id,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
  };
}

function replyDto(row: ReplyRow): Record<string, unknown> {
  return {
    id: row.id,
    commandId: row.command_id,
    msgSeq: row.msg_seq,
    kind: row.kind,
    text: row.text,
    ok: row.ok !== 0,
    error: row.error,
    sentAt: row.sent_at,
  };
}

function replyKind(row: ReplyRow): string {
  return row.kind === 'active' || row.kind === 'passive' ? row.kind : 'passive';
}

function groupRows(): GroupRow[] {
  return all<GroupRow>('SELECT * FROM qq_groups ORDER BY last_seen_at DESC LIMIT 200');
}

function commandDto(
  row: CommandRow,
  groupTitles: Map<string, string | null>,
  replies: Record<string, unknown>[],
  taskIds: number[],
  pending: PendingChildren,
): Record<string, unknown> {
  const successful = replies.filter((reply) => reply.ok === true);
  const lastReply = successful.length > 0 ? successful[successful.length - 1] : undefined;
  const result = (lastReply?.text as string | undefined) ?? row.error ?? null;
  return {
    id: row.id,
    commandId: row.id,
    provider: row.provider,
    groupOpenId: row.group_openid,
    groupName: groupTitles.get(row.group_openid) ?? null,
    messageId: row.message_id,
    memberOpenId: row.member_openid,
    memberName: null,
    memberRole: row.member_role,
    rawText: row.raw_text,
    command: row.command,
    args: commandArgsDto(row, pending),
    state: row.state,
    result,
    dramaId: row.drama_id,
    subscriptionId: row.subscription_id,
    taskIds,
    error: row.error,
    replyCount: row.reply_count,
    intentSource: row.intent_source ?? null,
    // Same public object the old `intent_json` produced, rebuilt from the typed
    // `intent_*` columns (migration 018). `kind` is the row discriminator.
    intent:
      row.intent_kind === null
        ? null
        : {
            kind: row.intent_kind,
            dramaTitle: row.intent_title,
            choiceIndex: row.intent_choice_index,
            reason: row.intent_reason,
            source: row.intent_source,
            model: row.intent_model,
            latencyMs: row.intent_latency_ms,
            error: row.intent_error,
          },
    // Package 3: final reply delivery is observable without exposing message text.
    finalReply: {
      sent: row.final_reply_sent !== 0,
      state: row.final_reply_state,
      attempts: row.final_reply_attempts,
      error: row.final_reply_error,
      at: row.final_reply_at,
    },
    replies,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function configDto(
  settings: AppSettings,
  credentials: QqCredentialsSummary,
  llm: QqLlmStatus,
): Record<string, unknown> {
  return {
    appIdMasked: credentials.appIdMasked,
    appSecretMasked: credentials.appSecretMasked,
    appSecretConfigured: credentials.configured,
    allowlist: settings.qqBotGroupAllowlist,
    defaultSourceId: settings.qqDefaultSourceId,
    defaultQuality: settings.qqDefaultQuality,
    notifyEnabled: settings.qqNotifyEnabled,
    rateLimitPerUserPerMinute: settings.qqRateLimitPerUserPerMinute,
    rateLimitPerGroupPerMinute: settings.qqRateLimitPerGroupPerMinute,
    provider: settings.qqBotProvider,
    credentialsUpdatedAt: credentials.updatedAt,
    // Natural-language intent analysis (LLM). Never return the plaintext key.
    llmEnabled: llm.enabled,
    llmBaseUrl: llm.baseUrl,
    llmModel: llm.model,
    llmTimeoutMs: llm.timeoutMs,
    llmApiKeyConfigured: llm.configured,
    llmApiKeyMasked: llm.apiKeyMasked,
  };
}

function statusPayload(): Record<string, unknown> {
  const runtime: QqRuntimeStatus = qqRuntimeStatus();
  const credentials: QqCredentialsSummary = credentialsSummary();
  const llm = qqLlmStatus();
  const settings = getSettings();
  const groups = groupRows().map(groupDto);
  const transport = runtime.transport;
  return {
    status: {
      enabled: runtime.enabled,
      provider: runtime.provider,
      state: transport.state,
      running: runtime.running,
      startedAt: runtime.startedAt,
      connectedAt: transport.connectedAt,
      lastEventAt: transport.lastEventAt,
      lastError: transport.lastError ?? runtime.lastError,
      appIdMasked: transport.appIdMasked ?? credentials.appIdMasked,
      realNetworkVerified: false,
      note: runtime.note,
    },
    config: configDto(settings, credentials, llm),
    groups,
    modules: runtime.modules,
    groupCount: groups.length,
    // Package 3 observability: final-reply delivery backlog (no message text).
    delivery: qqFinalReplyStats(),
    checkedAt: nowIso(),
  };
}

function parseLimit(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_MESSAGE_LIMIT;
  const value = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > MAX_MESSAGE_LIMIT) {
    throw errors.badRequest(`limit 必须是 1–${MAX_MESSAGE_LIMIT} 的整数`);
  }
  return value;
}

/** Accept the UI field name and the `qq*`-prefixed settings name. */
function pickBool(
  body: Record<string, unknown>,
  field: string,
  prefixed: string,
  label: string,
): boolean | undefined {
  const value = optionalBool(body, field, label);
  return value !== undefined ? value : optionalBool(body, prefixed, label);
}

function pickString(
  body: Record<string, unknown>,
  field: string,
  prefixed: string,
  label: string,
  max: number,
): string | null | undefined {
  const value = optionalString(body, field, { max, label });
  return value !== undefined ? value : optionalString(body, prefixed, { max, label });
}

function pickStringList(
  body: Record<string, unknown>,
  field: string,
  prefixed: string,
  label: string,
): string[] | undefined {
  const value = optionalStringList(body, field, { maxItems: 100, maxLength: 64, label });
  return (
    value ?? optionalStringList(body, prefixed, { maxItems: 100, maxLength: 64, label })
  );
}

function pickInt(
  body: Record<string, unknown>,
  field: string,
  prefixed: string,
  label: string,
  options: { min?: number; max?: number } = {},
): number | null | undefined {
  const value = optionalInt(body, field, { ...options, label });
  // `null` is a meaningful value here (clear defaultSourceId), so `??` would lie.
  if (value !== undefined) return value;
  return optionalInt(body, prefixed, { ...options, label });
}

export function register(app: FastifyInstance): void {
  app.get('/api/qq/status', async () => statusPayload());

  app.put('/api/qq/config', async (request) => {
    const body = bodyObject(request.body);
    const current = getSettings();
    const patch: Partial<AppSettings> = {};

    const enabled = pickBool(body, 'enabled', 'qqBotEnabled', 'QQ 机器人开关');
    if (enabled !== undefined) patch.qqBotEnabled = enabled;
    const provider = oneOf<'official'>(body, 'qqBotProvider', ['official'], 'QQ 机器人接入方式');
    if (provider !== undefined) patch.qqBotProvider = provider;

    const appIdInput =
      pickString(body, 'appId', 'qqBotAppId', 'AppID', 64) ?? undefined;
    // Blank/omitted secret means "keep the stored cipher" (settings page UX).
    const secretInput =
      pickString(body, 'appSecret', 'qqBotAppSecret', 'AppSecret', 256) ?? undefined;

    const allowlist = pickStringList(
      body,
      'allowlist',
      'qqBotGroupAllowlist',
      'QQ 群白名单',
    );
    if (allowlist !== undefined) patch.qqBotGroupAllowlist = allowlist;

    const defaultSourceId = pickInt(
      body,
      'defaultSourceId',
      'qqDefaultSourceId',
      '默认来源',
      { min: 1 },
    );
    if (defaultSourceId !== undefined) {
      if (defaultSourceId === null) {
        patch.qqDefaultSourceId = null;
      } else {
        const source = get<{ id: number }>('SELECT id FROM sources WHERE id = ?', defaultSourceId);
        if (!source) throw errors.badRequest('默认来源不存在');
        patch.qqDefaultSourceId = defaultSourceId;
      }
    }

    // Quality accepts the same aliases as the rest of the app (4K/4k/2160p ...).
    const qualityRaw = body.defaultQuality ?? body.qqDefaultQuality;
    if (qualityRaw !== undefined) {
      if (typeof qualityRaw !== 'string' || qualityRaw.trim() === '') {
        throw errors.badRequest(`默认画质必须是 ${QUALITY_INPUT_HINT}`);
      }
      const normalizedQuality = normalizeQuality(qualityRaw);
      if (!normalizedQuality) {
        throw errors.badRequest(`默认画质必须是 ${QUALITY_INPUT_HINT}`);
      }
      patch.qqDefaultQuality = normalizedQuality;
    }

    const notifyEnabled = pickBool(body, 'notifyEnabled', 'qqNotifyEnabled', 'QQ 进度通知开关');
    if (notifyEnabled !== undefined) patch.qqNotifyEnabled = notifyEnabled;

    const perUser = pickInt(
      body,
      'rateLimitPerUserPerMinute',
      'qqRateLimitPerUserPerMinute',
      '单用户每分钟限流',
      { min: 1, max: 100 },
    );
    if (perUser !== undefined && perUser !== null) patch.qqRateLimitPerUserPerMinute = perUser;
    const perGroup = pickInt(
      body,
      'rateLimitPerGroupPerMinute',
      'qqRateLimitPerGroupPerMinute',
      '单群每分钟限流',
      { min: 1, max: 100 },
    );
    if (perGroup !== undefined && perGroup !== null) patch.qqRateLimitPerGroupPerMinute = perGroup;

    // ---- natural-language intent analysis (LLM), contract §6.1 ----
    const llmEnabled = pickBool(body, 'llmEnabled', 'qqLlmEnabled', '自然语言指令分析开关');
    if (llmEnabled !== undefined) patch.qqLlmEnabled = llmEnabled;

    const llmBaseUrlInput = pickString(body, 'llmBaseUrl', 'qqLlmBaseUrl', 'LLM 接口地址', 300);
    if (llmBaseUrlInput !== undefined) {
      patch.qqLlmBaseUrl = validateQqLlmBaseUrl(llmBaseUrlInput ?? '');
    }

    const llmModelInput = pickString(body, 'llmModel', 'qqLlmModel', 'LLM 模型', 100);
    if (llmModelInput !== undefined) {
      if (llmModelInput === null) throw errors.badRequest('LLM 模型不能为空');
      patch.qqLlmModel = llmModelInput;
    }

    const llmTimeoutInput = pickInt(
      body,
      'llmTimeoutMs',
      'qqLlmTimeoutMs',
      'LLM 超时时间（毫秒）',
      { min: QQ_LLM_TIMEOUT_MIN_MS, max: QQ_LLM_TIMEOUT_MAX_MS },
    );
    if (llmTimeoutInput !== undefined) {
      if (llmTimeoutInput === null) {
        throw errors.badRequest(
          `LLM 超时时间必须是 ${QQ_LLM_TIMEOUT_MIN_MS}–${QQ_LLM_TIMEOUT_MAX_MS} 的整数（毫秒）`,
        );
      }
      patch.qqLlmTimeoutMs = llmTimeoutInput;
    }

    // Blank/omitted key keeps the stored cipher (settings page UX); only a
    // non-empty string replaces it. `clearLlmApiKey` and a new key are mutually
    // exclusive so a save can never silently discard the fresh key.
    const llmApiKeyInput = pickString(body, 'llmApiKey', 'qqLlmApiKey', 'LLM API Key', 400);
    const clearLlmApiKeyInput = pickBool(
      body,
      'clearLlmApiKey',
      'qqClearLlmApiKey',
      '清除 LLM API Key',
    );
    if (clearLlmApiKeyInput === true && typeof llmApiKeyInput === 'string') {
      throw errors.badRequest('不能同时保存和清除 LLM API Key');
    }
    // Validate the *final* state before any write: enabling the feature without
    // a stored/env key must fail as a whole, never半落库.
    const finalLlmEnabled = patch.qqLlmEnabled ?? current.qqLlmEnabled;
    if (finalLlmEnabled) {
      const keyAvailable =
        (typeof llmApiKeyInput === 'string' && llmApiKeyInput !== '') ||
        (clearLlmApiKeyInput !== true && (hasStoredQqLlmApiKey() || hasQqLlmEnvApiKey()));
      if (!keyAvailable) {
        throw errors.badRequest('启用自然语言指令分析前请先填写 LLM API Key');
      }
    }

    let credentialsChanged = false;
    if (appIdInput !== undefined || secretInput !== undefined) {
      const summary = saveQqCredentials({
        ...(appIdInput === undefined ? {} : { appId: appIdInput }),
        ...(secretInput === undefined ? {} : { appSecret: secretInput }),
      });
      patch.qqBotAppId = summary.appId ?? '';
      credentialsChanged = true;
    }

    // Key cipher writes happen only after every validation passed. LLM settings
    // changes never restart the QQ runtime (contract §6.1).
    let llmApiKeyChanged = false;
    if (typeof llmApiKeyInput === 'string' && llmApiKeyInput !== '') {
      saveQqLlmApiKey(llmApiKeyInput);
      llmApiKeyChanged = true;
    }
    if (clearLlmApiKeyInput === true) {
      clearQqLlmApiKey();
      llmApiKeyChanged = true;
    }

    const updated = updateSettings(patch);
    const keys = Object.keys(patch);
    recordEvent({
      category: 'qq',
      message: `QQ 机器人配置已更新（${keys.join(', ') || '无字段变化'}）`,
      data: {
        keys,
        credentialsChanged,
        enabled: updated.qqBotEnabled,
        llmEnabled: updated.qqLlmEnabled,
        llmApiKeyChanged,
      },
    });

    const runtimeRelevant =
      credentialsChanged ||
      (enabled !== undefined && enabled !== current.qqBotEnabled) ||
      (provider !== undefined && provider !== current.qqBotProvider);
    if (runtimeRelevant) {
      await restartQqRuntime();
    }

    return statusPayload();
  });

  app.post('/api/qq/test', async (request) => {
    const body =
      request.body === undefined || request.body === null ? {} : bodyObject(request.body);
    const explicitGroup =
      optionalString(body, 'groupOpenId', { max: 128, label: '群 openid' }) ?? undefined;
    const text = optionalString(body, 'text', { max: 1200, label: '测试消息' }) ?? undefined;
    let groupOpenId = explicitGroup;
    if (!groupOpenId) {
      const row = get<{ group_openid: string }>(
        'SELECT group_openid FROM qq_groups WHERE allowed = 1 ORDER BY last_seen_at DESC LIMIT 1',
      );
      groupOpenId = row?.group_openid;
    }
    if (!groupOpenId) {
      throw errors.badRequest('没有可用的 QQ 群：请先在群里 @机器人 让系统登记 group_openid');
    }
    const transport = getQqTransport();
    const status = transport.status();
    if (!status.enabled || status.state === 'disabled') {
      throw errors.conflict('QQ 机器人未启用或未连接，无法发送测试消息', {
        state: status.state,
      });
    }
    const content = text ?? `【追剧机器人】测试消息 ${nowIso()}`;
    const result = (await transport.sendActive(groupOpenId, content)) as QqSendFailure;
    const errorCode =
      result.errorCode === undefined
        ? qqErrorCodeFromMessage(result.error)
        : Number.parseInt(result.errorCode, 10);
    recordEvent({
      severity: result.ok ? 'info' : 'warning',
      category: 'qq',
      message: result.ok ? 'QQ 机器人测试消息已发送' : 'QQ 机器人测试消息发送失败',
      data: { groupOpenId, ok: result.ok, errorCode: errorCode ?? null, error: result.error ?? null },
    });
    const base = {
      groupOpenId,
      sentAt: nowIso(),
      state: transport.status().state,
      realNetworkVerified: false,
      note: '真实 QQ 发送结果以平台回执为准，待真实接入验收',
    };
    if (!result.ok) {
      const isActiveNoPermission = errorCode === 40034105;
      return {
        ...base,
        ok: false,
        ...(errorCode === null ? {} : { errorCode: String(errorCode) }),
        error: isActiveNoPermission ? '主动消息无权限' : (result.error ?? '发送失败'),
        hint: isActiveNoPermission
          ? '未认证/未权限的机器人可能无法主动推送；请在群内 @机器人 发送「帮助」做被动回复测试，或在设置中关闭通知仅使用被动回复'
          : (result.actionable ?? '真实 QQ 发送结果以平台回执为准，待真实接入验收'),
        ...(result.errorKind === undefined ? {} : { errorKind: result.errorKind }),
        ...(result.retryActiveAfterMs === undefined
          ? {}
          : { retryActiveAfterMs: result.retryActiveAfterMs }),
      };
    }
    return {
      ...base,
      ok: true,
      passive: false,
      ...(result.messageId === undefined ? {} : { messageId: result.messageId }),
    };
  });

  app.post('/api/qq/llm/test', async (request) => {
    const body =
      request.body === undefined || request.body === null ? {} : bodyObject(request.body);
    const requested = optionalString(body, 'text', { max: 200, label: '测试文本' });
    const text = requested ?? DEFAULT_LLM_TEST_TEXT;
    const config = loadQqLlmConfig();
    if (config.apiKey === '') throw errors.conflict('LLM 尚未配置 API Key');
    // Analysis only: never inserts a qq_commands row and never calls the
    // workflow/business services (contract §6.3). Failures still return 200
    // with ok:false so the settings page can show a sanitized reason.
    const intent = await analyzeQqText({ text }, { forceLlm: true });
    return {
      ok: intent.source === 'llm',
      text,
      model: intent.model ?? config.model,
      checkedAt: nowIso(),
      intent,
    };
  });

  app.get('/api/qq/messages', async (request) => {
    const query = (request.query ?? {}) as Record<string, unknown>;
    const limit = parseLimit(query.limit);
    const rows = all<CommandRow>('SELECT * FROM qq_commands ORDER BY id DESC LIMIT ?', limit);
    const titles = new Map<string, string | null>();
    for (const group of groupRows()) titles.set(group.group_openid, group.title);

    const commandIds = rows.map((row) => row.id);
    const taskRows = commandIds.length
      ? all<{ command_id: number; task_id: number }>(
          `SELECT command_id, task_id FROM qq_command_tasks
            WHERE command_id IN (${commandIds.map(() => '?').join(', ')})
            ORDER BY command_id ASC, sort_order ASC, task_id ASC`,
          ...commandIds,
        )
      : [];
    const taskIdsByCommand = new Map<number, number[]>();
    for (const task of taskRows) {
      const list = taskIdsByCommand.get(task.command_id) ?? [];
      list.push(Number(task.task_id));
      taskIdsByCommand.set(task.command_id, list);
    }
    const replyRows = commandIds.length
      ? all<ReplyRow>(
          `SELECT * FROM qq_replies
            WHERE command_id IN (${commandIds.map(() => '?').join(', ')})
            ORDER BY id ASC`,
          ...commandIds,
        )
      : [];
    const repliesByCommand = new Map<number, Record<string, unknown>[]>();
    for (const reply of replyRows) {
      const list = repliesByCommand.get(reply.command_id) ?? [];
      list.push({ ...replyDto(reply), kind: replyKind(reply) });
      repliesByCommand.set(reply.command_id, list);
    }

    // Pending questions: one query per child table for the whole page (no N+1).
    const pendingByCommand = new Map<number, PendingChildren>();
    const pendingFor = (commandId: number): PendingChildren => {
      const existing = pendingByCommand.get(commandId);
      if (existing) return existing;
      const created: PendingChildren = {};
      pendingByCommand.set(commandId, created);
      return created;
    };
    const choiceCommandIds = rows
      .filter((row) => row.pending_kind === 'drama' || row.pending_kind === 'source')
      .map((row) => row.id);
    if (choiceCommandIds.length > 0) {
      const placeholders = choiceCommandIds.map(() => '?').join(', ');
      for (const choice of all<ChoiceRow>(
        `SELECT * FROM qq_command_choices WHERE command_id IN (${placeholders})
          ORDER BY command_id ASC, sort_order ASC`,
        ...choiceCommandIds,
      )) {
        const pending = pendingFor(choice.command_id);
        pending.choices = [...(pending.choices ?? []), choice];
      }
    }
    const sizeCommandIds = rows
      .filter((row) => row.pending_kind === 'size_accept')
      .map((row) => row.id);
    if (sizeCommandIds.length > 0) {
      const placeholders = sizeCommandIds.map(() => '?').join(', ');
      for (const episode of all<SizeEpisodeRow>(
        `SELECT * FROM qq_command_size_episodes WHERE command_id IN (${placeholders})
          ORDER BY command_id ASC, sort_order ASC`,
        ...sizeCommandIds,
      )) {
        const pending = pendingFor(episode.command_id);
        pending.episodes = [...(pending.episodes ?? []), episode];
      }
      for (const message of all<SizeMessageRow>(
        `SELECT * FROM qq_command_size_messages WHERE command_id IN (${placeholders})
          ORDER BY command_id ASC, sort_order ASC`,
        ...sizeCommandIds,
      )) {
        const pending = pendingFor(message.command_id);
        pending.messages = [...(pending.messages ?? []), message];
      }
      for (const attachment of all<SizeAttachmentRow>(
        `SELECT * FROM qq_command_size_attachments WHERE command_id IN (${placeholders})
          ORDER BY command_id ASC, message_order ASC, sort_order ASC`,
        ...sizeCommandIds,
      )) {
        const pending = pendingFor(attachment.command_id);
        pending.attachments = [...(pending.attachments ?? []), attachment];
      }
    }

    const commands = rows.map((row) =>
      commandDto(
        row,
        titles,
        repliesByCommand.get(row.id) ?? [],
        taskIdsByCommand.get(row.id) ?? [],
        pendingByCommand.get(row.id) ?? {},
      ),
    );
    return {
      commands,
      replies: replyRows.slice(-MAX_AUDIT_REPLIES).map((row) => ({
        ...replyDto(row),
        kind: replyKind(row),
      })),
      limit,
    };
  });

  app.get('/api/qq/groups', async () => {
    return { groups: groupRows().map(groupDto) };
  });
}
