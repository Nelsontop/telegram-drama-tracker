import path from 'node:path';
import { getAdapter, getConfig } from '../runtime.ts';
import { getDb, get } from '../db/index.ts';
import { nowIso } from '../lib/util.ts';
import { AppError, errors } from '../lib/errors.ts';
import { recordEvent } from '../events.ts';
import {
  AdapterError,
  isAdapterError,
  type TelegramConnectionState,
  type TelegramStatus,
} from '../adapters/types.ts';

/**
 * Telegram authorization state lives in the single-row `telegram_profile`
 * table. The adapter is the source of truth for the live page state; this
 * service mirrors it into SQLite so status survives restarts and UI refreshes
 * do not have to hit the browser.
 *
 * The persistent profile directory is an internal implementation detail: only
 * its label may ever leave the server (VS02: no profile path in responses or
 * logs).
 */

const PROFILE_DIR_NAME = 'browser-profile';
const IDLE_STATE_AT = new Date(0).toISOString();

/**
 * True once the admin (or the adapter) has explicitly revoked the session in
 * this process. A freshly started process reports `disconnected` before it has
 * tried to restore the persisted browser profile — that is NOT a revocation and
 * must not mark existing sources as broken (see plan §10 / VS02 restart rules).
 */
let sessionRevoked = false;

export function isTelegramSessionRevoked(): boolean {
  return sessionRevoked;
}

export function resetTelegramSessionRevocation(): void {
  sessionRevoked = false;
}

export interface TelegramProfileSnapshot {
  state: TelegramConnectionState;
  accountLabel: string | null;
  accountId: string | null;
  lastError: string | null;
  lastStateAt: string;
  connectedAt: string | null;
}

interface TelegramProfileRow {
  id: number;
  profile_dir: string;
  state: string;
  account_label: string | null;
  account_id: string | null;
  build_fingerprint: string | null;
  last_error: string | null;
  last_state_at: string;
  connected_at: string | null;
}

export function telegramProfileDir(): string {
  return path.join(getConfig().dataDir, PROFILE_DIR_NAME);
}

/** Safe display label; never the absolute path. */
export function telegramProfileLabel(): string {
  return PROFILE_DIR_NAME;
}

/**
 * Defensive scrub for adapter-provided text: even if a browser error embeds
 * the profile/data directory, responses must not expose absolute paths (VS02).
 */
export function sanitizeTelegramText(text: string | null): string | null {
  if (!text) return text;
  let result = text;
  for (const secretPath of [telegramProfileDir(), getConfig().dataDir]) {
    if (!secretPath) continue;
    result = result.split(secretPath).join('<data-dir>');
    result = result.split(secretPath.split(path.sep).join('/')).join('<data-dir>');
  }
  return result;
}

function readRow(): TelegramProfileRow | undefined {
  return get<TelegramProfileRow>('SELECT * FROM telegram_profile WHERE id = 1');
}

export function profileSnapshot(): TelegramProfileSnapshot {
  const row = readRow();
  if (!row) {
    return {
      state: 'disconnected',
      accountLabel: null,
      accountId: null,
      lastError: null,
      lastStateAt: IDLE_STATE_AT,
      connectedAt: null,
    };
  }
  return {
    state: row.state as TelegramConnectionState,
    accountLabel: row.account_label,
    accountId: row.account_id,
    lastError: row.last_error,
    lastStateAt: row.last_state_at,
    connectedAt: row.connected_at,
  };
}

/** Mirrors one adapter status snapshot into `telegram_profile`. */
function syncProfile(status: TelegramStatus): TelegramConnectionState | null {
  const now = nowIso();
  const previous = readRow();
  const connectedAt =
    status.state === 'ready' ? (previous?.connected_at ?? now) : (previous?.connected_at ?? null);
  getDb()
    .prepare(
      `INSERT INTO telegram_profile
         (id, profile_dir, state, account_label, account_id, build_fingerprint, last_error, last_state_at, connected_at)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         profile_dir = excluded.profile_dir,
         state = excluded.state,
         account_label = excluded.account_label,
         account_id = excluded.account_id,
         build_fingerprint = excluded.build_fingerprint,
         last_error = excluded.last_error,
         last_state_at = excluded.last_state_at,
         connected_at = excluded.connected_at`,
    )
    .run(
      telegramProfileDir(),
      status.state,
      status.accountLabel,
      status.accountId,
      status.buildFingerprint,
      status.lastError,
      status.lastStateAt ?? now,
      connectedAt,
    );
  const before = (previous?.state ?? null) as TelegramConnectionState | null;
  if (status.state === 'ready') sessionRevoked = false;
  if (before !== status.state) {
    recordEvent({
      category: 'telegram',
      message: `Telegram 状态变为 ${status.state}`,
      data: { from: before, to: status.state },
    });
  }
  return before;
}

/** Adapter status + profile table sync (contract §3). */
export async function refreshStatusFromAdapter(): Promise<TelegramStatus> {
  const raw = await getAdapter().status();
  const status: TelegramStatus = {
    ...raw,
    lastError: sanitizeTelegramText(raw.lastError),
  };
  syncProfile(status);
  return status;
}

function fallbackStatus(): TelegramStatus {
  const snapshot = profileSnapshot();
  const adapter = getAdapter();
  return {
    state: snapshot.state,
    mode: adapter.mode,
    accountLabel: snapshot.accountLabel,
    accountId: snapshot.accountId,
    lastError: sanitizeTelegramText(snapshot.lastError),
    lastStateAt: snapshot.lastStateAt,
    buildFingerprint: null,
    capabilities: { qrLogin: false, scan: false, download: false, linkProbe: false },
  };
}

/**
 * Status that never throws: if the adapter itself cannot report (browser
 * missing, page crashed), describe the last persisted state instead.
 */
export async function loadTelegramStatus(): Promise<TelegramStatus> {
  try {
    return await refreshStatusFromAdapter();
  } catch {
    return fallbackStatus();
  }
}

/** Throws `AdapterError('not_connected')` unless the account is authorized. */
export async function ensureReady(): Promise<TelegramStatus> {
  const status = await refreshStatusFromAdapter();
  if (status.state !== 'ready') {
    throw new AdapterError('not_connected', 'Telegram 尚未授权');
  }
  return status;
}

/** Marks the persisted profile as requiring a fresh authorization (VS02 revoke). */
export function markAuthRequired(message = '授权已失效，请重新授权'): void {
  sessionRevoked = true;
  const now = nowIso();
  const previous = readRow();
  getDb()
    .prepare(
      `INSERT INTO telegram_profile
         (id, profile_dir, state, account_label, account_id, build_fingerprint, last_error, last_state_at, connected_at)
       VALUES (1, ?, 'disconnected', NULL, NULL, NULL, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         state = 'disconnected',
         account_label = NULL,
         account_id = NULL,
         last_error = excluded.last_error,
         last_state_at = excluded.last_state_at`,
    )
    .run(telegramProfileDir(), message, now, previous?.connected_at ?? null);
  recordEvent({
    severity: 'warning',
    category: 'telegram',
    message: 'Telegram 授权需要重新登录',
  });
}

function statusError(
  statusCode: number,
  code: string,
  message: string,
  details?: unknown,
): AppError {
  return new AppError(statusCode, code, message, details);
}

/**
 * Maps adapter failures to HTTP errors. `not_connected` maps to
 * `409 conflict` + `code: 'not_connected'` as defined by the contract.
 * Messages never include profile paths or credentials.
 */
export function toTelegramAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (isAdapterError(error)) {
    switch (error.code) {
      case 'not_connected':
        return statusError(409, 'not_connected', 'Telegram 尚未授权');
      case 'unauthorized':
        return statusError(409, 'reauth_required', '授权已失效，请重新授权');
      case 'flood_wait':
        return statusError(429, 'rate_limited', 'Telegram 请求过于频繁，请稍后再试', {
          retryAfterSeconds: error.retryAfterSeconds ?? 60,
        });
      case 'web_changed':
        return statusError(503, 'web_changed', '官方 Web 页面已变化，适配器需要更新');
      case 'unsupported':
        return statusError(503, 'unsupported', '当前适配器不支持该操作');
      /**
       * 单页会话被另一个 bot 动作占着：**暂时**（不是「不支持」）。与
       * `bot-query.toBotQueryError` 同语义同形状（503 `adapter_busy` + 同一句固定
       * 文案），文案来源是 `adapters/playwright.BOT_CHAT_BUSY_MESSAGE`；这里不 import
       * 那个模块（会把 playwright-core 拉进 telegram 服务的依赖图），两者相等由
       * `test/124-adapter-retry-contract.test.ts` 对拍钉住。
       */
      case 'bot_chat_busy':
        return statusError(503, 'adapter_busy', '浏览器会话正被机器人查询占用，请稍后重试');
      /**
       * 请求内容/游标本身不可用：改码之前这条路径也是 503 `unsupported` + 这句
       * 固定文案（用户可见文案逐字不变）。
       */
      case 'invalid_request':
      case 'invalid_cursor':
        return statusError(503, 'unsupported', '当前适配器不支持该操作');
      case 'network':
        return statusError(503, 'network', '网络不可用，请检查网络或代理');
      case 'browser_launch_failed':
        // 进程根本没起来的确定性故障：文案必须指向可执行文件，不能引用户去查代理。
        return statusError(
          503,
          'browser_launch_failed',
          '浏览器（Chromium）启动失败，请检查 CHROMIUM_EXECUTABLE 指向的构建在本机是否可运行（不是网络问题）',
        );
      case 'message_deleted':
        return statusError(409, 'message_deleted', '来源消息已被删除');
      case 'attachment_unavailable':
        return statusError(409, 'attachment_unavailable', '附件不可用或已被删除');
      case 'storage':
        return statusError(507, 'storage', '暂存目录写入失败');
      default:
        return statusError(503, 'adapter_error', 'Telegram 适配器暂时不可用');
    }
  }
  return errors.serviceUnavailable('Telegram 适配器暂时不可用');
}
