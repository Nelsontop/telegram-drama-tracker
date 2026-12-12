/**
 * 通用通知渠道（切片 8）：把告警 POST 到一个操作者自己配置的 HTTP(S) endpoint。
 *
 * 为什么存在：告警长期只有 QQ 一条通道（`services/alerts.ts` 的队列/去重/退避
 * 都绑在 QQ 官方机器人的主动消息上）。不用 QQ 的部署收不到任何主动告警，
 * 而"把告警 POST 出去"这件事本来与聊天平台无关。
 *
 * 设计边界（刻意不做多通道编排框架）：
 *  - **只挂一个钩子**：`alerts.ts` 的 `insertPendingAlert()` 落库成功后调用
 *    `scheduleWebhook(...)`。告警的等级/去重/小时上限/合并全部沿用既有判断，
 *    这里不复制任何业务规则，也不看 QQ 群是否可达 —— "最近 7 天没有群交互"
 *    恰恰是 webhook 最该工作的场合。
 *  - **失败不影响主流程**：所有投递都是 fire-and-forget，异常在内部吞掉，
 *    只在最终失败时记一条 warning 事件（状态码/错误类别，不含 URL、body 明文、
 *    密钥）。
 *  - **密钥**：`webhookSecret` 在 `app_settings` 里只以 AES-256-GCM 密文存在
 *    （`sealWebhookSecret()` 产出，密钥由 `APP_SESSION_SECRET` 经 scrypt 派生）。
 *    明文只出现在 PUT 请求体与 `openWebhookSecret()` 的返回值里，绝不进
 *    响应、事件或日志。
 *  - **超时/重试**：单次 5s（`AbortSignal.timeout`），失败重试 2 次指数退避
 *    （0.5s、1.5s），总预算 5×3 + 2 ≈ 17s < 30s。4xx（429 除外）是配置错误，
 *    重试没有意义，直接放弃。
 *
 * 与 QQ 凭据的关系：同样是 AES-256-GCM + 版本化信封，但**独立派生密钥**
 * （不同 salt），不写 `qq_credentials` 表，也不 import `qq/credentials.ts` ——
 * 通知渠道不该因为 QQ 模块的重构而失效。
 */

import { createCipheriv, createDecipheriv, createHmac, randomBytes, scryptSync } from 'node:crypto';
import { recordEvent } from '../../events.ts';
import { getConfig } from '../../runtime.ts';
import { getSettings, webhookEventsList, type AppSettings } from '../settings.ts';

/** 单次 POST 的硬超时（验收要求 ≤5s）。 */
export const WEBHOOK_TIMEOUT_MS = 5000;
/** 失败后额外重试的次数（总共 1 + 2 = 3 次尝试）。 */
export const WEBHOOK_MAX_RETRIES = 2;
/** 指数退避：第一次重试前 0.5s，第二次前 1.5s。 */
export const WEBHOOK_RETRY_DELAYS_MS = [500, 1500] as const;
/** 事件类别之外的失败事件：一条 warning，不写 body/URL/secret。 */
export const WEBHOOK_FAILURE_EVENT = 'webhook.delivery_failed';

const SIGNATURE_PREFIX = 'sha256=';
const SECRET_ALGORITHM = 'aes-256-gcm';
const SECRET_ENVELOPE_VERSION = 'v1';
const SECRET_KEY_SALT = 'drama-tracker:webhook-secret:v1';
const SECRET_IV_BYTES = 12;
const SECRET_KEY_BYTES = 32;
const MAX_TITLE_LENGTH = 200;
const MAX_DETAIL_LENGTH = 4000;

/** 一次 webhook 投递的内容。`event` 是**类别**，与 `webhookEvents` 同一套词表。 */
export interface WebhookPayload {
  /** `alert` / `incident` / `daily`（`settings.WEBHOOK_EVENT_CATEGORIES`）。 */
  event: string;
  /** `P0` / `P1`（告警等级；日报是 P1）。 */
  severity: string;
  title: string;
  detail: string;
  /** ISO 时间戳（告警/事件的创建时间，不是发送时间）。 */
  at: string;
  /** 告警行 id 或事件 id，方便对端去重。 */
  id: number | string | null;
}

export interface WebhookDeliveryResult {
  /** 开关关闭 / 类别不在白名单 / URL 不可用 —— 没有发生任何 HTTP 请求。 */
  skipped: boolean;
  ok: boolean;
  /** 真正发出的请求次数（1..1+WEBHOOK_MAX_RETRIES）。 */
  attempts: number;
  status: number | null;
  /** 机器可读的失败类别：timeout / network / http_5xx / http_4xx / body。 */
  error: string | null;
}

export interface WebhookDeliveryOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  retryDelaysMs?: readonly number[];
  sleepImpl?: (ms: number) => Promise<void>;
}

let overrides: WebhookDeliveryOptions = {};
/** In-flight deliveries: tests await them; production never does. */
const inFlight = new Set<Promise<WebhookDeliveryResult>>();
/** 密文解不开时只告警一次（进程内），避免每条告警都刷一条事件。 */
let unreadableSecretWarned = false;

/* ----------------------------------------------------------- secret crypto */

function secretKey(): Buffer {
  return scryptSync(getConfig().sessionSecret, SECRET_KEY_SALT, SECRET_KEY_BYTES);
}

/**
 * 把明文密钥封成 `v1:iv:tag:ciphertext` 信封（base64url 分段）。
 * 写入 `app_settings` 的只有这个字符串；调用方是 PUT /api/settings。
 */
export function sealWebhookSecret(plaintext: string): string {
  const iv = randomBytes(SECRET_IV_BYTES);
  const cipher = createCipheriv(SECRET_ALGORITHM, secretKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    SECRET_ENVELOPE_VERSION,
    iv.toString('base64url'),
    tag.toString('base64url'),
    encrypted.toString('base64url'),
  ].join(':');
}

function unsealWebhookSecret(sealed: string): string | null {
  const parts = sealed.split(':');
  if (parts.length !== 4 || parts[0] !== SECRET_ENVELOPE_VERSION) return null;
  try {
    const iv = Buffer.from(parts[1] ?? '', 'base64url');
    const tag = Buffer.from(parts[2] ?? '', 'base64url');
    const data = Buffer.from(parts[3] ?? '', 'base64url');
    const decipher = createDecipheriv(SECRET_ALGORITHM, secretKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/**
 * 读回明文密钥。`null` = 没有配置或密文不可用（如 `APP_SESSION_SECRET` 换过）。
 * 不可用时**不阻断投递**：签名降级为无签名，并（每进程一次）记 warning ——
 * 让对端因为一个解不开的密钥而完全收不到通知是更糟的失败模式。
 */
export function openWebhookSecret(settings: AppSettings = getSettings()): string | null {
  const sealed = String(settings.webhookSecret ?? '').trim();
  if (sealed === '') return null;
  const plaintext = unsealWebhookSecret(sealed);
  if (plaintext !== null) return plaintext;
  if (!unreadableSecretWarned) {
    unreadableSecretWarned = true;
    safeRecordEvent({
      severity: 'warning',
      category: 'webhook.secret_unreadable',
      message: '通知签名密钥无法解密（APP_SESSION_SECRET 是否变更？），本次投递不带签名',
      data: { hint: 're_enter_webhook_secret' },
    });
  }
  return null;
}

/* --------------------------------------------------------------- signatures */

/** `sha256=<hex hmac>`，对**实际发送的 body 字符串**签名。 */
export function signWebhookBody(secret: string, body: string): string {
  return `${SIGNATURE_PREFIX}${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
}

/* ------------------------------------------------------------- HTTP helpers */

function normalizeEndpoint(raw: string): string {
  const value = String(raw ?? '').trim();
  if (value === '') return '';
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

function safeRecordEvent(input: Parameters<typeof recordEvent>[0]): void {
  try {
    recordEvent(input);
  } catch {
    /* 通知通道的观测失败不得冒泡到告警主流程 */
  }
}

function classifyError(error: unknown): string {
  const name = (error as { name?: string } | null)?.name ?? '';
  if (name === 'TimeoutError' || name === 'AbortError') return 'timeout';
  return 'network';
}

function clip(value: string, max: number): string {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** 组一次 POST 的 body（键顺序固定，便于对端与测试复算签名）。 */
function serializePayload(payload: WebhookPayload): string {
  return JSON.stringify({
    event: payload.event,
    severity: payload.severity,
    title: clip(payload.title, MAX_TITLE_LENGTH),
    detail: clip(payload.detail, MAX_DETAIL_LENGTH),
    at: payload.at,
    id: payload.id,
  });
}

/* ------------------------------------------------------------------ deliver */

function skip(): WebhookDeliveryResult {
  return { skipped: true, ok: false, attempts: 0, status: null, error: null };
}

/**
 * Deliver one payload. Never throws and never rejects.
 *
 * Gate order matters: the switch is cheapest, then the category whitelist
 * (so a disabled category costs nothing), then the URL.
 */
export async function deliverWebhook(
  payload: WebhookPayload,
  options: WebhookDeliveryOptions = {},
): Promise<WebhookDeliveryResult> {
  const settings = getSettings();
  if (!settings.webhookEnabled) return skip();
  if (!webhookEventsList(settings.webhookEvents).includes(payload.event)) return skip();
  const endpoint = normalizeEndpoint(settings.webhookUrl);
  if (endpoint === '') return skip();

  const fetchImpl = options.fetchImpl ?? overrides.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? overrides.timeoutMs ?? WEBHOOK_TIMEOUT_MS;
  const delays = options.retryDelaysMs ?? overrides.retryDelaysMs ?? WEBHOOK_RETRY_DELAYS_MS;
  const sleep =
    options.sleepImpl ??
    overrides.sleepImpl ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const secret = openWebhookSecret(settings);
  const body = serializePayload(payload);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'user-agent': 'drama-tracker-webhook/1',
  };
  if (secret !== null) headers['x-drama-signature'] = signWebhookBody(secret, body);

  let attempts = 0;
  let status: number | null = null;
  let error: string | null = null;
  const maxAttempts = 1 + Math.max(0, Math.trunc(WEBHOOK_MAX_RETRIES));
  for (let index = 0; index < maxAttempts; index += 1) {
    const delay = index === 0 ? 0 : (delays[index - 1] ?? delays[delays.length - 1] ?? 0);
    if (delay > 0) await sleep(delay);
    attempts += 1;
    try {
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = response.status;
      if (response.ok) return { skipped: false, ok: true, attempts, status, error: null };
      // 4xx (except 429) is a configuration error: retrying cannot fix it.
      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        error = `http_${response.status}`;
        break;
      }
      error = response.status >= 500 ? 'http_5xx' : `http_${response.status}`;
    } catch (reason) {
      status = null;
      error = classifyError(reason);
    }
  }

  // Exactly one warning per failed delivery: status/kind only — the endpoint may
  // carry a token in its path, and the body may carry file names.
  safeRecordEvent({
    severity: 'warning',
    category: WEBHOOK_FAILURE_EVENT,
    message: `通知推送失败（${payload.event}）：${error ?? 'unknown'}${status === null ? '' : ` ${status}`}`,
    data: { event: payload.event, severity: payload.severity, status, error, attempts },
  });
  return { skipped: false, ok: false, attempts, status, error };
}

/**
 * Fire-and-forget entry used by the alert path. Returns immediately: a slow or
 * dead endpoint must never delay an alert insert (and never throw into it).
 */
export function scheduleWebhook(payload: WebhookPayload): void {
  let task: Promise<WebhookDeliveryResult>;
  try {
    task = deliverWebhook(payload).catch(() => ({
      skipped: false,
      ok: false,
      attempts: 0,
      status: null,
      error: 'internal',
    }));
  } catch {
    return;
  }
  inFlight.add(task);
  void task.finally(() => inFlight.delete(task));
}

/** In-flight deliveries (diagnostics/tests). */
export function webhookInFlightCount(): number {
  return inFlight.size;
}

/** Test/shutdown seam: wait for every scheduled delivery to settle. */
export async function awaitWebhookIdle(): Promise<void> {
  while (inFlight.size > 0) {
    await Promise.allSettled([...inFlight]);
  }
}

/** Test seam: replace fetch/timeouts/backoff. */
export function setWebhookDepsForTests(deps: WebhookDeliveryOptions): void {
  overrides = { ...deps };
}

export function resetWebhookDepsForTests(): void {
  overrides = {};
  inFlight.clear();
  unreadableSecretWarned = false;
}
