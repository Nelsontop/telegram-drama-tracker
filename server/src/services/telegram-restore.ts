import { getAdapter } from '../runtime.ts';
import { recordEvent } from '../events.ts';
import {
  isTelegramSessionRevoked,
  profileSnapshot,
  refreshStatusFromAdapter,
} from './telegram.ts';
import { applyAdapterStateToSources } from './sources.ts';
import { isAdapterError } from '../adapters/types.ts';

export interface RestoreSessionResult {
  restored: boolean;
  reason: string | null;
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
 * The restore is best-effort and never blocks startup: failures are recorded as
 * events and leave the previous persisted state intact.
 */
export async function restoreTelegramSessionOnStartup(): Promise<RestoreSessionResult> {
  const adapter = getAdapter();
  if (adapter.mode !== 'playwright') {
    return { restored: false, reason: 'mock adapter (no persisted login)' };
  }
  const snapshot = profileSnapshot();
  if (!snapshot.connectedAt && !isTelegramSessionRevoked()) {
    // Never authorized before: nothing to restore; the admin must scan a QR.
    return { restored: false, reason: 'no previous authorization' };
  }
  try {
    await adapter.connect();
    const status = await refreshStatusFromAdapter();
    if (status.state === 'ready') {
      applyAdapterStateToSources('ready');
      recordEvent({
        category: 'telegram',
        message: `服务重启后已自动恢复 Telegram 会话${status.accountLabel ? `（${status.accountLabel}）` : ''}`,
      });
      return { restored: true, reason: null };
    }
    recordEvent({
      severity: 'warning',
      category: 'telegram',
      message: `服务重启后未能自动恢复 Telegram 会话（当前状态：${status.state}），请在来源页重新连接或扫码`,
    });
    return { restored: false, reason: status.state };
  } catch (error) {
    const reason = isAdapterError(error)
      ? `${error.code}: ${error.message}`
      : (error as Error).message;
    recordEvent({
      severity: 'warning',
      category: 'telegram',
      message: `服务重启后自动恢复 Telegram 会话失败：${reason}`,
    });
    return { restored: false, reason };
  }
}
