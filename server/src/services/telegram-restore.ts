import { getAdapter } from '../runtime.ts';
import { recordEvent } from '../events.ts';
import {
  isAdapterError,
  type TelegramConnectionState,
  type TelegramStatus,
} from '../adapters/types.ts';
import {
  isTelegramSessionRevoked,
  profileSnapshot,
  refreshStatusFromAdapter,
} from './telegram.ts';
import { applyAdapterStateToSources } from './sources.ts';

export interface RestoreSessionResult {
  restored: boolean;
  reason: string | null;
}

export interface RestoreSessionOptions {
  /** Total connect attempts including the first. Defaults to 4. */
  attempts?: number;
  /** Delay before retry n is `delaysMs[n - 1]`. Defaults to 30s / 60s / 120s. */
  delaysMs?: number[];
}

const DEFAULT_ATTEMPTS = 4;
const DEFAULT_RETRY_DELAYS_MS = [30_000, 60_000, 120_000];

/** Failures that waiting for the network/proxy cannot fix. */
const NON_RETRYABLE_CODES: ReadonlySet<string> = new Set([
  'unsupported',
  'unauthorized',
  // Chromium 二进制在本机跑不起来：等网络不会变好，重试只会在日志里刷假失败。
  'browser_launch_failed',
]);

/** Page states that mean the persisted profile no longer holds a login. */
const INVALID_SESSION_STATES: ReadonlySet<TelegramConnectionState> = new Set([
  'qr_pending',
  'password_pending',
]);

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function describeError(error: unknown): string {
  return isAdapterError(error) ? `${error.code}: ${error.message}` : (error as Error).message;
}

function errorCode(error: unknown): string | null {
  return isAdapterError(error) ? error.code : null;
}

/** Adapter state, or null when the adapter cannot report it. */
async function adapterState(): Promise<TelegramConnectionState | null> {
  try {
    return (await getAdapter().status()).state;
  } catch {
    return null;
  }
}

/** Persisted/adapter state that proves the session must be re-authorized. */
async function invalidSessionState(): Promise<TelegramConnectionState | null> {
  try {
    const status = await refreshStatusFromAdapter();
    return INVALID_SESSION_STATES.has(status.state) ? status.state : null;
  } catch {
    return null;
  }
}

/**
 * Called once at server startup (plan §10 graceful-restart contract).
 *
 * The Telegram authorization lives inside the persistent browser profile. A
 * restarted process therefore starts with the adapter in `disconnected` before
 * it has launched Chromium. Without this restore step the UI would show the
 * account as logged out (and the scheduler would skip scans) even though the
 * profile is still authorized.
 *
 * A NAS boot can take a while to bring up networking/proxies, so a single
 * failed connect is not treated as a lost session: the restore backs off and
 * retries, stopping early when the adapter is already ready (manual connect),
 * the session was revoked, or the page asks for a QR/password again.
 *
 * The restore is best-effort and never blocks startup: failures are recorded as
 * events and leave the previous persisted state intact.
 */
export async function restoreTelegramSessionOnStartup(
  options: RestoreSessionOptions = {},
): Promise<RestoreSessionResult> {
  const adapter = getAdapter();
  if (adapter.mode !== 'playwright') {
    return { restored: false, reason: 'mock adapter (no persisted login)' };
  }
  const snapshot = profileSnapshot();
  if (!snapshot.connectedAt && !isTelegramSessionRevoked()) {
    // Never authorized before: nothing to restore; the admin must scan a QR.
    return { restored: false, reason: 'no previous authorization' };
  }
  if (isTelegramSessionRevoked()) {
    // An explicit logout must not silently re-authorize the profile.
    return { restored: false, reason: 'session revoked' };
  }

  const attempts = Math.max(1, Math.floor(options.attempts ?? DEFAULT_ATTEMPTS));
  const delaysMs = options.delaysMs ?? DEFAULT_RETRY_DELAYS_MS;

  let attempted = 0;
  let warnedFirstFailure = false;
  let lastReason = 'unknown';

  // One warning for the failure chain, not one per attempt.
  const warnFirstFailure = (reason: string): void => {
    if (warnedFirstFailure) return;
    warnedFirstFailure = true;
    recordEvent({
      severity: 'warning',
      category: 'telegram',
      message: `服务重启后自动恢复 Telegram 会话失败：${reason}，稍后自动重试`,
    });
  };

  const recordFinalFailure = (
    reason: string,
    severity: 'warning' | 'error' = 'error',
  ): RestoreSessionResult => {
    recordEvent({
      severity,
      category: 'telegram',
      message: `服务重启后自动恢复 Telegram 会话失败：${reason}（已尝试 ${attempted} 次）`,
    });
    return { restored: false, reason };
  };

  const recordRestored = (label: string | null): RestoreSessionResult => {
    applyAdapterStateToSources('ready');
    recordEvent({
      category: 'telegram',
      message: `服务重启后已自动恢复 Telegram 会话${label ? `（${label}）` : ''}`,
    });
    return { restored: true, reason: null };
  };

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (attempt > 1) {
      await sleep(delaysMs[attempt - 2] ?? 0);
      // A manual connect during the backoff may already have restored the page;
      // it records its own success event, so do not emit a duplicate here.
      if ((await adapterState()) === 'ready') {
        applyAdapterStateToSources('ready');
        return { restored: true, reason: null };
      }
      if (isTelegramSessionRevoked()) {
        return { restored: false, reason: 'session revoked' };
      }
    }

    attempted = attempt;
    try {
      await adapter.connect();
    } catch (error) {
      lastReason = describeError(error);
      // A manual connect holds the profile lock while it runs: if the adapter is
      // already ready, treat the restore as done instead of retrying into it.
      if ((await adapterState()) === 'ready') {
        applyAdapterStateToSources('ready');
        return { restored: true, reason: null };
      }
      if (isTelegramSessionRevoked()) {
        return { restored: false, reason: 'session revoked' };
      }
      const code = errorCode(error);
      if (code !== null && NON_RETRYABLE_CODES.has(code)) {
        return recordFinalFailure(lastReason);
      }
      const invalid = await invalidSessionState();
      if (invalid !== null) {
        return recordFinalFailure(`当前状态：${invalid}，需要重新扫码登录`, 'warning');
      }
      if (attempt >= attempts) {
        return recordFinalFailure(lastReason);
      }
      warnFirstFailure(lastReason);
      continue;
    }

    let status: TelegramStatus;
    try {
      status = await refreshStatusFromAdapter();
    } catch (error) {
      lastReason = describeError(error);
      if (attempt >= attempts) {
        return recordFinalFailure(lastReason);
      }
      warnFirstFailure(lastReason);
      continue;
    }

    if (status.state === 'ready') {
      return recordRestored(status.accountLabel);
    }
    if (INVALID_SESSION_STATES.has(status.state)) {
      return recordFinalFailure(`当前状态：${status.state}，需要重新扫码登录`, 'warning');
    }
    lastReason = `当前状态：${status.state}`;
    if (attempt >= attempts) {
      return recordFinalFailure(lastReason);
    }
    warnFirstFailure(lastReason);
  }

  return recordFinalFailure(lastReason);
}
