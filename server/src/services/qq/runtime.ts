/**
 * QQ bot runtime registry (QQ01) — mirrors server/src/workers/registry.ts.
 *
 * Responsibilities:
 *  - read settings, build the official transport when enabled/configured,
 *    otherwise install the safe disabled transport;
 *  - forward normalized messages to the command workflow (./workflow.ts) and
 *    start the progress notifier (./progress.ts). Both modules belong to later
 *    slices (QQ02/QQ03), hence the tolerated dynamic imports.
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';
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

interface WorkflowModule {
  handleIncomingMessage?: (message: QqIncomingMessage) => unknown;
  /** Package 3 production entry: ack now, final active reply in the background. */
  enqueueIncomingMessage?: (message: QqIncomingMessage) => unknown;
  startFinalReplyFlusher?: () => unknown;
  stopFinalReplyFlusher?: () => unknown;
}

interface ProgressModule {
  startProgressNotifier?: () => unknown;
  stopProgressNotifier?: () => unknown;
}

const REAL_ACCEPTANCE_NOTE = '真实 QQ 平台接入待验收（需真实 AppID/AppSecret 与机器人进群后 @ 测试）';

let started = false;
let startedAt: string | null = null;
let unsubscribe: (() => void) | null = null;
let workflow: WorkflowModule | null = null;
let progress: ProgressModule | null = null;
let stopProgressNotifier: (() => void) | null = null;
let workflowLoadInFlight = false;
let workflowMissingWarned = false;

const modules: QqRuntimeModules = { workflow: false, progress: false };

function qqModuleUrl(fileName: string): string {
  return pathToFileURL(path.join(import.meta.dirname, fileName)).href;
}

function isModuleMissing(error: unknown, fileName: string): boolean {
  const code = (error as { code?: string } | null)?.code;
  const message = (error as Error | null)?.message ?? String(error);
  return (
    code === 'ERR_MODULE_NOT_FOUND' ||
    (message.includes('Cannot find module') && message.includes(fileName)) ||
    message.includes(`Failed to load url ${fileName}`)
  );
}

/** Dynamic import of an optional sibling module; missing files are expected. */
async function importOptional<T>(fileName: string): Promise<T | null> {
  try {
    return (await import(qqModuleUrl(fileName))) as T;
  } catch (error) {
    if (isModuleMissing(error, fileName)) {
      recordEvent({
        severity: 'warning',
        category: 'qq',
        message: `QQ 模块 ${fileName} 尚未实现，已跳过`,
      });
      return null;
    }
    recordEvent({
      severity: 'error',
      category: 'qq',
      message: `QQ 模块 ${fileName} 加载失败: ${sanitizeQqError(error)}`,
    });
    return null;
  }
}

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

async function loadWorkflowModule(): Promise<void> {
  if (modules.workflow || workflowLoadInFlight) return;
  workflowLoadInFlight = true;
  try {
    const loaded = await importOptional<WorkflowModule>('workflow.ts');
    workflow =
      loaded &&
      (typeof loaded.enqueueIncomingMessage === 'function' ||
        typeof loaded.handleIncomingMessage === 'function')
        ? loaded
        : null;
    modules.workflow = workflow !== null;
    if (!modules.workflow) {
      recordQqEvent('warning', 'QQ 指令工作流模块未就绪（QQ02 尚未交付），群消息暂不处理');
    } else {
      try {
        workflow?.startFinalReplyFlusher?.();
      } catch (error) {
        recordQqEvent('warning', 'QQ 最终回复补发器启动失败', {
          error: sanitizeQqError(error),
        });
      }
    }
  } finally {
    workflowLoadInFlight = false;
  }
}

function forwardToWorkflow(message: QqIncomingMessage): void {
  const asyncHandler = workflow?.enqueueIncomingMessage;
  const syncHandler = workflow?.handleIncomingMessage;
  const handler = typeof asyncHandler === 'function' ? asyncHandler : syncHandler;
  if (typeof handler !== 'function') {
    if (!workflowMissingWarned) {
      workflowMissingWarned = true;
      recordQqEvent('warning', 'QQ 群消息未处理：指令工作流模块缺失', {
        messageId: message.messageId,
      });
    }
    void loadWorkflowModule();
    return;
  }
  try {
    const result = handler(message);
    if (result && typeof (result as Promise<unknown>).then === 'function') {
      (result as Promise<unknown>).catch((error: unknown) => {
        recordQqEvent('error', 'QQ 指令处理失败', {
          messageId: message.messageId,
          error: sanitizeQqError(error),
        });
      });
    }
  } catch (error) {
    recordQqEvent('error', 'QQ 指令处理异常', {
      messageId: message.messageId,
      error: sanitizeQqError(error),
    });
  }
}

async function startProgressModule(): Promise<void> {
  const loaded = await importOptional<ProgressModule>('progress.ts');
  progress = loaded && typeof loaded.startProgressNotifier === 'function' ? loaded : null;
  modules.progress = progress !== null;
  if (!progress) {
    recordQqEvent('info', 'QQ 进展通知模块未就绪（QQ03 尚未交付），已跳过');
    return;
  }
  try {
    const stop = await progress.startProgressNotifier?.();
    stopProgressNotifier = typeof stop === 'function' ? (stop as () => void) : null;
  } catch (error) {
    modules.progress = false;
    recordQqEvent('error', 'QQ 进展通知模块启动失败', { error: sanitizeQqError(error) });
  }
}

function stopProgressModule(): void {
  if (stopProgressNotifier) {
    try {
      stopProgressNotifier();
    } catch (error) {
      recordQqEvent('warning', 'QQ 进展通知模块停止时出错', { error: sanitizeQqError(error) });
    }
    stopProgressNotifier = null;
  } else if (progress && typeof progress.stopProgressNotifier === 'function') {
    try {
      void progress.stopProgressNotifier();
    } catch {
      /* best effort */
    }
  }
  progress = null;
  modules.progress = false;
}

function stopWorkflowModule(): void {
  try {
    workflow?.stopFinalReplyFlusher?.();
  } catch (error) {
    recordQqEvent('warning', 'QQ 最终回复补发器停止失败', {
      error: sanitizeQqError(error),
    });
  }
  workflow = null;
  modules.workflow = false;
}

function resetModuleState(): void {
  unsubscribe?.();
  unsubscribe = null;
  stopWorkflowModule();
  progress = null;
  stopProgressNotifier = null;
  modules.progress = false;
  workflowMissingWarned = false;
  workflowLoadInFlight = false;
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
  await loadWorkflowModule();
  try {
    await transport.start();
  } catch (error) {
    recordQqEvent('error', 'QQ 机器人启动失败', { error: sanitizeQqError(error) });
  }
  await startProgressModule();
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
