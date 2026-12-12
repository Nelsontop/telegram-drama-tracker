import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { get, schemaVersion } from '../db/index.ts';
import { errors } from '../lib/errors.ts';
import {
  bodyObject,
  oneOf,
  optionalBool,
  optionalInt,
  optionalString,
  optionalStringList,
} from '../lib/validate.ts';
import { getAdapter } from '../runtime.ts';
import { alertStatus } from '../services/alerts.ts';
import { QUALITY_INPUT_HINT, normalizeQuality } from '../services/matcher.ts';
import {
  getSettings,
  probeStorage,
  publicSettings,
  updateSettings,
  OPS_WATCHDOG_DAILY_LIMIT_MAX,
  OPS_WATCHDOG_DAILY_LIMIT_MIN,
  OPS_WATCHDOG_INTERVAL_MAX_SECONDS,
  OPS_WATCHDOG_INTERVAL_MIN_SECONDS,
  OPS_WATCHDOG_PROBE_URL_MAX_LENGTH,
  OPS_WATCHDOG_SETTLE_MAX_MINUTES,
  OPS_WATCHDOG_SETTLE_MIN_MINUTES,
  type AppSettings,
  type StorageDiagnosis,
  type StorageKind,
} from '../services/settings.ts';
import { sealWebhookSecret } from '../services/notify/webhook.ts';
import { loadTelegramStatus } from '../services/telegram.ts';
import {
  buildProxyFromSettings,
  describeProxy,
  isValidProxyHost,
  resolveEffectiveProxy,
} from '../services/network.ts';
import { recordEvent } from '../events.ts';

function assertTimezone(timezone: string): void {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
  } catch {
    throw errors.badRequest('时区不合法');
  }
}

function optionalDirectory(
  body: Record<string, unknown>,
  field: string,
  label: string,
): string | undefined {
  const raw = optionalString(body, field, { max: 1024, label });
  if (raw === undefined) return undefined;
  if (raw === null) throw errors.badRequest(`${label}不能为空`);
  return path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(raw);
}

async function diagnoseStorage(
  settings: Pick<AppSettings, 'downloadsDir' | 'mediaDir'>,
): Promise<{ downloads: StorageDiagnosis; media: StorageDiagnosis }> {
  const [downloads, media] = await Promise.all([
    probeStorage('downloads', settings.downloadsDir),
    probeStorage('media', settings.mediaDir),
  ]);
  return { downloads, media };
}

export function register(app: FastifyInstance): void {
  app.get('/api/settings', async () => {
    const settings = getSettings();
    const storage = await diagnoseStorage(settings);
    // G5: `workerConcurrency` 已停用，响应里不再出现这个键。storage 诊断要完整
    // settings（目录字段），所以在诊断之后才剔除。
    // 切片 8：`webhookSecret` 是机密封装字段（`publicSettings` 已剔出），
    // 这里只回一个「已设置/未设置」。
    return { ...publicSettings(settings), webhookSecretSet: settings.webhookSecret !== '', storage };
  });

  /** Read-only system alerts for the settings page (ADR 0005). */
  app.get('/api/settings/alerts', async () => alertStatus());

  app.put('/api/settings', async (request) => {
    const body = bodyObject(request.body);
    const current = getSettings();
    const patch: Partial<AppSettings> = {};

    const timezone = optionalString(body, 'timezone', { max: 64, label: '时区' });
    if (timezone !== undefined) {
      if (timezone === null) throw errors.badRequest('时区不能为空');
      assertTimezone(timezone);
      patch.timezone = timezone;
    }

    const downloadsDir = optionalDirectory(body, 'downloadsDir', '下载目录');
    if (downloadsDir !== undefined) patch.downloadsDir = downloadsDir;
    const mediaDir = optionalDirectory(body, 'mediaDir', '媒体目录');
    if (mediaDir !== undefined) patch.mediaDir = mediaDir;

    const schedulerIntervalSeconds = optionalInt(body, 'schedulerIntervalSeconds', {
      min: 60,
      max: 86400,
      label: '调度间隔',
    });
    if (schedulerIntervalSeconds !== undefined && schedulerIntervalSeconds !== null) {
      patch.schedulerIntervalSeconds = schedulerIntervalSeconds;
    }
    const maxTaskAttempts = optionalInt(body, 'maxTaskAttempts', {
      min: 1,
      max: 10,
      label: '最大尝试次数',
    });
    if (maxTaskAttempts !== undefined && maxTaskAttempts !== null) {
      patch.maxTaskAttempts = maxTaskAttempts;
    }
    // gap-review G5：下载并发数是「骗人设置」——能写能存，但下载 worker 恒单飞、
    // 媒体车道是进程级排他闸，调 1→4 没有任何效果。这里明确拒绝（旧客户端立刻
    // 看到原因），而不是回 200 然后什么都不做。字段与 `app_settings` 行保留，
    // 迁移不动；GET 也不再返回它。
    if (Object.hasOwn(body, 'workerConcurrency')) {
      throw errors.badRequest('workerConcurrency 已停用：下载固定单车道，该项不再生效');
    }

    // Uniform download floor: 0 disables it, otherwise 1 MiB .. 1 TiB.
    const minDownloadSizeMb = optionalInt(body, 'minDownloadSizeMb', {
      min: 0,
      max: 1024 * 1024,
      label: '最小文件体积（MB）',
    });
    if (minDownloadSizeMb !== undefined && minDownloadSizeMb !== null) {
      patch.minDownloadSizeMb = minDownloadSizeMb;
    }

    for (const field of [
      'autoArchive',
      'allowLanAccess',
      'preferSmallerSameResolution',
    ] as const) {
      const value = optionalBool(body, field, field);
      if (value !== undefined) patch[field] = value;
    }

    // Outbound proxy for the Telegram browser adapter, entered as IP + port.
    const proxyEnabled = optionalBool(body, 'networkProxyEnabled', '网络代理开关');
    if (proxyEnabled !== undefined) patch.networkProxyEnabled = proxyEnabled;
    const proxyHost = optionalString(body, 'networkProxyHost', { max: 253, label: '代理地址' });
    if (proxyHost !== undefined) {
      if (proxyHost !== null && !isValidProxyHost(proxyHost)) {
        throw errors.badRequest('代理地址只支持 IP 或主机名，不要带协议前缀或端口');
      }
      patch.networkProxyHost = proxyHost ?? '';
    }
    const proxyPort = optionalInt(body, 'networkProxyPort', {
      min: 1,
      max: 65535,
      label: '代理端口',
    });
    if (proxyPort !== undefined) patch.networkProxyPort = proxyPort;
    const proxyProtocol = oneOf<'socks5' | 'http'>(
      body,
      'networkProxyProtocol',
      ['socks5', 'http'],
      '代理协议',
    );
    if (proxyProtocol !== undefined) patch.networkProxyProtocol = proxyProtocol;

    // QQ default quality: `4K`/`4k` are accepted input aliases, always stored as
    // the canonical `2160p` so matcher/QQ/scheduler share one vocabulary.
    let qualityInput = optionalString(body, 'qqDefaultQuality', {
      max: 32,
      label: 'QQ 默认画质',
    });
    if (qualityInput === undefined) {
      qualityInput = optionalString(body, 'defaultQuality', { max: 32, label: 'QQ 默认画质' });
    }
    if (qualityInput !== undefined) {
      if (qualityInput === null) throw errors.badRequest('QQ 默认画质不能为空');
      const normalizedQuality = normalizeQuality(qualityInput);
      if (normalizedQuality === null) {
        throw errors.badRequest(
          `QQ 默认画质必须是 ${QUALITY_INPUT_HINT} 之一（4K 等价于 2160p）`,
        );
      }
      patch.qqDefaultQuality = normalizedQuality;
    }

    // QQ dev agent (Slice 1). Allowlists are deny-by-default; empty arrays are
    // valid input and mean "nobody", not "no restriction".
    for (const field of [
      'qqDevEnabled',
      'qqDevAutoMergeEnabled',
      'qqDevPhaseCEnabled',
    ] as const) {
      const value = optionalBool(body, field, field);
      if (value !== undefined) patch[field] = value;
    }
    const devGroups = optionalStringList(body, 'qqDevGroupAllowlist', {
      maxItems: 200,
      maxLength: 128,
      label: '开发群白名单',
    });
    if (devGroups !== undefined) patch.qqDevGroupAllowlist = devGroups;
    const devOwners = optionalStringList(body, 'qqDevOwnerOpenIds', {
      maxItems: 200,
      maxLength: 128,
      label: '开发群主白名单',
    });
    if (devOwners !== undefined) patch.qqDevOwnerOpenIds = devOwners;
    const devInts: Array<{
      field:
        | 'qqDevMaxRuntimeMinutes'
        | 'qqDevDailyLimit'
        | 'qqDevHourlyPerGroup'
        | 'qqDevClarifyTimeoutMinutes'
        | 'qqDevMaxClarifyRounds';
      min: number;
      max: number;
      label: string;
    }> = [
      { field: 'qqDevMaxRuntimeMinutes', min: 1, max: 1440, label: '开发任务最长运行时间' },
      { field: 'qqDevDailyLimit', min: 1, max: 100, label: '开发任务每日上限' },
      { field: 'qqDevHourlyPerGroup', min: 1, max: 100, label: '开发任务每群每小时上限' },
      { field: 'qqDevClarifyTimeoutMinutes', min: 1, max: 1440, label: '开发澄清超时' },
      { field: 'qqDevMaxClarifyRounds', min: 1, max: 10, label: '开发澄清轮次上限' },
    ];
    for (const item of devInts) {
      const value = optionalInt(body, item.field, {
        min: item.min,
        max: item.max,
        label: item.label,
      });
      if (value !== undefined && value !== null) patch[item.field] = value;
    }

    // 通用通知渠道（切片 8）：开关 / 地址 / 事件类别 / 签名密钥。
    // 地址与类别只做"取出来"这一步，校验与规范化在 `updateSettings`（每个写入方
    // 都要被覆盖）；密钥在这里封装成密文，明文不进入 patch 之外的任何地方。
    const webhookEnabled = optionalBool(body, 'webhookEnabled', '通知开关');
    if (webhookEnabled !== undefined) patch.webhookEnabled = webhookEnabled;
    const webhookUrl = optionalString(body, 'webhookUrl', { max: 2048, label: '通知地址' });
    if (webhookUrl !== undefined) patch.webhookUrl = webhookUrl ?? '';
    if (body.webhookEvents !== undefined) {
      // 数组或逗号串都收：前端多选发数组，脚本/curl 发逗号串。
      const raw = body.webhookEvents;
      patch.webhookEvents = Array.isArray(raw)
        ? raw.map((item) => String(item)).join(',')
        : String(raw ?? '');
    }
    if (body.clearWebhookSecret === true) {
      // 唯一的清除入口：显式标记。空口令绝不清除（见下）。
      patch.webhookSecret = '';
    } else {
      // 直接读原值，**不能**走 `optionalString()`：它把空串归一成 `null`，
      // 再被当成"清除"，于是 curl/脚本/e2e 传 `''` 会静默丢掉已存密钥，
      // 对端从此只收到无签名请求（验收 F1）。口径：
      //   缺省 / null / 空串 / 非字符串 = 保持；非空字符串 = 封装后写入。
      const rawSecret = body.webhookSecret;
      if (rawSecret !== undefined && rawSecret !== null) {
        const trimmed = typeof rawSecret === 'string' ? rawSecret.trim() : '';
        if (trimmed.length > 256) throw errors.badRequest('通知签名密钥不能超过 256 字符');
        if (trimmed !== '') patch.webhookSecret = sealWebhookSecret(trimmed);
      }
    }

    // 常驻值守（Slice 1）：开关、节奏与探测地址。范围在服务层再校验一次，
    // 这里先给出字段级错误，避免把明显越界的值带进 updateSettings。
    for (const [field, label] of [
      ['opsWatchdogEnabled', '自动值守开关'],
      ['opsWatchdogAutoFixEnabled', '自动修复开关'],
    ] as const) {
      const value = optionalBool(body, field, label);
      if (value !== undefined) patch[field] = value;
    }
    const watchdogInts: Array<{
      field:
        | 'opsWatchdogIntervalSeconds'
        | 'opsWatchdogSettleMinutes'
        | 'opsWatchdogDailyJobLimit';
      min: number;
      max: number;
      label: string;
    }> = [
      {
        field: 'opsWatchdogIntervalSeconds',
        min: OPS_WATCHDOG_INTERVAL_MIN_SECONDS,
        max: OPS_WATCHDOG_INTERVAL_MAX_SECONDS,
        label: '值守间隔（秒）',
      },
      {
        field: 'opsWatchdogSettleMinutes',
        min: OPS_WATCHDOG_SETTLE_MIN_MINUTES,
        max: OPS_WATCHDOG_SETTLE_MAX_MINUTES,
        label: '值守观察窗口（分钟）',
      },
      {
        field: 'opsWatchdogDailyJobLimit',
        min: OPS_WATCHDOG_DAILY_LIMIT_MIN,
        max: OPS_WATCHDOG_DAILY_LIMIT_MAX,
        label: '值守每日修复任务上限',
      },
    ];
    for (const item of watchdogInts) {
      const value = optionalInt(body, item.field, {
        min: item.min,
        max: item.max,
        label: item.label,
      });
      if (value !== undefined && value !== null) patch[item.field] = value;
    }
    // null（或空字符串）表示清除探测地址，退回只做本地检查。
    const watchdogProbeUrl = optionalString(body, 'opsWatchdogProbeUrl', {
      max: OPS_WATCHDOG_PROBE_URL_MAX_LENGTH,
      label: '值守探测地址',
    });
    if (watchdogProbeUrl !== undefined) patch.opsWatchdogProbeUrl = watchdogProbeUrl ?? '';

    const merged = { ...current, ...patch };
    if (merged.networkProxyEnabled) {
      if (!isValidProxyHost(merged.networkProxyHost)) {
        throw errors.badRequest('启用网络代理时，代理地址不能为空且只能是 IP 或主机名');
      }
      if (!merged.networkProxyPort) {
        throw errors.badRequest('启用网络代理时，代理端口不能为空');
      }
    }
    // Directory changes are only persisted after a successful probe.
    if (patch.downloadsDir !== undefined && patch.downloadsDir !== current.downloadsDir) {
      const diagnosis = await probeStorage('downloads', patch.downloadsDir);
      if (!diagnosis.ok) {
        throw errors.unprocessable('下载目录不可用，设置未保存', {
          kind: 'downloads',
          diagnosis,
        });
      }
    }
    if (patch.mediaDir !== undefined && patch.mediaDir !== current.mediaDir) {
      const diagnosis = await probeStorage('media', patch.mediaDir);
      if (!diagnosis.ok) {
        throw errors.unprocessable('媒体目录不可用，设置未保存', {
          kind: 'media',
          diagnosis,
        });
      }
    }

    const updated = updateSettings(patch);
    recordEvent({
      category: 'settings',
      message: '应用设置已更新',
      data: { keys: Object.keys(patch) },
    });
    if (proxyEnabled !== undefined || proxyHost !== undefined || proxyPort !== undefined) {
      const proxy = buildProxyFromSettings(updated);
      recordEvent({
        category: 'settings',
        message: proxy ? `网络代理已配置：${proxy.server}` : '网络代理未启用或不完整',
        data: { enabled: updated.networkProxyEnabled, server: proxy?.server ?? null },
      });
    }
    const storage = await diagnoseStorage(updated);
    return {
      ...publicSettings(updated),
      webhookSecretSet: updated.webhookSecret !== '',
      storage,
    };
  });

  app.post('/api/settings/storage/check', async (request) => {
    const body = bodyObject(request.body);
    const kind = oneOf<StorageKind>(body, 'kind', ['downloads', 'media'], 'kind');
    if (kind === undefined) throw errors.badRequest('kind 必须是 downloads / media 之一');
    const current = getSettings();
    const requested = optionalString(body, 'path', { max: 1024, label: '路径' });
    const target = requested
      ? path.isAbsolute(requested)
        ? path.normalize(requested)
        : path.resolve(requested)
      : kind === 'downloads'
        ? current.downloadsDir
        : current.mediaDir;
    return probeStorage(kind, target);
  });

  app.get('/api/diagnostics', async () => {
    const settings = getSettings();
    const adapter = getAdapter();
    const status = await loadTelegramStatus();
    const storage = await diagnoseStorage(settings);
    const sqliteRow = get<{ v: string }>('SELECT sqlite_version() AS v');
    const dramas = get<{ n: number }>('SELECT COUNT(*) AS n FROM dramas');
    const sources = get<{ n: number }>('SELECT COUNT(*) AS n FROM sources');
    const tasks = get<{ n: number }>('SELECT COUNT(*) AS n FROM download_tasks');
    const mediaFiles = get<{ n: number }>('SELECT COUNT(*) AS n FROM media_files');
    return {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      sqlite: schemaVersion(),
      versions: {
        node: process.version,
        sqlite: sqliteRow?.v ?? null,
      },
      adapter: {
        mode: adapter.mode,
        state: status.state,
        lastError: status.lastError,
      },
      networkProxy: {
        enabled: settings.networkProxyEnabled,
        effective: describeProxy(resolveEffectiveProxy()),
        fromSettings: describeProxy(buildProxyFromSettings(settings)),
        protocol: settings.networkProxyProtocol,
      },
      storage,
      counts: {
        dramas: Number(dramas?.n ?? 0),
        sources: Number(sources?.n ?? 0),
        tasks: Number(tasks?.n ?? 0),
        mediaFiles: Number(mediaFiles?.n ?? 0),
      },
    };
  });
}
