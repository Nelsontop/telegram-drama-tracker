/**
 * QQ bot runtime registry (QQ01) — mirrors server/src/workers/registry.ts.
 *
 * Responsibilities:
 *  - read settings, build the official transport when enabled/configured,
 *    otherwise install the safe disabled transport;
 *  - forward normalized messages to the command workflow (./workflow.ts) and
 *    start the progress notifier (./progress.ts). Both are static imports: the
 *    "sibling module may not exist yet" state (tolerated dynamic import) ended
 *    when QQ02/QQ03 shipped.
 */

import { run } from '../../db/index.ts';
import { recordEvent } from '../../events.ts';
import { nowIso } from '../../lib/util.ts';
import { getSettings } from '../settings.ts';
import { createDisabledQqTransport } from './transport.ts';
import {
  getQqTransport,
  isQqTransportInjected,
  setQqTransport,
  type QqIncomingMessage,
  type QqProvider,
  type QqTransport,
  type QqTransportStatus,
} from './transport.ts';
import { createOfficialQqTransport, sanitizeQqError } from './official.ts';
import { loadQqCredentials } from './credentials.ts';
import { startProgressNotifier, stopProgressNotifier } from './progress.ts';
import {
  enqueueIncomingMessage,
  startFinalReplyFlusher,
  stopFinalReplyFlusher,
  type QqAsyncDispatchResult,
} from './workflow.ts';

export interface QqRuntimeModules {
  workflow: boolean;
  progress: boolean;
}

export interface QqRuntimeStatus {
  running: boolean;
  enabled: boolean;
  provider: QqProvider;
  startedAt: string | null;
  modules: QqRuntimeModules;
  transport: QqTransportStatus;
  lastError: string | null;
  /** Real QQ platform access can only be verified on the NAS with live data. */
  realNetworkVerified: false;
  note: string;
}

const REAL_ACCEPTANCE_NOTE = '真实 QQ 平台接入待验收（需真实 AppID/AppSecret 与机器人进群后 @ 测试）';

let started = false;
let startedAt: string | null = null;
let unsubscribe: (() => void) | null = null;

const modules: QqRuntimeModules = { workflow: false, progress: false };

function recordQqEvent(
  severity: 'info' | 'warning' | 'error',
  message: string,
  data?: unknown,
): void {
  try {
    recordEvent({ severity, category: 'qq', message, data });
  } catch {
    /* logging must never break the runtime */
  }
}

const transportLogger = {
  info(message: string, data?: unknown): void {
    recordQqEvent('info', message, data);
  },
  warn(message: string, data?: unknown): void {
    recordQqEvent('warning', message, data);
  },
  error(message: string, data?: unknown): void {
    recordQqEvent('error', message, data);
  },
};

/**
 * Arm the final-reply retry loop (ADR-0002 "exactly once"). This is a start-order
 * precondition, not a detail: the gateway may hand over a message the moment it
 * connects, and a final reply enqueued at that point is only ever delivered by
 * this loop — see `startQqRuntime`.
 *
 * A failure only degrades final-reply delivery (the pre-existing behaviour), it
 * does not abort the connection.
 */
function startWorkflowModule(): void {
  startFinalReplyFlusher();
  modules.workflow = true;
}

/**
 * Transport → workflow edge. The transport callback is synchronous and
 * fire-and-forget while `enqueueIncomingMessage` acks now and finishes in the
 * per-group queue, so this returns nothing.
 *
 * `QqAsyncDispatchResult` (the `acked` / `queued` facts) is deliberately not
 * consumed here: the workflow already persists both facts into
 * `qq_commands.state` and `qq_replies`, and a second copy in the runtime would
 * be a second truth for the same fact. What matters on this edge is only that a
 * rejection is never lost, hence the explicit `void` + `catch`.
 */
function forwardToWorkflow(message: QqIncomingMessage): void {
  const dispatched: Promise<QqAsyncDispatchResult> = enqueueIncomingMessage(message);
  void dispatched.catch((error: unknown) => {
    recordQqEvent('error', 'QQ 指令处理失败', {
      messageId: message.messageId,
      error: sanitizeQqError(error),
    });
  });
}

function startProgressModule(): void {
  try {
    startProgressNotifier();
    modules.progress = true;
  } catch (error) {
    modules.progress = false;
    recordQqEvent('error', 'QQ 进展通知模块启动失败', { error: sanitizeQqError(error) });
  }
}

function stopProgressModule(): void {
  // `startProgressNotifier` returns `stopProgressNotifier` itself, so this one
  // idempotent call covers both "subscribed" and "never started".
  try {
    stopProgressNotifier();
  } catch (error) {
    recordQqEvent('warning', 'QQ 进展通知模块停止时出错', { error: sanitizeQqError(error) });
  }
  modules.progress = false;
}

function stopWorkflowModule(): void {
  try {
    stopFinalReplyFlusher();
  } catch (error) {
    recordQqEvent('warning', 'QQ 最终回复补发器停止失败', {
      error: sanitizeQqError(error),
    });
  }
  modules.workflow = false;
}

function resetModuleState(): void {
  unsubscribe?.();
  unsubscribe = null;
  stopWorkflowModule();
  modules.progress = false;
}

function persistState(input: {
  enabled: boolean;
  state: string;
  lastError: string | null;
  connectedAt: string | null;
  lastEventAt: string | null;
}): void {
  try {
    run(
      `INSERT INTO qq_bot_state
         (id, provider, enabled, state, last_error, connected_at, last_event_at, updated_at)
       VALUES (1, 'official', ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         provider = excluded.provider,
         enabled = excluded.enabled,
         state = excluded.state,
         last_error = excluded.last_error,
         connected_at = excluded.connected_at,
         last_event_at = excluded.last_event_at,
         updated_at = excluded.updated_at`,
      input.enabled ? 1 : 0,
      input.state,
      input.lastError,
      input.connectedAt,
      input.lastEventAt,
      nowIso(),
    );
  } catch {
    /* state mirror is best-effort; transport.status() stays authoritative */
  }
}

let lastMirrorSignature = '';

/**
 * Keep the `qq_bot_state` mirror in sync without turning every heartbeat into a
 * DB write: identical (enabled, state, lastError) transitions are skipped.
 * `persistState` already swallows DB failures, so this stays best-effort.
 */
function persistStatus(status: QqTransportStatus): void {
  const enabled = started && status.enabled;
  const signature = `${enabled ? 1 : 0}|${status.state}|${status.lastError ?? ''}`;
  if (signature === lastMirrorSignature) return;
  persistState({
    enabled,
    state: status.state,
    lastError: status.lastError,
    connectedAt: status.connectedAt,
    lastEventAt: status.lastEventAt,
  });
  lastMirrorSignature = signature;
}

function persistFromTransport(transport: QqTransport): void {
  persistStatus(transport.status());
}

/** Optional gateway watchdog tuning for the official transport (env only). */
function envMs(name: string): number | null {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 1 ? Math.trunc(value) : null;
}

/** Resolve the transport that should run: injected (tests) > official > disabled. */
function resolveTransport(): QqTransport {
  if (isQqTransportInjected()) return getQqTransport();
  const credentials = loadQqCredentials();
  if (!credentials) {
    const disabled = createDisabledQqTransport('未配置 QQ 机器人 AppID/AppSecret');
    setQqTransport(disabled);
    recordQqEvent('warning', 'QQ 机器人已启用但缺少 AppID/AppSecret，保持未连接状态');
    return disabled;
  }
  const connectTimeoutMs = envMs('QQ_GATEWAY_CONNECT_TIMEOUT_MS');
  const heartbeatAckTimeoutMs = envMs('QQ_GATEWAY_HEARTBEAT_ACK_MS');
  const disconnectAlertMs = envMs('QQ_GATEWAY_DISCONNECT_ALERT_MS');
  const official = createOfficialQqTransport({
    appId: credentials.appId,
    appSecret: credentials.appSecret,
    logger: transportLogger,
    onStatusChange: persistStatus,
    // Package 2 consumes these rows from the events table; the callback carries
    // state/timing only (never message content).
    onGatewayEvent: (event) => {
      try {
        recordEvent({
          severity: event.type === 'qq.gateway_disconnected' ? 'warning' : 'info',
          category: event.type,
          refType: 'qq_gateway',
          message: event.type,
          data: {
            type: event.type,
            state: event.state,
            disconnectedMs: event.disconnectedMs,
          },
        });
      } catch {
        /* observability must never break the transport */
      }
    },
    ...(connectTimeoutMs === null ? {} : { connectTimeoutMs }),
    ...(heartbeatAckTimeoutMs === null ? {} : { heartbeatAckTimeoutMs }),
    ...(disconnectAlertMs === null ? {} : { disconnectAlertMs }),
  });
  setQqTransport(official);
  return official;
}

export async function startQqRuntime(): Promise<QqRuntimeStatus> {
  if (started) return qqRuntimeStatus();
  started = true;
  startedAt = nowIso();
  const settings = getSettings();
  if (!settings.qqBotEnabled) {
    stopProgressModule();
    resetModuleState();
    const disabled = isQqTransportInjected()
      ? getQqTransport()
      : createDisabledQqTransport('QQ 机器人未启用');
    setQqTransport(disabled);
    persistState({ enabled: false, state: 'disabled', lastError: null, connectedAt: null, lastEventAt: null });
    return qqRuntimeStatus();
  }

  const transport = resolveTransport();
  unsubscribe = transport.onMessage(forwardToWorkflow);
  // Start order is a contract, spelled out instead of hidden in a loader:
  // the subscription exists, then the final-reply flusher is armed, and only
  // then may the transport connect and hand over the first message.
  try {
    startWorkflowModule();
  } catch (error) {
    recordQqEvent('warning', 'QQ 最终回复补发器启动失败', {
      error: sanitizeQqError(error),
    });
  }
  try {
    await transport.start();
  } catch (error) {
    recordQqEvent('error', 'QQ 机器人启动失败', { error: sanitizeQqError(error) });
  }
  startProgressModule();
  persistFromTransport(transport);
  recordQqEvent('info', 'QQ 机器人运行时已启动', {
    provider: settings.qqBotProvider,
    moduleWorkflow: modules.workflow,
    moduleProgress: modules.progress,
  });
  return qqRuntimeStatus();
}

export async function stopQqRuntime(): Promise<void> {
  const transport = getQqTransport();
  // Reverse order: progress notifier first, then the message subscription.
  stopProgressModule();
  resetModuleState();
  try {
    await transport.stop();
  } catch (error) {
    recordQqEvent('warning', 'QQ 机器人停止时出错', { error: sanitizeQqError(error) });
  }
  started = false;
  startedAt = null;
  persistState({ enabled: false, state: 'disabled', lastError: null, connectedAt: null, lastEventAt: null });
}

/** Restart after credential/settings changes (reconnect with the new secret). */
export async function restartQqRuntime(): Promise<QqRuntimeStatus> {
  await stopQqRuntime();
  return startQqRuntime();
}

export function qqRuntimeStatus(): QqRuntimeStatus {
  const transport = getQqTransport();
  const transportStatus = transport.status();
  let enabled = false;
  try {
    enabled = getSettings().qqBotEnabled;
  } catch {
    enabled = false;
  }
  return {
    running: started,
    enabled,
    provider: 'official',
    startedAt,
    modules: { ...modules },
    transport: transportStatus,
    lastError: transportStatus.lastError,
    realNetworkVerified: false,
    note: REAL_ACCEPTANCE_NOTE,
  };
}
