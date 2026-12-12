import { mkdir, readFile, rm, stat, statfs, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  QQ_LLM_DEFAULT_BASE_URL,
  QQ_LLM_DEFAULT_MODEL,
  QQ_LLM_DEFAULT_TIMEOUT_MS,
} from '../../../shared/defaults.ts';
import { errors } from '../lib/errors.ts';
import { getConfig } from '../runtime.ts';
import { getDb, transaction } from '../db/index.ts';
import { nowIso } from '../lib/util.ts';

/** Quality vocabulary shared with the catalog matcher (kept local to avoid cycles). */
export type QqQualityPreference = '2160p' | '1080p' | '720p' | '480p';

export const QQ_QUALITY_PREFERENCES: readonly QqQualityPreference[] = [
  '2160p',
  '1080p',
  '720p',
  '480p',
];

export interface AppSettings {
  timezone: string;
  downloadsDir: string;
  mediaDir: string;
  mediaIdentityLabel: string | null;
  schedulerIntervalSeconds: number;
  maxTaskAttempts: number;
  autoArchive: boolean;
  /**
   * @deprecated 已停用（gap-review 2026-12-12 G5），**没有消费方**：
   * `workers/download-worker.ts` 的认领循环恒为单飞，`services/media-lane.ts`
   * 是进程级排他闸，全仓没有任何代码读过这个值。字段与 `app_settings` 行保留
   * 只为兼容既有数据库（不写迁移、不删列），`GET/PUT /api/settings` 都不再
   * 暴露它，任何写入都会被拒。
   *
   * 真接线需要让媒体车道支持「N 个 download 占位、merge 仍排他」，落在
   * `media-lane.ts` / `download.ts` 的接缝上（切片 4 的势力范围），所以本切片
   * 选择「移除假开关」而不是「假装接线」。
   */
  workerConcurrency: number;
  /**
   * Uniform download floor: attachments smaller than this are skipped (previews,
   * samples, broken uploads). `0` disables the check. Stored in MiB because that
   * is how the settings page asks for it.
   */
  minDownloadSizeMb: number;
  /**
   * 同档位优先取小（migration 032 的实测分辨率配套开关）。开启后选源在
   * 「同一分辨率档位」内部按体积**升序**取最小的候选（带码率下限守卫：压得过狠
   * 的小文件排在合规文件后面），关闭则回到历史上「同档位取最大」的语义。
   * 默认开启：同一集不同候选体积 p50 差 1.10 倍、max 1.91 倍，取小约省 19% 流量。
   */
  preferSmallerSameResolution: boolean;
  allowLanAccess: boolean;
  /** Outbound proxy for the Telegram browser adapter (IP + port only). */
  networkProxyEnabled: boolean;
  networkProxyHost: string;
  networkProxyPort: number | null;
  networkProxyProtocol: 'socks5' | 'http';
  /** QQ official bot trigger entry (QQ01). Secrets live in qq_credentials. */
  qqBotEnabled: boolean;
  qqBotProvider: 'official';
  /** Non-secret mirror of qq_credentials.app_id for display/diagnostics. */
  qqBotAppId: string;
  /** group_openid allowlist; empty means "no restriction configured yet". */
  qqBotGroupAllowlist: string[];
  qqDefaultSourceId: number | null;
  qqDefaultQuality: QqQualityPreference;
  qqNotifyEnabled: boolean;
  qqRateLimitPerUserPerMinute: number;
  qqRateLimitPerGroupPerMinute: number;
  /**
   * Natural-language intent analysis (LLM). The API key is NEVER stored here:
   * it lives as ciphertext in `qq_llm_credentials` (or QQ_LLM_API_KEY env).
   * Contract: docs/implementation/qq-llm-intent.md §4.1.
   */
  qqLlmEnabled: boolean;
  qqLlmBaseUrl: string;
  qqLlmModel: string;
  qqLlmTimeoutMs: number;
  /**
   * QQ dev-agent (plan docs/implementation/qq-dev-agent-plan.md §3). This is a
   * separate surface from the drama bot: its allowlists are deny-by-default,
   * i.e. an EMPTY list denies everyone. That is the opposite of
   * `qqBotGroupAllowlist`, where empty means "no restriction configured yet".
   */
  qqDevEnabled: boolean;
  qqDevGroupAllowlist: string[];
  qqDevOwnerOpenIds: string[];
  qqDevAutoMergeEnabled: boolean;
  qqDevPhaseCEnabled: boolean;
  qqDevMaxRuntimeMinutes: number;
  qqDevDailyLimit: number;
  qqDevHourlyPerGroup: number;
  qqDevClarifyTimeoutMinutes: number;
  qqDevMaxClarifyRounds: number;
  /**
   * 机器人查询（feat-12-05-bot-query §3）：@Youxiu_bot 发片名换片单、
   * `/start <token>` 换资源。默认开启；每次查询都是一条真实消息（10s 内回复），
   * 所以缓存 TTL 负责减少重复打扰 bot，最大页码限制单次交互成本
   * （实测 20 条/页、最多 50 页）。
   */
  botQueryEnabled: boolean;
  /** Bot username without the leading `@`. */
  botQueryUsername: string;
  /** How long to wait for the bot's reply to a query / `/start`. */
  botQueryTimeoutMs: number;
  /** `bot_queries` cache TTL; `0` always re-queries. */
  botQueryCacheTtlSeconds: number;
  /** Highest result page the API accepts (pages beyond it are refused). */
  botQueryMaxPages: number;
  /**
   * QQ 想看：频道侧 0 命中后是否再用机器人索引兜底（feat-12-05-qq-bot-fallback
   * design §3）。默认开启；本轮不开放设置页/API 写入，但 `updateSettings` 必须
   * 接受并持久化它，否则内部写入会被下一次保存丢掉。
   */
  qqWatchBotFallbackEnabled: boolean;
  /**
   * 机器人兜底排队（feat-12-05-bot-fallback-queue design §4）：兜底遇到适配器
   * busy 时入队，等下载/扫描空闲自动查并把结果发回群。默认开启；本轮不开放
   * 设置页/API 写入（PUT 不暴露），但 `updateSettings` 必须接受并持久化。
   */
  qqBotFallbackQueueEnabled: boolean;
  /**
   * 常驻值守（ops watchdog）Slice 1：默认全部关闭，人工开启后才允许后台 tick
   * 扫描；自动修复是第二道开关，只有两者同时为 true 才会创建修复任务。
   * `opsWatchdogProbeUrl` 为空表示只做本地健康检查，不发外部探测请求。
   */
  opsWatchdogEnabled: boolean;
  opsWatchdogAutoFixEnabled: boolean;
  opsWatchdogIntervalSeconds: number;
  opsWatchdogSettleMinutes: number;
  opsWatchdogDailyJobLimit: number;
  opsWatchdogProbeUrl: string;
  /**
   * 通用通知渠道（切片 8）：把告警 POST 到操作者自己的 HTTP(S) endpoint。
   * 不用 QQ 的部署靠这条通道拿主动告警；告警的等级/去重/小时上限仍由
   * `services/alerts.ts` 决定，这里只是「往哪发、发哪几类、要不要签名」。
   */
  webhookEnabled: boolean;
  webhookUrl: string;
  /**
   * HMAC-SHA256 签名密钥。**存的是密文**（`notify/webhook.ts` 的
   * `sealWebhookSecret()` 产出的 `v1:iv:tag:ciphertext` 信封，密钥由
   * `APP_SESSION_SECRET` 经 scrypt 派生）。明文只出现在 PUT 请求体与
   * `openWebhookSecret()` 的返回值里：`publicSettings()` 把它剔出一切响应，
   * 事件/日志里也不出现。
   */
  webhookSecret: string;
  /**
   * 逗号分隔的事件类别白名单（`alert` / `incident` / `daily`），默认
   * `alert,incident`。未知类别在写入时就被拒，不在投递时静默忽略。
   */
  webhookEvents: string;
}

type SettingKind = 'string' | 'boolean' | 'number';

/**
 * Storage type per documented setting key. Unknown keys found in `app_settings`
 * (e.g. the legacy `notifyEnabled` / `notifyWebhookUrl`) are ignored — the live
 * notification channel uses the `webhook*` keys below, not those two.
 */
const SETTING_KINDS: Record<keyof AppSettings, SettingKind> = {
  timezone: 'string',
  downloadsDir: 'string',
  mediaDir: 'string',
  mediaIdentityLabel: 'string',
  schedulerIntervalSeconds: 'number',
  maxTaskAttempts: 'number',
  autoArchive: 'boolean',
  workerConcurrency: 'number',
  minDownloadSizeMb: 'number',
  preferSmallerSameResolution: 'boolean',
  allowLanAccess: 'boolean',
  networkProxyEnabled: 'boolean',
  networkProxyHost: 'string',
  networkProxyPort: 'number',
  networkProxyProtocol: 'string',
  qqBotEnabled: 'boolean',
  qqBotProvider: 'string',
  qqBotAppId: 'string',
  qqBotGroupAllowlist: 'string',
  qqDefaultSourceId: 'number',
  qqDefaultQuality: 'string',
  qqNotifyEnabled: 'boolean',
  qqRateLimitPerUserPerMinute: 'number',
  qqRateLimitPerGroupPerMinute: 'number',
  qqLlmEnabled: 'boolean',
  qqLlmBaseUrl: 'string',
  qqLlmModel: 'string',
  qqLlmTimeoutMs: 'number',
  qqDevEnabled: 'boolean',
  qqDevGroupAllowlist: 'string',
  qqDevOwnerOpenIds: 'string',
  qqDevAutoMergeEnabled: 'boolean',
  qqDevPhaseCEnabled: 'boolean',
  qqDevMaxRuntimeMinutes: 'number',
  qqDevDailyLimit: 'number',
  qqDevHourlyPerGroup: 'number',
  qqDevClarifyTimeoutMinutes: 'number',
  qqDevMaxClarifyRounds: 'number',
  botQueryEnabled: 'boolean',
  botQueryUsername: 'string',
  botQueryTimeoutMs: 'number',
  botQueryCacheTtlSeconds: 'number',
  botQueryMaxPages: 'number',
  qqWatchBotFallbackEnabled: 'boolean',
  qqBotFallbackQueueEnabled: 'boolean',
  opsWatchdogEnabled: 'boolean',
  opsWatchdogAutoFixEnabled: 'boolean',
  opsWatchdogIntervalSeconds: 'number',
  opsWatchdogSettleMinutes: 'number',
  opsWatchdogDailyJobLimit: 'number',
  opsWatchdogProbeUrl: 'string',
  webhookEnabled: 'boolean',
  webhookUrl: 'string',
  webhookSecret: 'string',
  webhookEvents: 'string',
};

/** Empty stored string means `null` for these keys. */
const NULLABLE_SETTING_KEYS = new Set<keyof AppSettings>([
  'mediaIdentityLabel',
  'networkProxyPort',
  'qqDefaultSourceId',
]);

/**
 * Settings stored in dedicated tables instead of scalar `app_settings` rows.
 * `qqDevGroupAllowlist` / `qqDevOwnerOpenIds` are deny-by-default (empty table
 * = nobody may use dev); `qqBotGroupAllowlist` keeps its own "empty = no
 * restriction" semantics.
 */
const TABLE_SETTING_KEYS = new Set<keyof AppSettings>([
  'qqBotGroupAllowlist',
  'qqDevGroupAllowlist',
  'qqDevOwnerOpenIds',
]);

const TRUE_SETTING_VALUES = new Set(['1', 'true', 'yes', 'on']);

/* ------------------------------------------------------- webhook notify (切片 8) */

/**
 * 通知渠道能推的**事件类别**。这不是告警等级，而是「这条消息属于哪个出口」：
 *  - `alert`：告警事件（任务转人工、对账缺口、网关断开、任务永久失败…）；
 *  - `incident`：`reportIncident()` 上报的进程/接口级故障；
 *  - `daily`：每日追剧日报。
 *
 * 类别由 `services/alerts.ts` 从既有 `event_type` 前缀映射；放在这里是为了让
 * 写入校验、投递过滤和前端多选共用同一套词表。
 */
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
  const unknown = parts.filter(
    (part) => !(WEBHOOK_EVENT_CATEGORIES as readonly string[]).includes(part),
  );
  if (unknown.length > 0) {
    throw errors.badRequest(
      `通知事件类别只能是 ${WEBHOOK_EVENT_CATEGORIES.join(' / ')}（收到 ${unknown.join(', ')}）`,
    );
  }
  const unique = [...new Set(parts)];
  return unique.length > 0 ? unique.join(',') : DEFAULT_WEBHOOK_EVENTS;
}

/**
 * 通知地址：只接受 http/https，规范化后存库；空串表示「未配置」。
 * 非法值抛 400（字段级），而不是存进去等投递时才失败。
 */
export function normalizeWebhookUrl(raw: unknown): string {
  const value = String(raw ?? '').trim();
  if (value === '') return '';
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw errors.badRequest('通知地址必须是合法的 http/https URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw errors.badRequest('通知地址只支持 http/https');
  }
  return parsed.toString();
}

/**
 * 已停用但仍留在存储里的设置键（gap-review 2026-12-12 G5）。
 *
 * `workerConcurrency` 能写、能存、网页上能调 1–4，但没有任何消费方：下载 worker
 * 恒单飞，媒体车道是进程级排他闸。「可调但零效果」比没有这个开关更糟，所以
 * 本切片把它降级为纯存储字段：
 *  - `app_settings` 行与 `AppSettings` 字段保留（迁移不动，老库不需要迁移）；
 *  - `publicSettings()` 把它从 `/api/settings` 的响应里剔掉；
 *  - `updateSettings()` 拒绝再写入，路由给字段级 400。
 *
 * 以后真要接线（方案 A），需要先让媒体车道支持 N 个 download 占位 + merge 排他，
 * 再把这张表删掉。
 */
export const DEPRECATED_SETTING_KEYS = ['workerConcurrency'] as const;

export type DeprecatedSettingKey = (typeof DEPRECATED_SETTING_KEYS)[number];

/**
 * 只写不读的机密封装字段（切片 8）。`webhookSecret` 在库里存的是 AES-GCM 密文，
 * 明文只出现在 PUT 请求体与 `notify/webhook.ts` 内部；响应里用派生的
 * `webhookSecretSet: boolean` 表达"已设置/未设置"。
 */
export const SECRET_SETTING_KEYS = ['webhookSecret'] as const;

export type SecretSettingKey = (typeof SECRET_SETTING_KEYS)[number];

/** `/api/settings` 的公开形状：只包含真正会改变行为、且可以外发的字段。 */
export type PublicAppSettings = Omit<AppSettings, DeprecatedSettingKey | SecretSettingKey>;

/**
 * Strip the deprecated and secret keys from a settings snapshot before it reaches
 * the wire: a response must never promise a switch that does nothing, and must
 * never echo a credential.
 */
export function publicSettings(settings: AppSettings = getSettings()): PublicAppSettings {
  const { workerConcurrency, webhookSecret, ...rest } = settings;
  // `noUnusedLocals` counts the destructured bindings as used via this statement.
  void workerConcurrency;
  void webhookSecret;
  return rest;
}

export const QQ_LLM_TIMEOUT_MIN_MS = 1000;
export const QQ_LLM_TIMEOUT_MAX_MS = 15000;

let cache: AppSettings | null = null;

function boolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

function envString(name: string, fallback: string): string {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  return raw.trim();
}

/** Clamp QQ_LLM_TIMEOUT_MS into the documented 1000..15000 range. */
function envQqLlmTimeoutMs(): number {
  const raw = Number(process.env.QQ_LLM_TIMEOUT_MS ?? '');
  if (!Number.isFinite(raw) || raw <= 0) return QQ_LLM_DEFAULT_TIMEOUT_MS;
  return Math.min(QQ_LLM_TIMEOUT_MAX_MS, Math.max(QQ_LLM_TIMEOUT_MIN_MS, Math.trunc(raw)));
}

/* ------------------------------------------------------------ bot query */

export const BOT_QUERY_DEFAULT_USERNAME = 'Youxiu_bot';
export const BOT_QUERY_TIMEOUT_MIN_MS = 2_000;
export const BOT_QUERY_TIMEOUT_MAX_MS = 120_000;
export const BOT_QUERY_TIMEOUT_DEFAULT_MS = 20_000;
/** 7 days: an upper bound for keeping a result page around, not a policy. */
export const BOT_QUERY_TTL_MAX_SECONDS = 7 * 24 * 3600;
export const BOT_QUERY_TTL_DEFAULT_SECONDS = 1_800;
export const BOT_QUERY_MAX_PAGES_MIN = 1;
export const BOT_QUERY_MAX_PAGES_MAX = 20;
export const BOT_QUERY_MAX_PAGES_DEFAULT = 3;

/**
 * Telegram username of the configured bot: trimmed, `@` dropped, shape checked.
 * Kept next to the setting because every bot-query call needs the canonical form
 * (it becomes `sources.channel_key = '@<username>'`).
 */
export function normalizeBotUsername(raw: string | null | undefined): string {
  const value = typeof raw === 'string' ? raw.trim().replace(/^@+/, '') : '';
  if (!value) throw errors.badRequest('机器人用户名不能为空');
  if (!/^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(value)) {
    throw errors.badRequest('机器人用户名格式不正确（4–32 位字母/数字/下划线，以字母开头）');
  }
  return value;
}

function botQueryInt(value: unknown, label: string, min: number, max: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(parsed)) throw errors.badRequest(`${label}必须是整数`);
  if (parsed < min || parsed > max) {
    throw errors.badRequest(`${label}必须在 ${min}–${max} 之间`);
  }
  return parsed;
}

/**
 * Bot-query settings validation lives here (not in `routes/settings.ts`) because
 * every writer must be covered: a bad username would later become a source key
 * and a bad timeout would hang a manual download behind a browser round-trip.
 */
function applyBotQueryPatch(next: AppSettings, patch: Partial<AppSettings>): void {
  if (patch.botQueryEnabled !== undefined) {
    if (typeof patch.botQueryEnabled !== 'boolean') {
      throw errors.badRequest('机器人查询开关必须是布尔值');
    }
    next.botQueryEnabled = patch.botQueryEnabled;
  }
  if (patch.botQueryUsername !== undefined) {
    next.botQueryUsername = normalizeBotUsername(patch.botQueryUsername);
  }
  if (patch.botQueryTimeoutMs !== undefined) {
    next.botQueryTimeoutMs = botQueryInt(
      patch.botQueryTimeoutMs,
      '机器人查询超时（毫秒）',
      BOT_QUERY_TIMEOUT_MIN_MS,
      BOT_QUERY_TIMEOUT_MAX_MS,
    );
  }
  if (patch.botQueryCacheTtlSeconds !== undefined) {
    next.botQueryCacheTtlSeconds = botQueryInt(
      patch.botQueryCacheTtlSeconds,
      '机器人查询缓存有效期（秒）',
      0,
      BOT_QUERY_TTL_MAX_SECONDS,
    );
  }
  if (patch.botQueryMaxPages !== undefined) {
    next.botQueryMaxPages = botQueryInt(
      patch.botQueryMaxPages,
      '机器人查询最大页码',
      BOT_QUERY_MAX_PAGES_MIN,
      BOT_QUERY_MAX_PAGES_MAX,
    );
  }
}

/**
 * Zero-hit bot fallback switch (feat-12-05-qq-bot-fallback design §3). Validated
 * here for the same reason as the bot-query fields: every writer goes through
 * `updateSettings`, and a truthy string would silently switch the fallback on.
 */
function applyWatchFallbackPatch(next: AppSettings, patch: Partial<AppSettings>): void {
  if (patch.qqWatchBotFallbackEnabled !== undefined) {
    if (typeof patch.qqWatchBotFallbackEnabled !== 'boolean') {
      throw errors.badRequest('QQ 想看机器人兜底开关必须是布尔值');
    }
    next.qqWatchBotFallbackEnabled = patch.qqWatchBotFallbackEnabled;
  }
  if (patch.qqBotFallbackQueueEnabled !== undefined) {
    if (typeof patch.qqBotFallbackQueueEnabled !== 'boolean') {
      throw errors.badRequest('机器人兜底排队开关必须是布尔值');
    }
    next.qqBotFallbackQueueEnabled = patch.qqBotFallbackQueueEnabled;
  }
}

/**
 * 同档位取小开关（migration 032）。校验放在服务层：这个开关直接决定选源方向，
 * 一个 truthy 字符串（例如 `'0'`）会让它静默保持开启，比拒绝写入更难排查。
 */
function applyCandidateOrderPatch(next: AppSettings, patch: Partial<AppSettings>): void {
  if (patch.preferSmallerSameResolution !== undefined) {
    if (typeof patch.preferSmallerSameResolution !== 'boolean') {
      throw errors.badRequest('同档位优先取小开关必须是布尔值');
    }
    next.preferSmallerSameResolution = patch.preferSmallerSameResolution;
  }
}

/* -------------------------------------------------------- ops watchdog */

export const OPS_WATCHDOG_INTERVAL_MIN_SECONDS = 60;
export const OPS_WATCHDOG_INTERVAL_MAX_SECONDS = 3600;
export const OPS_WATCHDOG_SETTLE_MIN_MINUTES = 10;
export const OPS_WATCHDOG_SETTLE_MAX_MINUTES = 240;
export const OPS_WATCHDOG_DAILY_LIMIT_MIN = 1;
export const OPS_WATCHDOG_DAILY_LIMIT_MAX = Number.MAX_SAFE_INTEGER;
export const OPS_WATCHDOG_PROBE_URL_MAX_LENGTH = 2048;

function watchdogInt(value: unknown, label: string, min: number, max: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(parsed)) throw errors.badRequest(`${label}必须是整数`);
  if (parsed < min || parsed > max) {
    throw errors.badRequest(`${label}必须在 ${min}–${max} 之间`);
  }
  return parsed;
}

function normalizeWatchdogProbeUrl(value: unknown): string {
  // `null` 与空字符串同义：清除探测地址。
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string') throw errors.badRequest('值守探测地址必须是字符串');
  const trimmed = value.trim();
  if (trimmed === '') return '';
  if (trimmed.length > OPS_WATCHDOG_PROBE_URL_MAX_LENGTH) {
    throw errors.badRequest(`值守探测地址长度不能超过 ${OPS_WATCHDOG_PROBE_URL_MAX_LENGTH}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw errors.badRequest('值守探测地址格式不正确');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw errors.badRequest('值守探测地址只支持 http/https');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw errors.badRequest('值守探测地址不能包含用户名或密码');
  }
  return trimmed;
}

/**
 * 常驻值守设置（Slice 1）。校验放在服务层而不是只放路由，任何写入方
 * （初始化、测试、未来 worker）都不能绕过范围检查：错误的 interval 会让
 * tick 失控，错误的 daily limit 会让守护进程反复创建修复任务。
 */
function applyWatchdogPatch(next: AppSettings, patch: Partial<AppSettings>): void {
  if (patch.opsWatchdogEnabled !== undefined) {
    if (typeof patch.opsWatchdogEnabled !== 'boolean') {
      throw errors.badRequest('自动值守开关必须是布尔值');
    }
    next.opsWatchdogEnabled = patch.opsWatchdogEnabled;
  }
  if (patch.opsWatchdogAutoFixEnabled !== undefined) {
    if (typeof patch.opsWatchdogAutoFixEnabled !== 'boolean') {
      throw errors.badRequest('自动修复开关必须是布尔值');
    }
    next.opsWatchdogAutoFixEnabled = patch.opsWatchdogAutoFixEnabled;
  }
  if (patch.opsWatchdogIntervalSeconds !== undefined) {
    next.opsWatchdogIntervalSeconds = watchdogInt(
      patch.opsWatchdogIntervalSeconds,
      '值守间隔（秒）',
      OPS_WATCHDOG_INTERVAL_MIN_SECONDS,
      OPS_WATCHDOG_INTERVAL_MAX_SECONDS,
    );
  }
  if (patch.opsWatchdogSettleMinutes !== undefined) {
    next.opsWatchdogSettleMinutes = watchdogInt(
      patch.opsWatchdogSettleMinutes,
      '值守观察窗口（分钟）',
      OPS_WATCHDOG_SETTLE_MIN_MINUTES,
      OPS_WATCHDOG_SETTLE_MAX_MINUTES,
    );
  }
  // 每日修复任务上限不再封顶 5：只要求「≥1 的安全整数」。仍放在服务层校验，
  // 任何写入方（初始化、测试、未来 worker）都不能绕过。
  if (patch.opsWatchdogDailyJobLimit !== undefined) {
    const value =
      typeof patch.opsWatchdogDailyJobLimit === 'number'
        ? patch.opsWatchdogDailyJobLimit
        : Number(patch.opsWatchdogDailyJobLimit);
    if (!Number.isSafeInteger(value) || value < 1) {
      throw errors.badRequest('值守每日修复任务上限必须是 ≥1 的整数');
    }
    next.opsWatchdogDailyJobLimit = value;
  }
  if (patch.opsWatchdogProbeUrl !== undefined) {
    next.opsWatchdogProbeUrl = normalizeWatchdogProbeUrl(patch.opsWatchdogProbeUrl);
  }
}

export function defaultSettings(): AppSettings {
  const config = getConfig();
  return {
    timezone: process.env.APP_TIMEZONE ?? 'Asia/Shanghai',
    downloadsDir: config.downloadsDir,
    mediaDir: config.mediaDir,
    mediaIdentityLabel: null,
    schedulerIntervalSeconds: 3600,
    maxTaskAttempts: 3,
    autoArchive: true,
    workerConcurrency: 1,
    minDownloadSizeMb: 500,
    preferSmallerSameResolution: true,
    allowLanAccess: true,
    networkProxyEnabled: false,
    networkProxyHost: '',
    networkProxyPort: null,
    networkProxyProtocol: 'socks5',
    qqBotEnabled: false,
    qqBotProvider: 'official',
    qqBotAppId: '',
    qqBotGroupAllowlist: [],
    qqDefaultSourceId: null,
    qqDefaultQuality: '2160p',
    qqNotifyEnabled: true,
    qqRateLimitPerUserPerMinute: 5,
    qqRateLimitPerGroupPerMinute: 20,
    qqLlmEnabled: boolEnv('QQ_LLM_ENABLED', false),
    qqLlmBaseUrl: envString('QQ_LLM_BASE_URL', QQ_LLM_DEFAULT_BASE_URL).replace(/\/+$/, ''),
    qqLlmModel: envString('QQ_LLM_MODEL', QQ_LLM_DEFAULT_MODEL),
    qqLlmTimeoutMs: envQqLlmTimeoutMs(),
    qqDevEnabled: false,
    qqDevGroupAllowlist: [],
    qqDevOwnerOpenIds: [],
    qqDevAutoMergeEnabled: false,
    qqDevPhaseCEnabled: false,
    qqDevMaxRuntimeMinutes: 60,
    qqDevDailyLimit: 3,
    qqDevHourlyPerGroup: 1,
    qqDevClarifyTimeoutMinutes: 30,
    qqDevMaxClarifyRounds: 2,
    botQueryEnabled: true,
    botQueryUsername: BOT_QUERY_DEFAULT_USERNAME,
    botQueryTimeoutMs: BOT_QUERY_TIMEOUT_DEFAULT_MS,
    botQueryCacheTtlSeconds: BOT_QUERY_TTL_DEFAULT_SECONDS,
    botQueryMaxPages: BOT_QUERY_MAX_PAGES_DEFAULT,
    qqWatchBotFallbackEnabled: true,
    qqBotFallbackQueueEnabled: true,
    opsWatchdogEnabled: false,
    opsWatchdogAutoFixEnabled: false,
    opsWatchdogIntervalSeconds: 120,
    opsWatchdogSettleMinutes: 30,
    opsWatchdogDailyJobLimit: 2,
    opsWatchdogProbeUrl: '',
    webhookEnabled: false,
    webhookUrl: '',
    webhookSecret: '',
    webhookEvents: DEFAULT_WEBHOOK_EVENTS,
  };
}

function parseStoredSetting(
  key: keyof AppSettings,
  raw: string,
  fallback: unknown,
): unknown {
  const kind = SETTING_KINDS[key];
  if (kind === 'boolean') {
    return TRUE_SETTING_VALUES.has(raw.trim().toLowerCase());
  }
  if (kind === 'number') {
    if (raw === '') return NULLABLE_SETTING_KEYS.has(key) ? null : fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  if (raw === '' && NULLABLE_SETTING_KEYS.has(key)) return null;
  return raw;
}

function serializeStoredSetting(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (Array.isArray(value)) return JSON.stringify(value);
  return String(value);
}

/**
 * Replace a table-backed allowlist. `table`/`column` are internal constants, not
 * user input. Blank/duplicate entries are dropped; order follows the array.
 */
function writeListSetting(table: string, column: string, values: string[] | undefined): void {
  if (!Array.isArray(values)) return;
  const db = getDb();
  db.prepare(`DELETE FROM ${table}`).run();
  const insert = db.prepare(`INSERT OR IGNORE INTO ${table} (${column}, sort_order) VALUES (?, ?)`);
  const seen = new Set<string>();
  let index = 0;
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const value = raw.trim();
    if (value === '' || seen.has(value)) continue;
    seen.add(value);
    insert.run(value, index);
    index += 1;
  }
}

export function getSettings(): AppSettings {
  if (cache) return cache;
  cache = loadSettingsFromDb();
  return cache;
}

/**
 * Read every setting from storage. Table-backed lists are rebuilt from their
 * dedicated tables rather than trusted from `app_settings`, which is also why
 * `updateSettings` re-runs this instead of caching the patch object (a patch
 * may contain duplicate/blank entries that the tables normalize away).
 */
function loadSettingsFromDb(): AppSettings {
  const defaults = defaultSettings();
  const merged = { ...defaults } as Record<string, unknown>;
  const rows = getDb().prepare('SELECT key, value FROM app_settings').all() as {
    key: string;
    value: string;
  }[];
  for (const row of rows) {
    if (!Object.hasOwn(defaults, row.key)) continue;
    const key = row.key as keyof AppSettings;
    // Table-backed settings: a stale scalar row must not win.
    if (TABLE_SETTING_KEYS.has(key)) continue;
    merged[key] = parseStoredSetting(key, row.value, defaults[key]);
  }
  const allowlist = getDb()
    .prepare('SELECT group_openid FROM qq_group_allowlist ORDER BY sort_order ASC, group_openid ASC')
    .all() as { group_openid: string }[];
  merged.qqBotGroupAllowlist = allowlist.map((row) => row.group_openid);
  const devGroups = getDb()
    .prepare(
      'SELECT group_openid FROM qq_dev_group_allowlist ORDER BY sort_order ASC, group_openid ASC',
    )
    .all() as { group_openid: string }[];
  merged.qqDevGroupAllowlist = devGroups.map((row) => row.group_openid);
  const devOwners = getDb()
    .prepare(
      'SELECT member_openid FROM qq_dev_owner_allowlist ORDER BY sort_order ASC, member_openid ASC',
    )
    .all() as { member_openid: string }[];
  merged.qqDevOwnerOpenIds = devOwners.map((row) => row.member_openid);
  return merged as unknown as AppSettings;
}

/** Bytes floor for downloads; `0` means "no floor". Tolerates stale/bad values. */
export function minDownloadSizeBytes(settings: AppSettings = getSettings()): number {
  const mb = Number(settings.minDownloadSizeMb);
  if (!Number.isFinite(mb) || mb <= 0) return 0;
  return Math.trunc(mb) * 1024 * 1024;
}

/**
 * 通知渠道校验。放在服务层（而不是只放路由）的理由与 bot-query/watchdog 一致：
 * 每个写入方都要被覆盖，一个 enabled=true + 非法 URL 的组合存进库，投递时会
 * 变成一条永远发不出去的静默配置。
 */
function applyWebhookPatch(next: AppSettings, patch: Partial<AppSettings>): void {
  if (patch.webhookEnabled !== undefined) {
    if (typeof patch.webhookEnabled !== 'boolean') {
      throw errors.badRequest('通知开关必须是布尔值');
    }
    next.webhookEnabled = patch.webhookEnabled;
  }
  if (patch.webhookUrl !== undefined) {
    next.webhookUrl = normalizeWebhookUrl(patch.webhookUrl);
  }
  if (patch.webhookEvents !== undefined) {
    next.webhookEvents = normalizeWebhookEvents(patch.webhookEvents);
  }
  if (patch.webhookSecret !== undefined) {
    const sealed = String(patch.webhookSecret ?? '').trim();
    // 只收 sealWebhookSecret() 的密文信封：明文直接落库会绕过"密钥不出服务端"
    // 的不变量（本模块不持有解密能力，只能靠信封前缀挡住这条路径）。
    if (sealed !== '' && !sealed.startsWith('v1:')) {
      throw errors.badRequest('通知签名密钥只接受服务端封装的密文（sealWebhookSecret）');
    }
    next.webhookSecret = sealed;
  }
  // 启用即要求地址可用：判断用合并后的值，所以"先存 URL 再开开关"也成立。
  if (next.webhookEnabled && normalizeWebhookUrl(next.webhookUrl) === '') {
    throw errors.badRequest('启用通知必须填写合法的 http/https 地址');
  }
}

export function updateSettings(patch: Partial<AppSettings>): AppSettings {
  // G5：停用键不再接受写入。`PUT /api/settings` 已经给字段级 400，这里兜住
  // 任何直接调用方（测试、未来的 worker、恢复流程），免得再持久化一个
  // 「能调但没效果」的并发数。字段本身仍随每次保存写回默认值 1，老库保持不变。
  if (patch.workerConcurrency !== undefined) {
    throw errors.badRequest('workerConcurrency 已停用：下载固定单车道，该项不再生效');
  }
  const current = getSettings();
  const next: AppSettings = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    (next as unknown as Record<string, unknown>)[key] = value;
  }
  applyBotQueryPatch(next, patch);
  applyWatchFallbackPatch(next, patch);
  applyWebhookPatch(next, patch);
  applyCandidateOrderPatch(next, patch);
  applyWatchdogPatch(next, patch);
  const db = getDb();
  const stamp = nowIso();
  const upsert = db.prepare(
    `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  );
  const write = (): void => {
    for (const [key, value] of Object.entries(next)) {
      if (TABLE_SETTING_KEYS.has(key as keyof AppSettings)) continue;
      upsert.run(key, serializeStoredSetting(value), stamp);
    }
    writeListSetting('qq_group_allowlist', 'group_openid', next.qqBotGroupAllowlist);
    writeListSetting('qq_dev_group_allowlist', 'group_openid', next.qqDevGroupAllowlist);
    writeListSetting('qq_dev_owner_allowlist', 'member_openid', next.qqDevOwnerOpenIds);
  };
  // node:sqlite has no nested transactions: join an outer transaction when the
  // caller already opened one, otherwise make the whole settings write atomic.
  if (db.isTransaction) write();
  else transaction(write);
  // Rebuild from storage so table-backed allowlists reflect what was actually
  // written (deduplicated/trimmed/ordered) instead of the raw patch object.
  cache = null;
  return getSettings();
}

export function resetSettingsCache(): void {
  cache = null;
}

export type StorageKind = 'downloads' | 'media';

export interface StorageDiagnosis {
  path: string;
  kind: StorageKind;
  ok: boolean;
  writable: boolean;
  readable: boolean;
  identityLabel: string | null;
  identityMatches: boolean;
  freeBytes: number | null;
  reason: string | null;
  checkedAt: string;
}

const IDENTITY_FILE = '.drama-storage-id';

export async function probeStorage(kind: StorageKind, target: string): Promise<StorageDiagnosis> {
  const settings = getSettings();
  const diagnosis: StorageDiagnosis = {
    path: target,
    kind,
    ok: false,
    writable: false,
    readable: false,
    identityLabel: null,
    identityMatches: false,
    freeBytes: null,
    reason: null,
    checkedAt: nowIso(),
  };
  try {
    const info = await stat(target);
    if (!info.isDirectory()) {
      diagnosis.reason = '路径存在但不是目录';
      return diagnosis;
    }
  } catch {
    if (kind === 'downloads') {
      // The download staging area belongs to the app; create it if absent.
      try {
        await mkdir(target, { recursive: true });
      } catch (error) {
        diagnosis.reason = `无法创建目录: ${(error as Error).message}`;
        return diagnosis;
      }
    } else {
      diagnosis.reason = '媒体目录不存在（不会自动创建，请修复挂载或初始化配置）';
      return diagnosis;
    }
  }
  try {
    const probeName = path.join(target, `.probe-${process.pid}-${Date.now()}`);
    await writeFile(probeName, 'probe');
    diagnosis.writable = true;
    await rm(probeName, { force: true });
  } catch (error) {
    diagnosis.reason = `目录不可写: ${(error as Error).message}`;
  }
  try {
    await readFile(path.join(target, IDENTITY_FILE), 'utf8');
    diagnosis.readable = true;
    const label = await readFile(path.join(target, IDENTITY_FILE), 'utf8');
    diagnosis.identityLabel = label.trim();
    diagnosis.identityMatches = settings.mediaIdentityLabel
      ? diagnosis.identityLabel === settings.mediaIdentityLabel
      : kind === 'downloads';
  } catch {
    diagnosis.readable = diagnosis.writable;
    diagnosis.identityLabel = null;
    if (kind === 'media') {
      diagnosis.identityMatches = false;
      if (!settings.mediaIdentityLabel) {
        // First-time check before setup: no identity established yet.
        diagnosis.identityMatches = true;
      } else {
        diagnosis.reason ??= '存储标识缺失，介质可能已更换或未挂载';
      }
    } else {
      diagnosis.identityMatches = true;
    }
  }
  diagnosis.freeBytes = await freeBytes(target);
  diagnosis.ok = diagnosis.writable && diagnosis.readable && diagnosis.identityMatches;
  return diagnosis;
}

/**
 * Available bytes on the storage volume (not total capacity).
 *
 * `statfs` (`bavail * bsize`) is tried first: it works on SMB/UNC shares, where
 * Windows `fs.stat` exposes no bsize/blocks (which is why network paths used to
 * report `freeBytes: null` / "剩余空间 —"). If statfs is unavailable the legacy
 * `stat().bsize * blocks` shape is tried, and `null` means "unknown" — the UI
 * must render that as unknown rather than as 0 bytes free.
 */
async function freeBytes(target: string): Promise<number | null> {
  try {
    const stats = await statfs(target);
    const available = Number(stats.bavail) * Number(stats.bsize);
    if (Number.isFinite(available) && available >= 0) return available;
  } catch {
    /* fall through to the legacy stat() shape */
  }
  try {
    const stats = await stat(target);
    const legacy = stats as unknown as { bsize?: number; blocks?: number };
    return legacy.bsize ? legacy.bsize * (legacy.blocks ?? 0) : null;
  } catch {
    return null;
  }
}

/** Establish the media-volume identity marker during initialization (plan §8.2). */
export async function establishMediaIdentity(target: string): Promise<string> {
  const label = `drama-${createHash('sha256').update(`${target}:${Date.now()}:${process.pid}`).digest('hex').slice(0, 16)}`;
  await mkdir(target, { recursive: true });
  await writeFile(path.join(target, IDENTITY_FILE), `${label}\n`, 'utf8');
  updateSettings({ mediaIdentityLabel: label });
  return label;
}

export async function mediaPathFor(relative: string): Promise<string> {
  const settings = getSettings();
  return path.join(settings.mediaDir, relative);
}
