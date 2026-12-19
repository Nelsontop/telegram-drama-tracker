/**
 * Webhook configuration owner: event categories, endpoint normalization, and
 * the stored-secret envelope check. The settings write path and webhook delivery
 * both consume this module, so what is saved is exactly what delivery reads.
 */

import { errors } from '../lib/errors.ts';
import { SECRET_ENVELOPE_VERSION, sealSecret } from './secret-envelope.ts';

export const WEBHOOK_EVENT_CATEGORIES = ['alert', 'incident', 'daily'] as const;

export type WebhookEventCategory = (typeof WEBHOOK_EVENT_CATEGORIES)[number];

/** 默认只推事件类与故障类：日报是每天一条的汇总，不该默认塞进告警通道。 */
export const DEFAULT_WEBHOOK_EVENTS = 'alert,incident';

function webhookCategoryList(raw: unknown): string[] {
  const text = Array.isArray(raw) ? raw.map((item) => String(item)).join(',') : String(raw ?? '');
  return text
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part !== '');
}

/** `alert,incident` → `['alert','incident']`；空值回落到默认两类。 */
export function webhookEventsList(raw: string | null | undefined): string[] {
  const parts = webhookCategoryList(raw).filter((part) =>
    (WEBHOOK_EVENT_CATEGORIES as readonly string[]).includes(part),
  );
  const unique = [...new Set(parts)];
  return unique.length > 0 ? unique : DEFAULT_WEBHOOK_EVENTS.split(',');
}

/**
 * 写入口径：逗号分隔或数组都接受，去重、转小写、未知类别直接拒绝
 * （静默丢掉一个类别会让「我明明勾了 incident」变成一条查不出的空转）。
 */
export function normalizeWebhookEvents(raw: unknown): string {
  const parts = webhookCategoryList(raw);
  const unknown = parts.filter((part) => !(WEBHOOK_EVENT_CATEGORIES as readonly string[]).includes(part));
  if (unknown.length > 0) {
    throw errors.badRequest(
      `通知事件类别只能是 ${WEBHOOK_EVENT_CATEGORIES.join(' / ')}（收到 ${unknown.join(', ')}）`,
    );
  }
  const unique = [...new Set(parts)];
  return unique.length > 0 ? unique.join(',') : DEFAULT_WEBHOOK_EVENTS;
}

type ParsedWebhookUrl = { value: string } | { invalid: 'syntax' | 'protocol' };

function parseWebhookUrl(raw: unknown): ParsedWebhookUrl {
  const value = String(raw ?? '').trim();
  if (value === '') return { value: '' };
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { invalid: 'syntax' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { invalid: 'protocol' };
  }
  return { value: parsed.toString() };
}

/**
 * 通知地址：只接受 http/https，规范化后存库；空串表示「未配置」。
 * 非法值抛 400（字段级），而不是存进去等投递时才失败。
 */
export function normalizeWebhookUrl(raw: unknown): string {
  const parsed = parseWebhookUrl(raw);
  if ('value' in parsed) return parsed.value;
  if (parsed.invalid === 'syntax') {
    throw errors.badRequest('通知地址必须是合法的 http/https URL');
  }
  throw errors.badRequest('通知地址只支持 http/https');
}

/**
 * Delivery-time endpoint: the same normalization, but an unusable value is `''`
 * instead of an error (delivery skips; it must never throw into alerts).
 */
export function webhookEndpoint(raw: unknown): string {
  const parsed = parseWebhookUrl(raw);
  return 'value' in parsed ? parsed.value : '';
}

/**
 * 写入时只接受空串（清除）或服务端封装的 v1 密文；返回裁掉空白的存储值。
 * 前缀判断只认可服务端封装产物，明文直接落库会绕过「密钥不出服务端」的不变量。
 */
export function normalizeWebhookSecret(raw: unknown): string {
  const sealed = String(raw ?? '').trim();
  if (sealed !== '' && !sealed.startsWith(`${SECRET_ENVELOPE_VERSION}:`)) {
    throw errors.badRequest('通知签名密钥只接受服务端封装的密文（sealWebhookSecret）');
  }
  return sealed;
}

/** 明文 → `v1:iv:tag:ciphertext` 信封（webhook scope）。写入路径唯一封装入口。 */
export function sealWebhookSecret(plaintext: string): string {
  return sealSecret('webhook-secret', plaintext);
}
