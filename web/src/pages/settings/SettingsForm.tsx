/**
 * Owner of the settings form.
 *
 * One `getSettings` read and one `getQqStatus` read feed every panel. The
 * provider owns three value sets (`base`, `dev`, `qq`), so the page-level save
 * always submits the same scopes no matter which panels have been visited, and
 * unsaved edits in one scope are not clobbered by a reload triggered by
 * another scope. `save(scope)` is the only write path.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { api, toApiError } from '../../api.ts';
import { useAsyncData, type AsyncState } from '../../hooks.ts';
import {
  QQ_LLM_DEFAULT_BASE_URL,
  QQ_LLM_DEFAULT_MODEL,
  QQ_LLM_DEFAULT_TIMEOUT_MS,
} from '../../../../shared/defaults.ts';
import type {
  AppSettings,
  QqConfigPayload,
  QqStatusResponse,
  SettingsPatch,
  WebhookEventCategory,
} from '../../types.ts';

export interface SettingsBaseState {
  timezone: string;
  downloadsDir: string;
  mediaDir: string;
  schedulerIntervalSeconds: string;
  maxTaskAttempts: string;
  minDownloadSizeMb: string;
  autoArchive: boolean;
  allowLanAccess: boolean;
  networkProxyEnabled: boolean;
  proxyAddress: string;
  networkProxyProtocol: 'socks5' | 'http';
  /** 通知渠道（切片 8）：密钥是只写字段，保存后由服务端回填成空串。 */
  webhookEnabled: boolean;
  webhookUrl: string;
  webhookEvents: WebhookEventCategory[];
  webhookSecret: string;
}

/** 服务端存的是逗号串；空/未知值回落到默认的两类。 */
export function webhookEventsFrom(raw?: string | null): WebhookEventCategory[] {
  const parts = String(raw ?? '')
    .split(',')
    .map((part) => part.trim().toLowerCase());
  const known = parts.filter((part): part is WebhookEventCategory =>
    part === 'alert' || part === 'incident' || part === 'daily',
  );
  return known.length > 0 ? [...new Set(known)] : ['alert', 'incident'];
}

export interface DevFormState {
  enabled: boolean;
  groupAllowlistText: string;
  ownerAllowlistText: string;
  autoMergeEnabled: boolean;
  phaseCEnabled: boolean;
  maxRuntimeMinutes: string;
  dailyLimit: string;
  hourlyPerGroup: string;
  clarifyTimeoutMinutes: string;
  maxClarifyRounds: string;
}

export interface QqFormState {
  enabled: boolean;
  appId: string;
  appSecret: string;
  allowlistText: string;
  defaultSourceId: string;
  defaultQuality: string;
  notifyEnabled: boolean;
  rateLimitPerUserPerMinute: string;
  rateLimitPerGroupPerMinute: string;
  llmEnabled: boolean;
  llmBaseUrl: string;
  llmModel: string;
  llmTimeoutMs: string;
  llmApiKey: string;
  clearLlmApiKey: boolean;
}

function baseFrom(settings: AppSettings): SettingsBaseState {
  const host = (settings.networkProxyHost ?? '').trim();
  const port = settings.networkProxyPort ?? null;
  return {
    timezone: settings.timezone ?? 'Asia/Shanghai',
    downloadsDir: settings.downloadsDir ?? '',
    mediaDir: settings.mediaDir ?? '',
    schedulerIntervalSeconds: String(settings.schedulerIntervalSeconds ?? 3600),
    maxTaskAttempts: String(settings.maxTaskAttempts ?? 3),
    minDownloadSizeMb: String(settings.minDownloadSizeMb ?? 500),
    autoArchive: Boolean(settings.autoArchive),
    allowLanAccess: Boolean(settings.allowLanAccess),
    networkProxyEnabled: Boolean(settings.networkProxyEnabled),
    proxyAddress: host && port ? `${host}:${port}` : '',
    networkProxyProtocol: settings.networkProxyProtocol === 'http' ? 'http' : 'socks5',
    webhookEnabled: Boolean(settings.webhookEnabled),
    webhookUrl: settings.webhookUrl ?? '',
    webhookEvents: webhookEventsFrom(settings.webhookEvents),
    // 只写字段：服务端只回 `webhookSecretSet`，永远不会回填明文。
    webhookSecret: '',
  };
}

function devFrom(settings: AppSettings): DevFormState {
  return {
    enabled: Boolean(settings.qqDevEnabled),
    groupAllowlistText: Array.isArray(settings.qqDevGroupAllowlist)
      ? settings.qqDevGroupAllowlist.join('\n')
      : '',
    ownerAllowlistText: Array.isArray(settings.qqDevOwnerOpenIds)
      ? settings.qqDevOwnerOpenIds.join('\n')
      : '',
    autoMergeEnabled: Boolean(settings.qqDevAutoMergeEnabled),
    phaseCEnabled: Boolean(settings.qqDevPhaseCEnabled),
    maxRuntimeMinutes: String(settings.qqDevMaxRuntimeMinutes ?? 60),
    dailyLimit: String(settings.qqDevDailyLimit ?? 3),
    hourlyPerGroup: String(settings.qqDevHourlyPerGroup ?? 1),
    clarifyTimeoutMinutes: String(settings.qqDevClarifyTimeoutMinutes ?? 30),
    maxClarifyRounds: String(settings.qqDevMaxClarifyRounds ?? 2),
  };
}

function qqFormFrom(data: QqStatusResponse): QqFormState {
  const { status, config } = data;
  return {
    enabled: Boolean(status.enabled),
    // Only masked values come back from the API; both credential inputs start empty.
    appId: '',
    appSecret: '',
    allowlistText: config.allowlist.join('\n'),
    defaultSourceId: config.defaultSourceId != null ? String(config.defaultSourceId) : '',
    defaultQuality: config.defaultQuality || '2160p',
    notifyEnabled: Boolean(config.notifyEnabled),
    rateLimitPerUserPerMinute: String(config.rateLimitPerUserPerMinute ?? 5),
    rateLimitPerGroupPerMinute: String(config.rateLimitPerGroupPerMinute ?? 20),
    llmEnabled: Boolean(config.llmEnabled),
    llmBaseUrl: config.llmBaseUrl || QQ_LLM_DEFAULT_BASE_URL,
    llmModel: config.llmModel || QQ_LLM_DEFAULT_MODEL,
    llmTimeoutMs: String(config.llmTimeoutMs ?? QQ_LLM_DEFAULT_TIMEOUT_MS),
    llmApiKey: '',
    clearLlmApiKey: false,
  };
}

/** Accepts "IP:port", "host:port" and tolerates a scheme prefix. */
function parseProxyAddress(text: string): { host: string; port: number } | null {
  const raw = text.trim().replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, '');
  if (!raw) return null;
  const separator = raw.lastIndexOf(':');
  if (separator <= 0) return null;
  const host = raw.slice(0, separator).trim();
  const portText = raw.slice(separator + 1).trim();
  if (!host || !/^[A-Za-z0-9.\-:[\]]+$/.test(host) || host.includes('/')) return null;
  if (!/^\d{1,5}$/.test(portText)) return null;
  const port = Number.parseInt(portText, 10);
  if (port < 1 || port > 65535) return null;
  return { host, port };
}

export function parseIntInRange(text: string, min: number, max: number): number | null {
  const value = Number.parseInt(text.trim(), 10);
  if (!Number.isFinite(value) || value < min || value > max) return null;
  return value;
}

export function splitAllowlist(text: string): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const value = raw.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    lines.push(value);
  }
  return lines;
}

export type SettingsPatchResult =
  | { ok: true; patch: SettingsPatch }
  | { ok: false; error: string };

export type SettingsScope = 'base' | 'dev' | 'qq';

type PatchInput =
  | { scope: 'base'; values: SettingsBaseState }
  | { scope: 'dev'; values: DevFormState };

/** The only place form strings become a `SettingsPatch`. */
export function patchFor(input: PatchInput): SettingsPatchResult {
  if (input.scope === 'dev') {
    const values = input.values;
    const maxRuntimeMinutes = parseIntInRange(values.maxRuntimeMinutes, 1, 1440);
    if (maxRuntimeMinutes === null) {
      return { ok: false, error: '单任务最长运行时间需为 1–1440 分钟' };
    }
    const dailyLimit = parseIntInRange(values.dailyLimit, 1, 100);
    if (dailyLimit === null) {
      return { ok: false, error: '每日上限需为 1–100' };
    }
    const hourlyPerGroup = parseIntInRange(values.hourlyPerGroup, 1, 100);
    if (hourlyPerGroup === null) {
      return { ok: false, error: '每群每小时上限需为 1–100' };
    }
    const clarifyTimeoutMinutes = parseIntInRange(values.clarifyTimeoutMinutes, 1, 1440);
    if (clarifyTimeoutMinutes === null) {
      return { ok: false, error: '澄清超时需为 1–1440 分钟' };
    }
    const maxClarifyRounds = parseIntInRange(values.maxClarifyRounds, 1, 10);
    if (maxClarifyRounds === null) {
      return { ok: false, error: '最大澄清轮次需为 1–10' };
    }
    return {
      ok: true,
      patch: {
        qqDevEnabled: values.enabled,
        qqDevGroupAllowlist: splitAllowlist(values.groupAllowlistText),
        qqDevOwnerOpenIds: splitAllowlist(values.ownerAllowlistText),
        qqDevAutoMergeEnabled: values.autoMergeEnabled,
        // “大改动与迁移也自动上线”依赖“自动上线”总开关；总开关关闭时强制不保存。
        qqDevPhaseCEnabled: values.autoMergeEnabled && values.phaseCEnabled,
        qqDevMaxRuntimeMinutes: maxRuntimeMinutes,
        qqDevDailyLimit: dailyLimit,
        qqDevHourlyPerGroup: hourlyPerGroup,
        qqDevClarifyTimeoutMinutes: clarifyTimeoutMinutes,
        qqDevMaxClarifyRounds: maxClarifyRounds,
      },
    };
  }

  const values = input.values;
  const interval = parseIntInRange(values.schedulerIntervalSeconds, 60, 86400);
  if (interval === null) {
    return { ok: false, error: '调度间隔需要在 60–86400 秒之间' };
  }
  const attempts = parseIntInRange(values.maxTaskAttempts, 1, 10);
  if (attempts === null) {
    return { ok: false, error: '最大尝试次数需要在 1–10 之间' };
  }
  const minSize = parseIntInRange(values.minDownloadSizeMb, 0, 1048576);
  if (minSize === null) {
    return { ok: false, error: '最小文件体积需要在 0–1048576 MB 之间（0 = 不限制）' };
  }
  const webhookUrl = values.webhookUrl.trim();
  if (webhookUrl !== '') {
    let protocol = '';
    try {
      protocol = new URL(webhookUrl).protocol;
    } catch {
      protocol = '';
    }
    if (protocol !== 'http:' && protocol !== 'https:') {
      return { ok: false, error: '通知地址必须是 http/https URL' };
    }
  }
  if (values.webhookEnabled && webhookUrl === '') {
    return { ok: false, error: '启用通知必须填写通知地址' };
  }
  if (values.webhookEvents.length === 0) {
    return { ok: false, error: '至少选择一个通知事件类别' };
  }

  const patch: SettingsPatch = {
    timezone: values.timezone.trim() || undefined,
    autoArchive: values.autoArchive,
    allowLanAccess: values.allowLanAccess,
    schedulerIntervalSeconds: interval,
    maxTaskAttempts: attempts,
    minDownloadSizeMb: minSize,
    networkProxyEnabled: values.networkProxyEnabled,
    networkProxyProtocol: values.networkProxyProtocol,
    webhookEnabled: values.webhookEnabled,
    webhookUrl,
    webhookEvents: values.webhookEvents,
  };
  // 密码框留空 = 保持已有密钥；只有真的输入了才写。
  if (values.webhookSecret.trim() !== '') patch.webhookSecret = values.webhookSecret.trim();
  if (values.downloadsDir.trim()) patch.downloadsDir = values.downloadsDir.trim();
  if (values.mediaDir.trim()) patch.mediaDir = values.mediaDir.trim();

  // Network proxy (IP + port) for the server-side headless browser.
  if (values.proxyAddress.trim()) {
    const parsed = parseProxyAddress(values.proxyAddress);
    if (!parsed) {
      return { ok: false, error: '代理地址格式应为 IP:端口，例如 127.0.0.1:3067' };
    }
    patch.networkProxyHost = parsed.host;
    patch.networkProxyPort = parsed.port;
  } else {
    if (values.networkProxyEnabled) {
      return { ok: false, error: '启用网络代理时必须填写代理地址（IP:端口）' };
    }
    patch.networkProxyHost = '';
    patch.networkProxyPort = null;
  }
  return { ok: true, patch };
}

export type QqPayloadResult =
  | { ok: true; payload: QqConfigPayload }
  | { ok: false; error: string };

/** The only place the QQ form becomes a `QqConfigPayload`. */
export function qqPayloadFrom(values: QqFormState): QqPayloadResult {
  const userLimit = parseIntInRange(values.rateLimitPerUserPerMinute, 1, 1000);
  if (userLimit === null) {
    return { ok: false, error: '单用户限流需为 1–1000 的整数' };
  }
  const groupLimit = parseIntInRange(values.rateLimitPerGroupPerMinute, 1, 1000);
  if (groupLimit === null) {
    return { ok: false, error: '单群限流需为 1–1000 的整数' };
  }
  const llmTimeoutMs = parseIntInRange(values.llmTimeoutMs, 1000, 15000);
  if (llmTimeoutMs === null) {
    return { ok: false, error: 'LLM 超时需为 1000–15000 毫秒的整数' };
  }
  const llmBaseUrl = values.llmBaseUrl.trim().replace(/\/+$/, '');
  if (!llmBaseUrl) {
    return { ok: false, error: '请填写 LLM 接口地址，例如 https://api.deepseek.com/v1' };
  }
  if (!/^https?:\/\/[^\s]+$/i.test(llmBaseUrl)) {
    return { ok: false, error: 'LLM 接口地址需为 http/https URL' };
  }
  const llmModel = values.llmModel.trim();
  if (!llmModel) {
    return { ok: false, error: '请填写 LLM 模型名称，例如 deepseek-chat' };
  }
  if (values.clearLlmApiKey && values.llmApiKey.trim()) {
    return { ok: false, error: '填写新 API Key 与「清除已保存的 API Key」不能同时提交' };
  }
  const sourceId = values.defaultSourceId ? Number.parseInt(values.defaultSourceId, 10) : null;
  return {
    ok: true,
    payload: {
      enabled: values.enabled,
      allowlist: splitAllowlist(values.allowlistText),
      defaultSourceId: Number.isFinite(sourceId) ? sourceId : null,
      defaultQuality: values.defaultQuality,
      notifyEnabled: values.notifyEnabled,
      rateLimitPerUserPerMinute: userLimit,
      rateLimitPerGroupPerMinute: groupLimit,
      llmEnabled: Boolean(values.llmEnabled),
      llmBaseUrl,
      llmModel,
      llmTimeoutMs,
      ...(values.appId.trim() ? { appId: values.appId.trim() } : {}),
      ...(values.appSecret.trim() ? { appSecret: values.appSecret.trim() } : {}),
      // An empty key means "keep the stored cipher"; clearing is an explicit flag.
      ...(values.llmApiKey.trim() ? { llmApiKey: values.llmApiKey.trim() } : {}),
      ...(values.clearLlmApiKey ? { clearLlmApiKey: true } : {}),
    },
  };
}

export interface QqNotice {
  tone: 'success' | 'error' | 'info';
  text: string;
}

export interface SettingsFormApi {
  /** Shared `GET /api/settings` read; loading/error/reload drive every panel. */
  settings: AsyncState<AppSettings>;
  /** Shared `GET /api/qq/status` read, owned here so the page save always has it. */
  qq: AsyncState<QqStatusResponse>;
  base: SettingsBaseState | null;
  dev: DevFormState | null;
  qqValues: QqFormState | null;
  setBase: (patch: Partial<SettingsBaseState>) => void;
  setDev: (patch: Partial<DevFormState>) => void;
  setQq: (patch: Partial<QqFormState>) => void;
  /**
   * Builds and writes the patch for one scope. Returns the failure message, or
   * null when the scope was written (or had no values to write yet).
   */
  save: (scope: SettingsScope) => Promise<string | null>;
  saving: boolean;
  error: string | null;
  setError: (message: string | null) => void;
  qqNotice: QqNotice | null;
  setQqNotice: (notice: QqNotice | null) => void;
  /** Re-reads settings and rehydrates the dev scope from the server. */
  refreshDev: () => void;
  /** Increments after a successful QQ write so the panel can refresh its group list. */
  qqEpoch: number;
}

const SettingsFormContext = createContext<SettingsFormApi | null>(null);

export function SettingsFormProvider({ children }: { children: ReactNode }) {
  const settings = useAsyncData(() => api.getSettings(), []);
  const qq = useAsyncData(() => api.getQqStatus(), []);
  const [base, setBase] = useState<SettingsBaseState | null>(null);
  const [dev, setDev] = useState<DevFormState | null>(null);
  const [qqValues, setQqValues] = useState<QqFormState | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [qqNotice, setQqNotice] = useState<QqNotice | null>(null);
  const [qqEpoch, setQqEpoch] = useState(0);
  const savingRef = useRef(false);
  // Only an explicit dev refresh rehydrates dev from the settings read; a
  // reload triggered by another scope must leave unsaved dev edits alone.
  const refreshDevOnLoad = useRef(true);

  useEffect(() => {
    const data = settings.data;
    if (!data) return;
    const forceDev = refreshDevOnLoad.current;
    refreshDevOnLoad.current = false;
    setBase((previous) => previous ?? baseFrom(data));
    setDev((previous) => (previous === null || forceDev ? devFrom(data) : previous));
  }, [settings.data]);

  useEffect(() => {
    setQqValues(qq.data ? qqFormFrom(qq.data) : null);
  }, [qq.data]);

  const setBaseValues = useCallback((patch: Partial<SettingsBaseState>) => {
    setBase((previous) => (previous ? { ...previous, ...patch } : previous));
  }, []);

  const setDevValues = useCallback((patch: Partial<DevFormState>) => {
    setDev((previous) => (previous ? { ...previous, ...patch } : previous));
  }, []);

  const setQqPatch = useCallback((patch: Partial<QqFormState>) => {
    setQqValues((previous) => (previous ? { ...previous, ...patch } : previous));
  }, []);

  const writeSettings = useCallback(
    async (patch: SettingsPatch, scope: 'base' | 'dev'): Promise<string | null> => {
      if (savingRef.current) return null;
      savingRef.current = true;
      setSaving(true);
      try {
        const saved = await api.updateSettings(patch);
        // The PUT response is the server's post-write truth; hydrate the saved
        // scope straight from it so a concurrent reload cannot race it.
        if (scope === 'dev') setDev(devFrom(saved));
        else setBase(baseFrom(saved));
        settings.reload();
        return null;
      } catch (reason) {
        return toApiError(reason).message;
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    },
    [settings.reload],
  );

  const save = useCallback(
    async (scope: SettingsScope): Promise<string | null> => {
      if (scope === 'qq') {
        if (!qqValues) return null;
        const built = qqPayloadFrom(qqValues);
        if (!built.ok) {
          setQqNotice({ tone: 'error', text: built.error });
          return built.error;
        }
        if (savingRef.current) return null;
        savingRef.current = true;
        setQqNotice(null);
        try {
          await api.updateQqConfig(built.payload);
          setQqValues((previous) =>
            previous
              ? { ...previous, appId: '', appSecret: '', llmApiKey: '', clearLlmApiKey: false }
              : previous,
          );
          setQqNotice({ tone: 'success', text: 'QQ 机器人配置已保存' });
          qq.reload();
          setQqEpoch((value) => value + 1);
          return null;
        } catch (reason) {
          const message = toApiError(reason).message;
          setQqNotice({ tone: 'error', text: message });
          return message;
        } finally {
          savingRef.current = false;
        }
      }
      if (scope === 'dev') {
        if (!dev) return null;
        const built = patchFor({ scope: 'dev', values: dev });
        if (!built.ok) return built.error;
        return writeSettings(built.patch, 'dev');
      }
      if (!base) return null;
      const built = patchFor({ scope: 'base', values: base });
      if (!built.ok) return built.error;
      return writeSettings(built.patch, 'base');
    },
    [base, dev, qqValues, qq.reload, writeSettings],
  );

  const refreshDev = useCallback(() => {
    refreshDevOnLoad.current = true;
    settings.reload();
  }, [settings.reload]);

  const value = useMemo<SettingsFormApi>(
    () => ({
      settings,
      qq,
      base,
      dev,
      qqValues,
      setBase: setBaseValues,
      setDev: setDevValues,
      setQq: setQqPatch,
      save,
      saving,
      error,
      setError,
      qqNotice,
      setQqNotice,
      refreshDev,
      qqEpoch,
    }),
    [
      settings,
      qq,
      base,
      dev,
      qqValues,
      setBaseValues,
      setDevValues,
      setQqPatch,
      save,
      saving,
      error,
      qqNotice,
      refreshDev,
      qqEpoch,
    ],
  );

  return <SettingsFormContext.Provider value={value}>{children}</SettingsFormContext.Provider>;
}

export function useSettingsForm(): SettingsFormApi {
  const value = useContext(SettingsFormContext);
  if (!value) throw new Error('useSettingsForm must be used inside SettingsFormProvider');
  return value;
}
