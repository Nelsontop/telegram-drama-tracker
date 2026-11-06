/**
 * Global incident reporting (incident-alerts plan §4.1).
 *
 * Every unexpected failure funnels through here so that it:
 *  1. is persisted as an `events` row (with the full stack, local only), and
 *  2. reaches QQ as a P0 alert (deduped by a normalized error signature).
 *
 * Push text never contains a stack, an absolute path or a secret. Anything
 * thrown by the reporting path itself is swallowed: incident reporting must
 * never take down the process or hide the original failure.
 */

import { createHash } from 'node:crypto';
import { recordEvent } from '../events.ts';
import {
  enqueueAlert,
  enqueueAlertOnly,
  flushAlerts,
  sanitizeAlertText,
} from './alerts.ts';

export interface IncidentInput {
  kind: string;
  title: string;
  error: unknown;
  context?: Record<string, string | number | null>;
  /**
   * Extra discriminator folded into the dedupe key only (e.g. `METHOD route
   * status`). Never appears in the event/push text, so the same failure on two
   * routes stays two alerts while the body keeps its normalized shape.
   */
  dedupeExtra?: string;
}

export interface ErrorDescription {
  name: string;
  /** First line, normalized and truncated to 200 chars. */
  message: string;
  /** Stable sha1(name + '|' + normalized message), 16 hex chars. */
  signature: string;
  stack: string | null;
}

const MESSAGE_LIMIT = 200;
const STACK_LIMIT = 2000;

/**
 * Normalize an unknown thrown value into a stable description.
 *
 * Volatile fragments (row/task ids, ISO timestamps, hex pointers, UUIDs) are
 * removed so the same failure keeps one dedupe signature across occurrences.
 */
export function describeError(error: unknown): ErrorDescription {
  let name = 'Error';
  let rawMessage = '';
  let stack: string | null = null;
  if (error instanceof Error) {
    name = error.name || 'Error';
    rawMessage = error.message ?? '';
    stack = error.stack ?? null;
  } else if (typeof error === 'string') {
    rawMessage = error;
  } else if (error === null || error === undefined) {
    rawMessage = String(error);
  } else {
    try {
      rawMessage = JSON.stringify(error);
    } catch {
      rawMessage = String(error);
    }
  }

  const firstLine = String(rawMessage).split(/\r?\n/)[0] ?? '';
  const normalized = firstLine
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '')
    .replace(/#\d+/g, '')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, '')
    .replace(/0x[0-9a-f]+/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MESSAGE_LIMIT);
  const signature = createHash('sha1')
    .update(`${name}|${normalized}`)
    .digest('hex')
    .slice(0, 16);

  return {
    name,
    message: normalized,
    signature,
    stack: stack === null || stack === '' ? null : stack.slice(0, STACK_LIMIT),
  };
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function formatTimestamp(date: Date): string {
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ` +
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
  );
}

/**
 * Incident-specific redaction on top of `sanitizeAlertText`.
 *
 * Two different trust levels share one card:
 *  - the **message** may contain user data, absolute paths and credentials, so
 *    it gets the full redaction set (credentials + filesystem paths);
 *  - the **location** is a route/worker identifier (`POST /api/_test/boom`).
 *    Applying the filesystem-path rule there turned every endpoint into
 *    `POST [路径已省略]`, which made the alert useless to operators.
 */
function redactCredentials(value: string): string {
  return String(value ?? '').replace(
    /\b(token|secret|password|passwd|authorization)\b\s*[:=]\s*\S+/gi,
    '$1 [已省略]',
  );
}

/** Credentials + API keys, but no filesystem-path rule. */
function redactSecrets(value: string): string {
  return redactCredentials(
    String(value ?? '')
      .replace(/\b(sk-[A-Za-z0-9_-]{6,})\b/g, '[密钥已省略]')
      .replace(
        /\b(AppSecret|API[_ -]?Key|access[_-]?token|client[_-]?secret)\b\s*[:=]\s*\S+/gi,
        '$1 [已省略]',
      ),
  );
}

function truncateText(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, Math.max(0, maxLength - 1))}…`;
}

/** Message/title text: credentials + absolute paths, then generic alert redaction. */
function sanitizeMessageText(value: string, maxLength: number): string {
  return sanitizeAlertText(
    redactCredentials(value).replace(
      /(?<![\w:/])\/(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+/g,
      '[路径已省略]',
    ),
    maxLength,
  );
}

const METHOD_ROUTE = /^([A-Z]{3,7})\s+(\/\S*)$/;

/**
 * Location text: credentials only — routes stay readable.
 *
 * `alerts.ts` applies a generic "3+ absolute path segments" rule to every alert
 * body, which would re-redact `/api/_test/boom` after we return it. The route is
 * therefore rendered without its leading slash (`POST api/_test/boom`): the
 * endpoint stays visible and the rule does not fire. Non route-shaped locations
 * fall back to the strict message rules.
 */
function sanitizeLocationText(value: string, maxLength: number): string {
  const raw = String(value ?? '').trim();
  const route = METHOD_ROUTE.exec(raw);
  if (route) {
    const [, method, routePath] = route;
    return truncateText(redactSecrets(`${method} ${routePath.slice(1)}`), maxLength);
  }
  return sanitizeMessageText(raw, maxLength);
}

function resolveLocation(input: IncidentInput): string {
  const location = input.context?.location;
  if (location === undefined || location === null || location === '') return input.kind;
  return String(location);
}

/** `incident:<kind>:<signature>[:<dedupeExtra>]` — extra only widens the key. */
function buildDedupeKey(input: IncidentInput, description: ErrorDescription): string {
  const base = `incident:${input.kind}:${description.signature}`;
  return input.dedupeExtra ? `${base}:${input.dedupeExtra}` : base;
}

function buildIncidentContent(input: IncidentInput, description: ErrorDescription): string {
  const title = sanitizeMessageText(input.title, 120);
  const type = sanitizeMessageText(`${description.name}: ${description.message}`, 260);
  const location = sanitizeLocationText(resolveLocation(input), 300);
  return truncateText(
    [
      `⚠️ ${title}`,
      '',
      `类型：${type}`,
      `位置：${location}`,
      `时间：${formatTimestamp(new Date())}`,
      '处理：已记录，堆栈见网页事件详情。',
    ].join('\n'),
    900,
  );
}

function recordIncidentEvent(input: IncidentInput, description: ErrorDescription): void {
  recordEvent({
    severity: 'error',
    category: input.kind,
    message: `${description.name}: ${description.message}`,
    data: {
      stack: description.stack,
      context: input.context ?? null,
      // Tells the alert event bridge that `reportIncident` already queued the
      // P0 itself; otherwise the same incident would alert twice.
      alerted: true,
      signature: description.signature,
    },
  });
}

/**
 * Persist the incident event and enqueue a P0 alert (fire-and-forget delivery).
 * Synchronous by contract: safe to call from an error handler.
 */
export function reportIncident(input: IncidentInput): void {
  try {
    const description = describeError(input.error);
    try {
      recordIncidentEvent(input, description);
    } catch {
      /* the alert is still worth attempting if the event insert fails */
    }
    void enqueueAlert({
      level: 'P0',
      eventType: input.kind,
      dedupeKey: buildDedupeKey(input, description),
      title: input.title,
      content: buildIncidentContent(input, description),
    }).catch(() => undefined);
  } catch {
    /* incident reporting must never throw */
  }
}

/**
 * Crash-safe variant: persist the event, enqueue without delivering, then flush
 * with a hard timeout. Anything still pending is retried by alert maintenance.
 */
export async function reportIncidentAndFlush(
  input: IncidentInput,
  timeoutMs = 5000,
): Promise<void> {
  try {
    const description = describeError(input.error);
    try {
      recordIncidentEvent(input, description);
    } catch {
      /* best effort */
    }
    const result = await enqueueAlertOnly({
      level: 'P0',
      eventType: input.kind,
      dedupeKey: buildDedupeKey(input, description),
      title: input.title,
      content: buildIncidentContent(input, description),
    });
    if (result.queued) await flushAlerts(timeoutMs);
  } catch {
    /* incident reporting must never throw */
  }
}

export interface ProcessGuardDeps {
  isShuttingDown: () => boolean;
  onFatal: (code: number) => void;
  /** Hard cap for the crash notification (default 5000ms). */
  timeoutMs?: number;
}

export interface ProcessGuardHandlers {
  onUncaughtException: (error: unknown) => void;
  onUnhandledRejection: (reason: unknown) => void;
}

/**
 * Build the two process-level handlers without touching `process`. Tests can
 * call them directly; `installProcessGuards` wires them into the runtime.
 */
export function createProcessGuardHandlers(deps: ProcessGuardDeps): ProcessGuardHandlers {
  let fatal = false;
  return {
    onUncaughtException(error: unknown): void {
      try {
        if (deps.isShuttingDown()) return;
        if (fatal) return;
        fatal = true;
        const timeoutMs = deps.timeoutMs ?? 5000;
        let exited = false;
        const exitOnce = (): void => {
          if (exited) return;
          exited = true;
          try {
            deps.onFatal(1);
          } catch {
            /* exiting must not throw */
          }
        };
        const timer = setTimeout(exitOnce, Math.max(1, timeoutMs));
        timer.unref?.();
        void reportIncidentAndFlush(
          { kind: 'incident.uncaught_exception', title: '服务异常退出', error },
          timeoutMs,
        ).finally(() => {
          clearTimeout(timer);
          exitOnce();
        });
      } catch {
        /* never let the guard throw */
      }
    },
    onUnhandledRejection(reason: unknown): void {
      try {
        if (deps.isShuttingDown()) return;
        reportIncident({
          kind: 'incident.unhandled_rejection',
          title: '未处理的 Promise 异常',
          error: reason,
        });
      } catch {
        /* never let the guard throw */
      }
    },
  };
}

let processGuardsInstalled = false;

/** Idempotently register the process-wide guards. */
export function installProcessGuards(deps: ProcessGuardDeps): void {
  if (processGuardsInstalled) return;
  processGuardsInstalled = true;
  const handlers = createProcessGuardHandlers(deps);
  process.on('uncaughtException', (error) => handlers.onUncaughtException(error));
  process.on('unhandledRejection', (reason) => handlers.onUnhandledRejection(reason));
}
