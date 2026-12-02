/**
 * Official QQ bot transport (QQ01) — QQ 机器人开放平台, WebSocket outbound.
 *
 * Facts implemented here come from docs/implementation/qq-bot-research.md §2/§3:
 *  - `POST https://api.bot.qq.com/app/getAppAccessToken` → access_token (~7200s),
 *    refresh ahead of expiry, `Authorization: QQBot <token>` on API calls;
 *  - `GET https://api.bot.qq.com/gateway` → websocket URL,
 *    op2 Identify (`intents` includes 1<<25, shard [0,1]), op10 Hello heartbeat,
 *    op6 Resume with the last session_id/seq, op7/op9 reconnect handling;
 *  - `GROUP_AT_MESSAGE_CREATE` → QqIncomingMessage (content already has the @
 *    mention stripped by QQ);
 *  - `POST /v2/groups/{group_openid}/messages` with `msg_type: 0`; passive
 *    replies carry the event `msg_id` + a monotonically increasing `msg_seq`
 *    (5 minutes / 5 replies per event).
 *
 * Real QQ network access is NOT exercised by the test suite: fetch and the
 * WebSocket factory are injectable. Live behavior stays "待真实接入验收".
 */

import {
  maskAppId,
  type QqIncomingMessage,
  type QqMemberRole,
  type QqProvider,
  type QqSendResult,
  type QqTransport,
  type QqTransportStatus,
  type QqTransportState,
  type QqReplyTarget,
} from './transport.ts';
import { humanizeDatesForClient } from '../../lib/dates.ts';

export const QQ_TOKEN_URL = 'https://api.bot.qq.com/app/getAppAccessToken';
export const QQ_GATEWAY_URL = 'https://api.bot.qq.com/gateway';
/** Documented direct websocket entry; used when the /gateway discovery fails. */
export const QQ_DEFAULT_WS_URL = 'wss://api.bot.qq.com/websocket';
export const QQ_API_BASE = 'https://api.bot.qq.com';

/** GROUP_AND_C2C_EVENT (1 << 25): group @-messages + private messages. */
export const QQ_INTENT_GROUP_AND_C2C = 1 << 25;

/** Refresh the access token 60s before the platform expiry. */
export const TOKEN_REFRESH_AHEAD_MS = 60_000;

/** Conservative plain-text caps; QQ rejects oversized content (code 40054007). */
export const MAX_QQ_TEXT_LENGTH = 1200;
/** UTF-8 byte budget (CJK text is 3 bytes/char, so chars alone are not enough). */
export const MAX_QQ_TEXT_BYTES = 3000;

const PROVIDER: QqProvider = 'official';
const DEFAULT_EXPIRES_IN_SECONDS = 7200;
const MAX_MSG_SEQ_CACHE = 500;
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_DISCONNECT_ALERT_MS = 3 * 60 * 1000;
const DEFAULT_HEARTBEAT_ACK_FLOOR_MS = 5_000;
const DEFAULT_HEARTBEAT_ACK_CEILING_MS = 15_000;
const DEFAULT_RECONNECT_BASE_DELAY_MS = 1_000;

/* --------------------------------------------------------------- injected IO */

export interface QqHttpResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export interface QqHttpInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

export type QqFetch = (url: string, init?: QqHttpInit) => Promise<QqHttpResponse>;

export interface QqSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: unknown) => void): void;
}

export type QqSocketFactory = (url: string) => QqSocket;

export interface QqLogger {
  info(message: string, data?: unknown): void;
  warn(message: string, data?: unknown): void;
  error(message: string, data?: unknown): void;
}

/** Gateway availability event; `data` must never contain message content. */
export interface QqGatewayEvent {
  type: 'qq.gateway_disconnected' | 'qq.gateway_recovered';
  state: 'disconnected' | 'connected';
  disconnectedMs: number;
}

export type QqGatewayEventHandler = (event: QqGatewayEvent) => void;

const silentLogger: QqLogger = { info() {}, warn() {}, error() {} };

const defaultFetch: QqFetch = (url, init) =>
  fetch(url, {
    ...(init as RequestInit),
    // Never let a stalled QQ endpoint hold a startup/shutdown path hostage.
    signal: AbortSignal.timeout(15_000),
  }) as unknown as Promise<QqHttpResponse>;

const defaultSocketFactory: QqSocketFactory = (url) =>
  new WebSocket(url) as unknown as QqSocket;

/* -------------------------------------------------------------- error model */

export type QqFailureKind =
  | 'auth'
  | 'network'
  | 'rate_limit'
  | 'permission'
  | 'passive_expired'
  | 'content'
  | 'bot_offline'
  | 'unknown';

export interface QqFailure {
  kind: QqFailureKind;
  message: string;
  /** Platform error code (e.g. 40034105) when the response carried one. */
  code?: number;
  /** User-facing, actionable next step (never contains secrets). */
  actionable?: string;
  /** How long active pushes to the group should back off (ms). */
  retryActiveAfterMs?: number;
}

/** Send results carry the classified platform error so callers can degrade. */
export interface QqSendFailure extends QqSendResult {
  errorCode?: string;
  errorKind?: QqFailureKind;
  actionable?: string;
  retryActiveAfterMs?: number;
}

interface PlatformErrorSpec {
  kind: QqFailureKind;
  label: string;
  actionable: string;
  retryActiveAfterMs?: number;
}

const THIRTY_MINUTES_MS = 30 * 60 * 1000;
const ACTIVE_TEST_HINT =
  '未认证/未权限的机器人可能无法主动推送；请在群内 @机器人 发送「帮助」做被动回复测试，或在设置中关闭通知仅使用被动回复';

/**
 * Documented QQ open-platform error codes that change what the bot may do.
 * Sources: QQ 机器人开放平台消息发送/频控错误码说明（research §2/§3）.
 */
export const QQ_PLATFORM_ERRORS: Readonly<Record<number, PlatformErrorSpec>> = {
  40034105: {
    kind: 'permission',
    label: '主动消息无权限',
    actionable: ACTIVE_TEST_HINT,
    retryActiveAfterMs: THIRTY_MINUTES_MS,
  },
  40034100: {
    kind: 'rate_limit',
    label: '主动消息频控',
    actionable:
      '主动消息配额或频控受限；该群暂停主动推送 30 分钟，期间可用「状态」等被动回复查询，恢复后自动继续',
    retryActiveAfterMs: THIRTY_MINUTES_MS,
  },
  40034101: {
    kind: 'permission',
    label: '机器人不在该群或缺少群权限',
    actionable: '机器人可能已被移出群聊或未获得群权限，请重新邀请机器人进群后再试',
  },
  40034005: {
    kind: 'passive_expired',
    label: 'msg_id 已过期',
    actionable: '被动回复窗口已过期（5 分钟或已回复 5 次），请重新 @机器人 触发指令',
  },
  40054007: {
    kind: 'content',
    label: '消息长度超限',
    actionable: '消息内容超过平台长度上限（已自动截断），若仍失败请缩短回复内容',
  },
  40054010: {
    kind: 'content',
    label: '消息内容被拒绝（疑似 URL 或敏感内容）',
    actionable: '官方接口禁止消息包含 URL/敏感内容，请改用纯文本状态查询',
  },
  40054016: {
    kind: 'bot_offline',
    label: '机器人已下线或服务已停止',
    actionable: '机器人在 QQ 开放平台被下线/封禁，请检查机器人状态并重新启用后再试',
  },
};

/** Explanation for a documented platform code (null when unknown). */
export function explainQqErrorCode(
  code: number | null | undefined,
): (PlatformErrorSpec & { code: number }) | null {
  if (code === null || code === undefined) return null;
  const spec = QQ_PLATFORM_ERRORS[code];
  return spec ? { ...spec, code } : null;
}

/** 40034105 / 40034100: active pushes to the group must back off. */
export function isActiveBackoffCode(code: number | null | undefined): boolean {
  return code === 40034105 || code === 40034100;
}

/** Extract a platform code from an already-formatted error string. */
export function qqErrorCodeFromMessage(message: string | null | undefined): number | null {
  if (!message) return null;
  const match = /code\s*(\d{5,})/i.exec(message) ?? /\b(4003\d{4}|4005\d{4})\b/.exec(message);
  if (!match) return null;
  const parsed = Number.parseInt(match[1] ?? '', 10);
  return Number.isFinite(parsed) ? parsed : null;
}

/** True when a send result means "stop trying active messages for a while". */
export function isActiveBackoffResult(result: QqSendResult | null | undefined): boolean {
  if (!result || result.ok) return false;
  const enriched = result as QqSendFailure;
  if (enriched.errorCode !== undefined) {
    return isActiveBackoffCode(Number.parseInt(enriched.errorCode, 10));
  }
  return isActiveBackoffCode(qqErrorCodeFromMessage(result.error));
}

const AUTH_CODES = new Set([
  40001, 40002, 40012, 40013, 40014, 11241, 11242, 11243, 11244, 11252, 11253, 11254, 11255,
  11281, 11282, 11283, 11284, 11285,
]);

const RATE_LIMIT_PATTERN = /(频率|限频|过于频繁|too\s*many|rate\s*limit|qpm|quota)/i;
const AUTH_PATTERN = /(token|鉴权|认证|unauthorized|forbidden|invalid\s*app|appid|app\s*secret)/i;
const PERMISSION_PATTERN = /(权限|permission|not\s*allowed|禁止|无权限|白名单)/i;

/**
 * Redact secrets and token material from any string that leaves the process
 * (HTTP errors, logs, event records). AppSecret / access_token must never be
 * persisted or rendered.
 */
export function sanitizeQqError(message: unknown, secrets: readonly string[] = []): string {
  let text = typeof message === 'string' ? message : (message as Error | undefined)?.message ?? String(message ?? '');
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length === 0) continue;
    text = text.split(secret).join('***');
  }
  text = text
    .replace(/QQBot\s+[A-Za-z0-9._~+/=-]+/g, 'QQBot ***')
    .replace(/(access_token|client_secret|clientSecret|appSecret|app_secret)\s*["']?\s*[:=]\s*["']?[^\s"',}]+/gi, '$1=***');
  return text.length > 300 ? `${text.slice(0, 297)}...` : text;
}

/** Classify an HTTP failure from the QQ open API into an actionable kind. */
export function classifyQqHttpFailure(status: number, payload: unknown, rawText = ''): QqFailure {
  const record = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
  const code = record && typeof record.code === 'number' ? record.code : null;
  const platformMessage =
    (record && typeof record.message === 'string' && record.message) ||
    (record && typeof record.msg === 'string' && record.msg) ||
    rawText ||
    '';
  const detail = sanitizeQqError(platformMessage || `HTTP ${status}`);
  const hint = code === null ? '' : `（code ${code}）`;

  // Documented platform codes win over heuristics: they tell us what to do next.
  const documented = explainQqErrorCode(code);
  if (documented) {
    const label = `（code ${documented.code}，${documented.label}）`;
    const message =
      documented.kind === 'permission'
        ? `QQ 接口权限不足${label}：${detail}`
        : documented.kind === 'rate_limit'
          ? `QQ 接口限频${label}：${detail}`
          : documented.kind === 'content'
            ? `QQ 接口拒绝消息内容${label}：${detail}`
            : documented.kind === 'passive_expired'
              ? `QQ 被动回复窗口已过期${label}：${detail}`
              : documented.kind === 'bot_offline'
                ? `QQ 机器人已下线${label}：${detail}`
                : `QQ 接口调用失败${label}：${detail}`;
    return {
      kind: documented.kind,
      message,
      code: documented.code,
      actionable: documented.actionable,
      ...(documented.retryActiveAfterMs === undefined
        ? {}
        : { retryActiveAfterMs: documented.retryActiveAfterMs }),
    };
  }

  if (status === 429 || (code !== null && RATE_LIMIT_PATTERN.test(detail))) {
    return { kind: 'rate_limit', message: `QQ 接口限频${hint}：${detail}` };
  }
  if (status === 403 || (code !== null && PERMISSION_PATTERN.test(detail))) {
    return { kind: 'permission', message: `QQ 接口权限不足${hint}：${detail}` };
  }
  if (status === 401 || (code !== null && AUTH_CODES.has(code))) {
    return { kind: 'auth', message: `QQ 鉴权失败，请检查 AppID/AppSecret${hint}：${detail}` };
  }
  if (code !== null && AUTH_PATTERN.test(detail) && !PERMISSION_PATTERN.test(detail)) {
    return { kind: 'auth', message: `QQ 接口凭据无效${hint}：${detail}` };
  }
  if (status >= 500) {
    return { kind: 'network', message: `QQ 接口暂时不可用（HTTP ${status}）${hint}：${detail}` };
  }
  return { kind: 'unknown', message: `QQ 接口调用失败（HTTP ${status}）${hint}：${detail}` };
}

function classifyThrown(error: unknown, secrets: readonly string[]): QqFailure {
  const message = sanitizeQqError(error, secrets);
  if (/abort|timeout|timed?\s*out/i.test(message)) {
    return { kind: 'network', message: `QQ 网络请求超时：${message}` };
  }
  if (/fetch|network|socket|ECONN|ENOTFOUND|EAI_AGAIN|TLS|websocket/i.test(message)) {
    return { kind: 'network', message: `QQ 网络请求失败：${message}` };
  }
  return { kind: 'unknown', message: `QQ 请求异常：${message}` };
}

/* ------------------------------------------------------------ pure helpers */

export function mapMemberRole(raw: unknown): QqMemberRole {
  return raw === 'member' || raw === 'admin' || raw === 'owner' ? raw : 'unknown';
}

/** Trim to the platform length budget (chars + UTF-8 bytes) without splitting emoji. */
export function truncateQqText(
  text: string,
  max = MAX_QQ_TEXT_LENGTH,
  maxBytes = MAX_QQ_TEXT_BYTES,
): string {
  const normalized = (text ?? '').trim();
  if (normalized.length <= max && Buffer.byteLength(normalized, 'utf8') <= maxBytes) {
    return normalized;
  }
  const suffix = '…';
  let clipped = '';
  let bytes = Buffer.byteLength(suffix, 'utf8');
  for (const char of Array.from(normalized)) {
    const size = Buffer.byteLength(char, 'utf8');
    if (clipped.length + char.length > max - suffix.length) break;
    if (bytes + size > maxBytes) break;
    clipped += char;
    bytes += size;
  }
  return `${clipped}${suffix}`;
}

/**
 * Map one group message payload (`d`) into the normalized shape. Handles both
 * the legacy `GROUP_AT_MESSAGE_CREATE` and the newer `GROUP_MESSAGE_CREATE`
 * (all group messages) shape. Returns null when the payload is unusable
 * (missing group_openid/id).
 */
export function mapGroupAtMessageEvent(raw: unknown): QqIncomingMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  const payload = raw as Record<string, unknown>;
  const groupOpenId = typeof payload.group_openid === 'string' ? payload.group_openid : '';
  const messageId = typeof payload.id === 'string' ? payload.id : '';
  if (groupOpenId === '' || messageId === '') return null;
  const author =
    payload.author && typeof payload.author === 'object'
      ? (payload.author as Record<string, unknown>)
      : {};
  const memberOpenId = typeof author.member_openid === 'string' ? author.member_openid : '';
  const content =
    typeof payload.content === 'string' ? stripLeadingQqMentions(payload.content) : '';
  const timestamp = typeof payload.timestamp === 'string' ? payload.timestamp : null;
  return {
    provider: PROVIDER,
    groupOpenId,
    memberOpenId,
    memberRole: mapMemberRole(author.member_role),
    messageId,
    text: content,
    receivedAt: timestamp ?? new Date().toISOString(),
    raw,
  };
}

/**
 * `GROUP_MESSAGE_CREATE` carries the raw `content` including mention tokens
 * (`<@F409...> 帮助`), so strip them before command parsing. `GROUP_AT_MESSAGE_CREATE`
 * already arrives without the leading token, which makes this a no-op there.
 */
export function stripLeadingQqMentions(text: string): string {
  return text.replace(/<@!?[^>\s]{1,64}>/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * True when the bot itself is mentioned. `GROUP_MESSAGE_CREATE` is pushed for
 * every group message, so commands must be gated on `mentions[].is_you`
 * (older payloads omit `mentions`, and `GROUP_AT_MESSAGE_CREATE` is @-only).
 */
export function isBotMentioned(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const mentions = (raw as Record<string, unknown>).mentions;
  if (!Array.isArray(mentions)) return false;
  return mentions.some((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const mention = entry as Record<string, unknown>;
    return mention.is_you === true;
  });
}

/** Both event names carry the same `d` shape; only the delivery scope differs. */
const QQ_GROUP_MESSAGE_EVENTS = new Set(['GROUP_AT_MESSAGE_CREATE', 'GROUP_MESSAGE_CREATE']);

/* -------------------------------------------------------------- transport */

export interface OfficialQqTransportOptions {
  appId: string;
  appSecret: string;
  fetchImpl?: QqFetch;
  socketFactory?: QqSocketFactory;
  now?: () => number;
  logger?: QqLogger;
  /** Tests force short heartbeats; production uses the op10 hello interval. */
  heartbeatIntervalMs?: number;
  /**
   * How long a timer-initiated heartbeat may wait for op 11 before the socket
   * is treated as half-open. Defaults to min(interval, 15s) with a 5s floor.
   */
  heartbeatAckTimeoutMs?: number;
  /** Maximum time from connect start to READY/RESUMED (default 15s). */
  connectTimeoutMs?: number;
  /** How long an outage must last before `qq.gateway_disconnected` (default 3min). */
  disconnectAlertMs?: number;
  /**
   * Called for both gateway availability events so the hosting app can persist
   * them to its event table (package 2 alert bridge). Never throws into the
   * transport: exceptions are swallowed here.
   */
  onGatewayEvent?: QqGatewayEventHandler;
  /**
   * Called on every transport state transition (connecting / connected /
   * disconnected / error / stopped). Used by the runtime to keep the
   * `qq_bot_state` mirror in sync; must stay cheap and non-throwing.
   */
  onStatusChange?: (status: QqTransportStatus) => void;
  /** Reconnect backoff base (default 1000ms; tests use a few ms). */
  reconnectBaseDelayMs?: number;
  maxTextLength?: number;
  autoReconnect?: boolean;
}

interface CachedToken {
  value: string;
  expiresAtMs: number;
}

export function createOfficialQqTransport(options: OfficialQqTransportOptions): QqTransport {
  const fetchImpl = options.fetchImpl ?? defaultFetch;
  const socketFactory = options.socketFactory ?? defaultSocketFactory;
  const now = options.now ?? (() => Date.now());
  const logger = options.logger ?? silentLogger;
  const maxTextLength = options.maxTextLength ?? MAX_QQ_TEXT_LENGTH;
  const autoReconnect = options.autoReconnect !== false;
  const secrets = [options.appSecret];

  let state: QqTransportState = 'disabled';
  let enabled = false;
  let connectedAt: string | null = null;
  let lastEventAt: string | null = null;
  let lastError: string | null = null;
  let stopped = true;

  let token: CachedToken | null = null;
  let socket: QqSocket | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let heartbeatAckTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatAwaitingAck = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempts = 0;
  let heartbeatIntervalMs = 0;
  let sessionId: string | null = null;
  let lastSeq: number | null = null;
  /** Generation guard so a timed-out connect can never install a stale socket. */
  let connectAttempt = 0;
  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  /** Outage watchdog: set on the first failed/disconnected moment of one outage. */
  let outageStartedAtMs: number | null = null;
  let outageAlertTimer: ReturnType<typeof setTimeout> | null = null;
  let outageAlertEmitted = false;
  const handlers = new Set<(message: QqIncomingMessage) => void>();
  const msgSeqByMessageId = new Map<string, number>();

  const connectTimeoutMs = Math.max(
    1,
    options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
  );
  const disconnectAlertMs = Math.max(
    1,
    options.disconnectAlertMs ?? DEFAULT_DISCONNECT_ALERT_MS,
  );
  const reconnectBaseDelayMs = Math.max(
    1,
    options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS,
  );

  const appIdMasked = maskAppId(options.appId);
  const apiBase = QQ_API_BASE;

  function emit(message: QqIncomingMessage): void {
    for (const handler of handlers) {
      try {
        handler(message);
      } catch (error) {
        logger.warn('QQ 消息处理失败', { error: sanitizeQqError(error, secrets) });
      }
    }
  }

  function buildStatus(): QqTransportStatus {
    return {
      enabled,
      provider: PROVIDER,
      state,
      connectedAt,
      lastEventAt,
      lastError,
      appIdMasked,
    };
  }

  let lastNotifiedStatus = '';

  /**
   * Emit only real state transitions (same state + lastError is deduped) so a
   * heartbeat or a repeated READY never turns into a DB write.
   */
  function notifyStatusChange(): void {
    const status = buildStatus();
    const signature = `${status.enabled ? 1 : 0}|${status.state}|${status.lastError ?? ''}`;
    if (signature === lastNotifiedStatus) return;
    lastNotifiedStatus = signature;
    try {
      options.onStatusChange?.(status);
    } catch (error) {
      logger.warn('QQ 状态变更回调失败', {
        state: status.state,
        error: sanitizeQqError(error, secrets),
      });
    }
  }

  function setError(failure: QqFailure | string): void {
    lastError = typeof failure === 'string' ? failure : failure.message;
    state = 'error';
    notifyStatusChange();
  }

  function sendPayload(payload: Record<string, unknown>): void {
    if (!socket) return;
    try {
      socket.send(JSON.stringify(payload));
    } catch (error) {
      logger.warn('QQ WebSocket 发送失败', { error: sanitizeQqError(error, secrets) });
    }
  }

  async function getAccessToken(force = false): Promise<string> {
    const stamp = now();
    if (!force && token && stamp < token.expiresAtMs - TOKEN_REFRESH_AHEAD_MS) {
      return token.value;
    }
    const response = await fetchImpl(QQ_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appId: options.appId, clientSecret: options.appSecret }),
    });
    const text = await response.text();
    let payload: Record<string, unknown> | null = null;
    try {
      payload = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    } catch {
      payload = null;
    }
    if (!response.ok) {
      throw new QqFailureError(classifyQqHttpFailure(response.status, payload, text));
    }
    const accessToken = payload && typeof payload.access_token === 'string' ? payload.access_token : '';
    if (accessToken === '') {
      throw new QqFailureError({
        kind: 'auth',
        message: 'QQ access_token 响应缺少 access_token，请检查 AppID/AppSecret',
      });
    }
    const rawExpires = payload?.expires_in;
    const parsedExpires =
      typeof rawExpires === 'number' ? rawExpires : Number.parseInt(String(rawExpires ?? ''), 10);
    const expiresIn =
      Number.isFinite(parsedExpires) && parsedExpires > 0
        ? parsedExpires
        : DEFAULT_EXPIRES_IN_SECONDS;
    token = { value: accessToken, expiresAtMs: stamp + expiresIn * 1000 };
    logger.info('QQ access_token 已刷新', { expiresInSeconds: expiresIn });
    return accessToken;
  }

  async function fetchGatewayUrl(accessToken: string): Promise<string> {
    const response = await fetchImpl(QQ_GATEWAY_URL, {
      method: 'GET',
      headers: { authorization: `QQBot ${accessToken}` },
    });
    const text = await response.text();
    let payload: Record<string, unknown> | null = null;
    try {
      payload = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    } catch {
      payload = null;
    }
    if (!response.ok) {
      throw new QqFailureError(classifyQqHttpFailure(response.status, payload, text));
    }
    const url = payload && typeof payload.url === 'string' ? payload.url : '';
    if (!url.startsWith('wss://') && !url.startsWith('ws://')) {
      throw new QqFailureError({
        kind: 'network',
        message: 'QQ gateway 未返回可用的 WebSocket 地址',
      });
    }
    return url;
  }

  function stopHeartbeat(): void {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
    if (heartbeatAckTimer) clearTimeout(heartbeatAckTimer);
    heartbeatAckTimer = null;
    heartbeatAwaitingAck = false;
  }

  function heartbeatAckTimeoutMs(): number {
    if (options.heartbeatAckTimeoutMs !== undefined) {
      return Math.max(1, options.heartbeatAckTimeoutMs);
    }
    return Math.max(
      DEFAULT_HEARTBEAT_ACK_FLOOR_MS,
      Math.min(heartbeatIntervalMs, DEFAULT_HEARTBEAT_ACK_CEILING_MS),
    );
  }

  /** Timer-initiated heartbeat; op 11 must come back or the socket is half-open. */
  function sendHeartbeat(): void {
    if (stopped) return;
    if (heartbeatAwaitingAck) {
      onHeartbeatTimeout();
      return;
    }
    sendPayload({ op: 1, d: lastSeq });
    heartbeatAwaitingAck = true;
    if (heartbeatAckTimer) clearTimeout(heartbeatAckTimer);
    heartbeatAckTimer = setTimeout(() => {
      heartbeatAckTimer = null;
      if (heartbeatAwaitingAck) onHeartbeatTimeout();
    }, heartbeatAckTimeoutMs());
    heartbeatAckTimer.unref?.();
  }

  function onHeartbeatAck(): void {
    heartbeatAwaitingAck = false;
    if (heartbeatAckTimer) {
      clearTimeout(heartbeatAckTimer);
      heartbeatAckTimer = null;
    }
  }

  /**
   * A TCP connection that never answers heartbeats is half-open: it may look
   * "connected" forever and silently stop delivering events. Tear it down and
   * let the normal exponential-backoff reconnect take over.
   */
  function onHeartbeatTimeout(): void {
    if (stopped) return;
    heartbeatAwaitingAck = false;
    logger.warn('QQ 心跳 ACK 超时，判定连接半开并重连', {
      state: 'half_open',
      ackTimeoutMs: heartbeatAckTimeoutMs(),
    });
    markDisconnected();
    forceReconnect();
  }

  function startHeartbeat(): void {
    stopHeartbeat();
    if (!(heartbeatIntervalMs > 0)) return;
    heartbeatTimer = setInterval(() => sendHeartbeat(), heartbeatIntervalMs);
    heartbeatTimer.unref?.();
  }

  /* -------------------------------------------------- connect / outage watchdog */

  function clearConnectTimer(): void {
    if (connectTimer) clearTimeout(connectTimer);
    connectTimer = null;
  }

  function armConnectTimer(attempt: number): void {
    clearConnectTimer();
    connectTimer = setTimeout(() => {
      connectTimer = null;
      if (stopped || attempt !== connectAttempt || state === 'connected') return;
      onConnectTimeout();
    }, connectTimeoutMs);
    connectTimer.unref?.();
  }

  function onConnectTimeout(): void {
    if (stopped) return;
    // Invalidate any in-flight connect so a late gateway/socket result is dropped.
    connectAttempt += 1;
    clearConnectTimer();
    const current = socket;
    detachSocket();
    if (current) {
      try {
        current.close();
      } catch {
        /* already closed */
      }
    }
    setError({ kind: 'network', message: `QQ WebSocket 建连超时（${connectTimeoutMs}ms）` });
    logger.error('QQ WebSocket 建连超时', {
      state: 'error',
      timeoutMs: connectTimeoutMs,
    });
    markDisconnected();
    scheduleReconnect();
  }

  function clearOutageWatch(): void {
    if (outageAlertTimer) clearTimeout(outageAlertTimer);
    outageAlertTimer = null;
  }

  function emitGatewayEvent(event: QqGatewayEvent): void {
    try {
      options.onGatewayEvent?.(event);
    } catch (error) {
      logger.warn('QQ 网关事件回调失败', {
        type: event.type,
        error: sanitizeQqError(error, secrets),
      });
    }
  }

  function scheduleOutageAlert(): void {
    clearOutageWatch();
    if (outageStartedAtMs === null) return;
    outageAlertTimer = setTimeout(() => {
      outageAlertTimer = null;
      if (stopped || outageStartedAtMs === null || outageAlertEmitted) return;
      if (state === 'connected') return;
      outageAlertEmitted = true;
      const disconnectedMs = Math.max(0, now() - outageStartedAtMs);
      // Event data carries only state/timing — never message content.
      const event: QqGatewayEvent = {
        type: 'qq.gateway_disconnected',
        state: 'disconnected',
        disconnectedMs,
      };
      logger.warn('qq.gateway_disconnected', {
        type: event.type,
        state: event.state,
        disconnectedMs: event.disconnectedMs,
      });
      emitGatewayEvent(event);
    }, disconnectAlertMs);
    outageAlertTimer.unref?.();
  }

  function markDisconnected(): void {
    if (stopped) return;
    if (outageStartedAtMs === null) {
      outageStartedAtMs = now();
      outageAlertEmitted = false;
      scheduleOutageAlert();
    }
  }

  function markRecovered(): void {
    if (outageStartedAtMs === null) return;
    const disconnectedMs = Math.max(0, now() - outageStartedAtMs);
    clearOutageWatch();
    if (outageAlertEmitted) {
      const event: QqGatewayEvent = {
        type: 'qq.gateway_recovered',
        state: 'connected',
        disconnectedMs,
      };
      logger.info('qq.gateway_recovered', {
        type: event.type,
        state: event.state,
        disconnectedMs: event.disconnectedMs,
      });
      emitGatewayEvent(event);
    }
    outageStartedAtMs = null;
    outageAlertEmitted = false;
  }

  function clearReconnect(): void {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  function scheduleReconnect(): void {
    if (stopped || !autoReconnect) return;
    markDisconnected();
    reconnectAttempts += 1;
    const delayMs = Math.min(
      30_000,
      reconnectBaseDelayMs * 2 ** Math.min(reconnectAttempts - 1, 5),
    );
    clearReconnect();
    const timer = setTimeout(() => {
      reconnectTimer = null;
      void connect();
    }, delayMs);
    timer.unref?.();
    reconnectTimer = timer;
    logger.warn('QQ WebSocket 将重连', { delayMs, attempt: reconnectAttempts });
  }

  async function sendIdentifyOrResume(): Promise<void> {
    if (stopped) return;
    const accessToken = await getAccessToken();
    const tokenValue = `QQBot ${accessToken}`;
    if (sessionId && lastSeq !== null) {
      sendPayload({ op: 6, d: { token: tokenValue, session_id: sessionId, seq: lastSeq } });
      return;
    }
    sendPayload({
      op: 2,
      d: {
        token: tokenValue,
        intents: QQ_INTENT_GROUP_AND_C2C,
        shard: [0, 1],
        properties: {
          $os: process.platform,
          $browser: 'drama-tracker',
          $device: 'nas',
        },
      },
    });
  }

  function handleDispatch(payload: Record<string, unknown>): void {
    const type = typeof payload.t === 'string' ? payload.t : '';
    const data =
      payload.d && typeof payload.d === 'object' ? (payload.d as Record<string, unknown>) : {};
    if (type === 'READY') {
      sessionId = typeof data.session_id === 'string' ? data.session_id : null;
      connectedAt = new Date(now()).toISOString();
      reconnectAttempts = 0;
      lastError = null;
      state = 'connected';
      clearConnectTimer();
      markRecovered();
      notifyStatusChange();
      logger.info('QQ 机器人已连接', { shard: data.shard ?? null });
      return;
    }
    if (type === 'RESUMED') {
      reconnectAttempts = 0;
      lastError = null;
      state = 'connected';
      clearConnectTimer();
      markRecovered();
      notifyStatusChange();
      logger.info('QQ 机器人会话已恢复');
      return;
    }
    if (QQ_GROUP_MESSAGE_EVENTS.has(type)) {
      // `GROUP_MESSAGE_CREATE` is pushed for every group message; only react
      // when the bot is actually @-mentioned, otherwise the bot would answer
      // ordinary chatter.
      if (type === 'GROUP_MESSAGE_CREATE' && !isBotMentioned(data)) return;
      lastEventAt = new Date(now()).toISOString();
      const message = mapGroupAtMessageEvent(data);
      if (!message) {
        logger.warn('QQ 群消息解析失败，已忽略');
        return;
      }
      emit(message);
    }
  }

  function handlePayload(payload: Record<string, unknown>): void {
    const op = Number(payload.op);
    if (typeof payload.s === 'number') lastSeq = payload.s;
    const data =
      payload.d && typeof payload.d === 'object' ? (payload.d as Record<string, unknown>) : {};
    switch (op) {
      case 0:
        handleDispatch(payload);
        return;
      case 1:
        // Server-initiated heartbeat request: answer without arming the ACK
        // watchdog (the gateway does not ack this reply with op 11).
        sendPayload({ op: 1, d: lastSeq });
        return;
      case 11:
        // Heartbeat ACK: the only proof a quiet socket is still alive.
        onHeartbeatAck();
        return;
      case 7: {
        // Server requests a reconnect; the session can still be resumed.
        logger.warn('QQ 服务端要求重连');
        reconnectNow();
        return;
      }
      case 9: {
        // Invalid session: drop it and identify from scratch.
        logger.warn('QQ 会话失效，将重新 Identify');
        sessionId = null;
        lastSeq = null;
        reconnectNow();
        return;
      }
      case 10: {
        const interval = Number(data.heartbeat_interval);
        heartbeatIntervalMs =
          options.heartbeatIntervalMs && options.heartbeatIntervalMs > 0
            ? options.heartbeatIntervalMs
            : Number.isFinite(interval) && interval > 0
              ? interval
              : 41_250;
        startHeartbeat();
        void sendIdentifyOrResume().catch((error: unknown) => {
          const failure =
            error instanceof QqFailureError ? error.failure : classifyThrown(error, secrets);
          setError(failure);
          logger.error('QQ Identify 失败', { error: failure.message });
        });
        return;
      }
      default:
        return;
    }
  }

  function readSocketData(event: unknown): string | null {
    const data = (event as { data?: unknown } | null)?.data;
    if (typeof data === 'string') return data;
    if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
    if (ArrayBuffer.isView(data)) {
      return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
    }
    return null;
  }

  function onSocketMessage(event: unknown): void {
    const text = readSocketData(event);
    if (!text) return;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(text) as Record<string, unknown>;
    } catch {
      logger.warn('QQ WebSocket 收到无法解析的报文');
      return;
    }
    handlePayload(payload);
  }

  function detachSocket(): void {
    stopHeartbeat();
    socket = null;
  }

  function onSocketClose(): void {
    detachSocket();
    clearConnectTimer();
    if (stopped) return;
    state = 'connecting';
    logger.warn('QQ WebSocket 已断开');
    markDisconnected();
    notifyStatusChange();
    scheduleReconnect();
  }

  function onSocketError(event: unknown): void {
    lastError = sanitizeQqError(
      (event as { message?: string } | null)?.message ?? 'QQ WebSocket 连接出错',
      secrets,
    );
    state = 'error';
    markDisconnected();
    notifyStatusChange();
    logger.error('QQ WebSocket 连接出错', { error: lastError });
  }

  /** Explicit reconnect (op7/op9/half-open): no backoff, but still one attempt. */
  function reconnectNow(): void {
    clearReconnect();
    const current = socket;
    detachSocket();
    clearConnectTimer();
    if (current) {
      try {
        current.close();
      } catch {
        /* already closed */
      }
    }
    if (stopped) return;
    state = 'connecting';
    markDisconnected();
    notifyStatusChange();
    void connect();
  }

  /** Half-open: drop the zombie socket, then use the normal backoff path. */
  function forceReconnect(): void {
    clearReconnect();
    const current = socket;
    detachSocket();
    clearConnectTimer();
    if (current) {
      try {
        current.close();
      } catch {
        /* already closed */
      }
    }
    if (stopped) return;
    state = 'connecting';
    notifyStatusChange();
    scheduleReconnect();
  }

  async function connect(): Promise<void> {
    if (stopped) return;
    const attempt = (connectAttempt += 1);
    state = 'connecting';
    notifyStatusChange();
    markDisconnected();
    armConnectTimer(attempt);
    try {
      const accessToken = await getAccessToken();
      if (stopped || attempt !== connectAttempt) return;
      let gatewayUrl: string;
      try {
        gatewayUrl = await fetchGatewayUrl(accessToken);
      } catch (error) {
        const failure =
          error instanceof QqFailureError ? error.failure : classifyThrown(error, secrets);
        // The docs also allow dialing the websocket endpoint directly; a flaky
        // gateway discovery endpoint must not leave the bot permanently offline.
        if (failure.kind !== 'network' && failure.kind !== 'unknown') throw error;
        logger.warn('QQ gateway 发现失败，回退直连默认 WebSocket 地址', {
          error: failure.message,
        });
        gatewayUrl = QQ_DEFAULT_WS_URL;
      }
      if (stopped || attempt !== connectAttempt) return;
      const ws = socketFactory(gatewayUrl);
      if (stopped || attempt !== connectAttempt) {
        try {
          ws.close();
        } catch {
          /* the timed-out attempt owns no visible socket */
        }
        return;
      }
      socket = ws;
      // Guard every callback against a stale socket after a forced reconnect.
      const isCurrent = (): boolean => socket === ws;
      ws.addEventListener('message', (event: unknown) => {
        if (isCurrent()) onSocketMessage(event);
      });
      ws.addEventListener('close', () => {
        if (isCurrent()) onSocketClose();
      });
      ws.addEventListener('error', (event: unknown) => {
        if (isCurrent()) onSocketError(event);
      });
    } catch (error) {
      if (attempt !== connectAttempt) return;
      const failure =
        error instanceof QqFailureError ? error.failure : classifyThrown(error, secrets);
      setError(failure);
      logger.error('QQ 机器人连接失败', { kind: failure.kind, error: failure.message });
      markDisconnected();
      scheduleReconnect();
    }
  }

  function nextMsgSeq(messageId: string): number {
    const current = msgSeqByMessageId.get(messageId) ?? 0;
    const next = current + 1;
    if (msgSeqByMessageId.size >= MAX_MSG_SEQ_CACHE && !msgSeqByMessageId.has(messageId)) {
      const oldest = msgSeqByMessageId.keys().next();
      if (!oldest.done) msgSeqByMessageId.delete(oldest.value);
    }
    msgSeqByMessageId.set(messageId, next);
    return next;
  }

  async function sendGroupMessage(
    groupOpenId: string,
    body: Record<string, unknown>,
    passive: boolean,
  ): Promise<QqSendFailure> {
    if (!groupOpenId) {
      return { ok: false, passive, error: '缺少 group_openid，无法发送 QQ 消息' };
    }
    try {
      const accessToken = await getAccessToken();
      const response = await fetchImpl(
        `${apiBase}/v2/groups/${encodeURIComponent(groupOpenId)}/messages`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `QQBot ${accessToken}`,
          },
          body: JSON.stringify(body),
        },
      );
      const text = await response.text();
      let payload: Record<string, unknown> | null = null;
      try {
        payload = text ? (JSON.parse(text) as Record<string, unknown>) : null;
      } catch {
        payload = null;
      }
      const platformCode =
        payload && typeof payload.code === 'number' ? payload.code : null;
      if (!response.ok || (platformCode !== null && platformCode !== 0)) {
        const failure = classifyQqHttpFailure(response.status, payload, text);
        lastError = failure.message;
        logger.warn('QQ 消息发送失败', {
          kind: failure.kind,
          code: failure.code ?? null,
          error: failure.message,
          passive,
        });
        return {
          ok: false,
          passive,
          error: failure.message,
          ...(failure.code === undefined ? {} : { errorCode: String(failure.code) }),
          errorKind: failure.kind,
          ...(failure.actionable === undefined ? {} : { actionable: failure.actionable }),
          ...(failure.retryActiveAfterMs === undefined
            ? {}
            : { retryActiveAfterMs: failure.retryActiveAfterMs }),
        } satisfies QqSendFailure;
      }
      const messageId = payload && typeof payload.id === 'string' ? payload.id : undefined;
      return { ok: true, passive, ...(messageId ? { messageId } : {}) };
    } catch (error) {
      const failure =
        error instanceof QqFailureError ? error.failure : classifyThrown(error, secrets);
      lastError = failure.message;
      logger.warn('QQ 消息发送异常', { kind: failure.kind, error: failure.message, passive });
      return {
        ok: false,
        passive,
        error: failure.message,
        ...(failure.code === undefined ? {} : { errorCode: String(failure.code) }),
        errorKind: failure.kind,
        ...(failure.actionable === undefined ? {} : { actionable: failure.actionable }),
      } satisfies QqSendFailure;
    }
  }

  return {
    async start(): Promise<void> {
      if (!stopped && state !== 'disabled' && state !== 'error') return;
      stopped = false;
      enabled = true;
      reconnectAttempts = 0;
      lastError = null;
      state = 'connecting';
      notifyStatusChange();
      await connect();
    },
    async stop(): Promise<void> {
      stopped = true;
      enabled = false;
      clearReconnect();
      clearConnectTimer();
      clearOutageWatch();
      outageStartedAtMs = null;
      outageAlertEmitted = false;
      const current = socket;
      detachSocket();
      if (current) {
        try {
          current.close();
        } catch {
          /* already closed */
        }
      }
      sessionId = null;
      lastSeq = null;
      msgSeqByMessageId.clear();
      state = 'disabled';
      notifyStatusChange();
    },
    status(): QqTransportStatus {
      return buildStatus();
    },
    onMessage(handler): () => void {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    async reply(target: QqReplyTarget, text: string): Promise<QqSendResult> {
      if (!target.messageId) {
        return { ok: false, passive: true, error: '缺少 msg_id，无法被动回复' };
      }
      // Humanize ISO dates BEFORE truncating: `2026-11-26` grows to
      // `2026年11月26日`, and the cap must apply to what the client receives.
      const content = truncateQqText(humanizeDatesForClient(text), maxTextLength);
      if (content === '') {
        return { ok: false, passive: true, error: '回复内容为空' };
      }
      return sendGroupMessage(
        target.groupOpenId,
        {
          content,
          msg_type: 0,
          msg_id: target.messageId,
          msg_seq: nextMsgSeq(target.messageId),
        },
        true,
      );
    },
    async sendActive(groupOpenId: string, text: string): Promise<QqSendResult> {
      const content = truncateQqText(humanizeDatesForClient(text), maxTextLength);
      if (content === '') {
        return { ok: false, passive: false, error: '发送内容为空' };
      }
      return sendGroupMessage(groupOpenId, { content, msg_type: 0 }, false);
    },
  };
}

/** Internal marker so callers can preserve the classified kind. */
class QqFailureError extends Error {
  readonly failure: QqFailure;

  constructor(failure: QqFailure) {
    super(failure.message);
    this.name = 'QqFailureError';
    this.failure = failure;
  }
}
