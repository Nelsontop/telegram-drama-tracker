/**
 * QQ bot transport contract (QQ01). Fixed contract — QQ02 (workflow/progress) and
 * the web UI code against these exact shapes, so do not change field names.
 *
 * A transport is the only place that talks to QQ. Everything else (runtime,
 * command workflow, progress notifier) depends on this interface, which keeps
 * tests and the "not configured yet" path free of real network access.
 */

export type QqProvider = 'official';

export type QqMemberRole = 'member' | 'admin' | 'owner' | 'unknown';

export type QqTransportState = 'disabled' | 'connecting' | 'connected' | 'error';

/** Normalized inbound group @-message. `raw` is the untouched gateway payload. */
export interface QqIncomingMessage {
  provider: QqProvider;
  groupOpenId: string;
  memberOpenId: string;
  memberRole: QqMemberRole;
  messageId: string;
  text: string;
  receivedAt: string;
  raw: unknown;
}

export interface QqTransportStatus {
  enabled: boolean;
  provider: QqProvider;
  state: QqTransportState;
  connectedAt: string | null;
  lastEventAt: string | null;
  lastError: string | null;
  appIdMasked: string | null;
}

/** What kind of platform problem a failed send ran into. */
export type QqFailureKind =
  | 'auth'
  | 'network'
  | 'rate_limit'
  | 'permission'
  | 'passive_expired'
  | 'content'
  | 'bot_offline'
  | 'unknown';

/**
 * One classified platform failure: the value this seam carries so no caller has
 * to decode a code out of an error string again. `official.ts` fills it from
 * `QQ_PLATFORM_ERRORS` (the only code table), `active-message.ts` reads it.
 *
 * Invariant: `retryActiveAfterMs` is present exactly when the platform told us
 * to back off active pushes (the documented quota / no-permission codes), so
 * "should this send count as a quota hit" is answered by the value itself.
 */
export interface QqFailure {
  kind: QqFailureKind;
  /** Human-readable, already sanitized (no secret, token or URL). */
  message: string;
  /**
   * Platform error code (e.g. 40034105) when the response carried one. For a
   * code outside `QQ_PLATFORM_ERRORS` this number is the whole value: no
   * `actionable` and no `retryActiveAfterMs` exists for it.
   */
  code?: number;
  /** User-facing, actionable next step (never contains secrets). */
  actionable?: string;
  /** How long active pushes to the group should back off (ms). */
  retryActiveAfterMs?: number;
}

export interface QqSendResult {
  ok: boolean;
  messageId?: string;
  passive?: boolean;
  error?: string;
  /**
   * Present ⇔ the transport classified the failure. A transport that cannot
   * classify (unsupported platform, local validation) leaves it out.
   */
  failure?: QqFailure;
}

export interface QqReplyTarget {
  groupOpenId: string;
  messageId: string;
}

export type QqMessageHandler = (message: QqIncomingMessage) => void;

export interface QqTransport {
  start(): Promise<void>;
  stop(): Promise<void>;
  status(): QqTransportStatus;
  onMessage(handler: QqMessageHandler): () => void;
  reply(target: QqReplyTarget, text: string): Promise<QqSendResult>;
  sendActive(groupOpenId: string, text: string): Promise<QqSendResult>;
}

/** `****abcd`: show only the tail so the UI can confirm the right app. */
export function maskAppId(appId: string | null | undefined): string | null {
  if (!appId) return null;
  const value = appId.trim();
  if (value === '') return null;
  if (value.length <= 4) return '****';
  return `****${value.slice(-4)}`;
}

/** Mask a client secret: never expose more than the last 4 characters. */
export function maskSecret(secret: string | null | undefined): string | null {
  if (!secret) return null;
  const value = secret.trim();
  if (value === '') return null;
  if (value.length <= 4) return '****';
  return `****${value.slice(-4)}`;
}

function disabledStatus(reason: string): QqTransportStatus {
  return {
    enabled: false,
    provider: 'official',
    state: 'disabled',
    connectedAt: null,
    lastEventAt: null,
    lastError: reason === '' ? null : reason,
    appIdMasked: null,
  };
}

/**
 * Safe default: every call is a no-op and sending fails with a readable reason.
 * Used before the runtime starts and whenever the bot is switched off.
 */
export function createDisabledQqTransport(reason = 'QQ 机器人未启用'): QqTransport {
  const handlers = new Set<QqMessageHandler>();
  return {
    async start(): Promise<void> {
      /* nothing to connect */
    },
    async stop(): Promise<void> {
      handlers.clear();
    },
    status(): QqTransportStatus {
      return disabledStatus(reason);
    },
    onMessage(handler: QqMessageHandler): () => void {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    async reply(): Promise<QqSendResult> {
      return { ok: false, passive: true, error: reason };
    },
    async sendActive(): Promise<QqSendResult> {
      return { ok: false, passive: false, error: reason };
    },
  };
}

let active: QqTransport | null = null;
let fallback: QqTransport | null = null;
let injectedForTests = false;

/** Current transport (official when started, otherwise the disabled stub). */
export function getQqTransport(): QqTransport {
  if (active) return active;
  fallback ??= createDisabledQqTransport();
  return fallback;
}

/**
 * Runtime-owned registration point. Not part of the public contract; tests use
 * `setQqTransportForTests` so the runtime knows the transport was injected and
 * must not replace it with the real network implementation.
 */
export function setQqTransport(transport: QqTransport | null): void {
  active = transport;
}

export function setQqTransportForTests(transport: QqTransport): void {
  active = transport;
  injectedForTests = true;
}

export function resetQqTransportForTests(): void {
  active = null;
  fallback = null;
  injectedForTests = false;
}

/** True when a test (or embedding host) supplied the transport. */
export function isQqTransportInjected(): boolean {
  return injectedForTests;
}
